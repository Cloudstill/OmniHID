// A real Chromium renderer against the production bundle and a controlled, local mock
// preload. Node >=22; run build:renderer first. No HID devices or network services used.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

function installFixture() {
  const existing = { id: 'keep', name: '工作模式', exe: 'work.exe', deviceId: 'mouse', enabled: true, dpi: 800 };
  const mouse = {
    id: 'mouse', name: '测试鼠标', vendor: 'Example', vid: 1, pid: 2, category: 'mouse',
    status: 'online', connection: 'wired', is_system_or_virtual: false, adapter_tier: 'declarative',
    protocol_hint: 'declarative:test', endpoints: [], capabilities: { mouse: {
      dpi_min: 200, dpi_max: 12000, dpi_step: 100, polling_rates_hz: [125, 500, 1000, 8000],
    } }, writable_controls: { polling_rates_hz: [125, 500], dpi: true }, snapshot: { mouse: { current_dpi: 800 } },
  };
  const readOnly = { ...mouse, id: 'readonly', name: '只读鼠标', writable_controls: { polling_rates_hz: [], dpi: false } };
  const olderCli = { ...mouse, id: 'older', name: '旧核心设备', writable_controls: undefined };
  const report = { logical_devices: [mouse, readOnly, olderCli], active_conflicts: [] };
  let listener;
  const app = window.fixture = { config: { autoSwitchEnabled: false, rules: [existing] }, writes: [], failSave: false, foreground: null };
  const ignore = () => () => {};
  window.omnihid = {
    onProbeUpdated: (cb) => { listener = cb; return () => {}; }, probe: async () => { listener(report); return report; },
    getProfiles: () => new Promise((res, rej) => {
      app.load = () => res({ config: structuredClone(app.config), foregroundExe: 'old.exe' });
      app.failLoad = () => rej(new Error('测试读取失败'));
    }),
    saveProfiles: async (cfg) => {
      app.writes.push(structuredClone(cfg));
      if (app.failSave) throw new Error('测试磁盘不可写');
      app.config = structuredClone(cfg); return { ok: true };
    },
    getWebHidDirectory: async () => [], onSnifferPacket: ignore, onProfileApplied: ignore,
    onForegroundApp: (fn) => { app.foreground = fn; return () => {}; },
  };
  app.button = (name) => [...document.querySelectorAll('button')].find((el) => el.offsetWidth && el.textContent.trim() === name);
  app.form = () => document.querySelector('.profiles form');
  app.type = (el, value) => {
    // Dispatch the native input event React sees when a user types.
    const type = el.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
}

function openBrowser(exe, profile) {
  const child = spawn(exe, ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let seq = 0, rx = '', stderr = '';
  const pending = new Map();
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr = (stderr + data).slice(-4000); });
  const diagnostics = () => `Chrome stderr: ${stderr.trim() || '(empty)'}`;
  let terminalError;
  const closed = new Promise((resolve) => child.once('close', () => resolve(true)));
  const retire = (why) => {
    if (terminalError) return;
    terminalError = why;
    for (const cb of pending.values()) cb.reject(why);
    pending.clear();
  };
  const launch = new Promise((resolve) => {
    child.once('spawn', () => resolve(null));
    child.on('error', (error) => { retire(error); resolve(error); });
  });
  child.once('exit', (code, signal) => retire(new Error(`Chrome exit ${code ?? signal}: ${diagnostics()}`)));
  // The browser can close the input pipe while a CDP command is still in transit.
  child.stdio[3].on('error', retire);
  const output = child.stdio[4];
  output.on('error', (error) => retire(new Error(`Chrome CDP read failed: ${diagnostics()}`, { cause: error })));
  output.setEncoding('utf8').on('data', (chunk) => {
    rx += chunk;
    for (;;) {
      const ix = rx.indexOf('\0'); if (ix === -1) break;
      const result = JSON.parse(rx.slice(0, ix)); rx = rx.slice(ix + 1);
      const cb = pending.get(result.id); if (!cb) continue;
      pending.delete(result.id);
      if (result.error) cb.reject(Error(result.error.message)); else cb.resolve(result.result);
    }
  });
  async function send(method, params = {}, sessionId, timeoutMs = 12000) {
    const error = await launch;
    if (error || terminalError) throw error ?? terminalError;
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome timeout: ${method} (${timeoutMs}ms); ${diagnostics()}`));
      }, timeoutMs);
      pending.set(id, { resolve: (v) => { clearTimeout(timeout); resolve(v); }, reject: (e) => { clearTimeout(timeout); reject(e); } });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  async function waitForStartupTab() {
    // The OS spawn event is not CDP readiness. The launched browser already
    // opens about:blank; reuse it instead of racing startup to create a tab.
    const deadline = performance.now() + 30000;
    for (let remaining; (remaining = Math.floor(deadline - performance.now())) > 0;) {
      const { targetInfos } = await send('Target.getTargets', {}, undefined, remaining);
      const page = targetInfos.find((target) => target.type === 'page' && target.url === 'about:blank');
      if (page) return page.targetId;
      await delay(Math.min(100, remaining));
    }
    throw new Error(`Chrome started without an about:blank page; ${diagnostics()}`);
  }
  const waitForClose = (ms) => Promise.race([closed, delay(ms, false, { ref: false })]);

  async function close() {
    // Let Chromium finish flushing its profile. An exit can beat the CDP reply.
    void send('Browser.close').catch(() => {});
    if (await waitForClose(3000)) return;
    child.kill('SIGTERM');
    if (await waitForClose(1500)) return;
    child.kill('SIGKILL');
    if (!(await waitForClose(2500))) {
      throw new Error(`Chrome did not close; profile left at ${profile}`);
    }
  }

  return { send, waitForStartupTab, close };
}

test('profile setup survives failures, preserves existing rules, and exposes only writable controls', { timeout: 70000 }, async (t) => {
  const dist = path.resolve(__dirname, '../dist');
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Build the desktop renderer first');
  const server = http.createServer((req, res) => {
    let file;
    try { file = path.resolve(dist, '.' + new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400).end(); return; }
    if (file === dist) file = path.join(dist, 'index.html');
    if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8' }[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  const exe = process.env.CHROMIUM_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync);
  assert.ok(exe, 'Set CHROMIUM_PATH to an installed Chrome/Chromium executable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-profile-ui-'));
  let browser;
  t.after(async () => {
    await browser?.close();
    // Allow briefly lingering Chromium helpers to finish releasing profile files.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  });
  browser = openBrowser(exe, dir);
  const targetId = await browser.waitForStartupTab();
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  };
  const until = async (condition) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) { if (await evaluate(condition)) return; await delay(25); }
    assert.fail('Timed out: ' + condition + '\n' + await evaluate('JSON.stringify({url:location.href, fixture:!!window.fixture, body:document.body?.innerText?.slice(0,900)})'));
  };
  const key = async (key, code, vk) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
  };
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installFixture.toString() + ')()' });
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port });
  await until("typeof window.fixture?.load === 'function' && !!fixture.button('场景联动')");
  assert.equal(await evaluate("document.querySelector('input[type=range]').max"), '12000');
  assert.equal(await evaluate("!!fixture.button('8000 Hz')"), false);
  await evaluate("document.querySelectorAll('.device-card')[1].click()");
  await until("document.body.innerText.includes('目前只支持读取状态') && !document.querySelector('input[type=range]')");
  await evaluate("document.querySelectorAll('.device-card')[2].click()");
  await until("document.body.innerText.includes('更新 OmniHID 核心')");
  await evaluate("document.querySelector('.device-card').click(); fixture.button('场景联动').click()");
  await until("document.body.innerText.includes('正在读取联动规则')");
  assert.equal(await evaluate("!!document.querySelector('[role=switch]')"), false);
  await evaluate('fixture.failLoad()');
  await until("!!fixture.button('重新读取')");
  assert.deepEqual(await evaluate('fixture.writes'), []);
  await evaluate("fixture.retryFrom = fixture.load; fixture.button('重新读取').click()");
  await until('fixture.retryFrom !== fixture.load');
  await evaluate("fixture.foreground('new.exe'); fixture.load()");
  await until("document.body.innerText.includes('工作模式') && document.body.innerText.includes('new.exe')");
  const form = 'fixture.form()';
  const proc = form + ".querySelector('input[required]')";
  const rate = form + ".querySelector('select')";
  const dpi = form + ".querySelector('input[type=number]')";
  await evaluate("fixture.button('添加规则').click()");
  assert.deepEqual(await evaluate('fixture.writes'), []);
  assert.equal(await evaluate('document.activeElement === ' + proc), true);
  await evaluate(`fixture.type(${proc}, '  '); fixture.type(${rate}, '500'); fixture.button('添加规则').click()`);
  await until("document.body.innerText.includes('填写单个进程名')");
  assert.deepEqual(await evaluate('fixture.writes'), []);
  assert.deepEqual(await evaluate(`Array.from(${rate}.options, o => o.value)`), ['', '125', '500']);
  await evaluate(`fixture.type(${proc}, 'game.exe'); fixture.type(${dpi}, '250'); fixture.button('添加规则').click()`);
  assert.equal(await evaluate(dpi + '.validity.stepMismatch'), true);
  assert.deepEqual(await evaluate('fixture.writes'), []);
  await evaluate(`fixture.type(${dpi}, ''); fixture.failSave = true; fixture.button('添加规则').click()`);
  await until("document.body.innerText.includes('未保存更改')");
  assert.equal(await evaluate(proc + '.value'), 'game.exe');
  assert.equal(await evaluate('fixture.config.rules.length'), 1);
  await evaluate(`fixture.failSave = false; ${proc}.focus()`);
  await key('Enter', 'Enter', 13);
  await until('fixture.config.rules.length === 2');
  const rules = await evaluate('fixture.config.rules');
  assert.equal(rules[0].id, 'keep');
  assert.deepEqual([rules[1].exe, rules[1].deviceId, rules[1].pollingRateHz, 'dpi' in rules[1]], ['game.exe', 'mouse', 500, false]);
  await evaluate(`fixture.type(${proc}, 'GAME.EXE'); fixture.type(${rate}, '125'); fixture.button('添加规则').click()`);
  await until("document.body.innerText.includes('已有启用的同进程规则')");
  assert.equal(await evaluate('fixture.writes.length'), 2);
  await evaluate("document.querySelector('[aria-label=\"删除规则：工作模式\"]').focus(); document.activeElement.click()");
  await until("document.querySelector('dialog').open && document.activeElement.textContent === '取消'");
  // Defer delivery of the first dialog's native close event until a different
  // rule is already open, reproducing the race independent of frame timing.
  await evaluate(`document.querySelector('dialog').addEventListener('close', (event) => {
    event.stopImmediatePropagation();
    fixture.replayClose = () => event.target.dispatchEvent(new Event('close'));
  }, { capture: true, once: true })`);
  await key('Escape', 'Escape', 27);
  await until("!document.querySelector('dialog').open && document.activeElement.getAttribute('aria-label') === '删除规则：工作模式'");
  assert.equal(await evaluate('fixture.config.rules.length'), 2);
  await until("typeof fixture.replayClose === 'function'");
  const gameDelete = "document.querySelector('[aria-label=\"删除规则：game.exe\"]')";
  const gameDialogOpen = "document.querySelector('dialog').open && document.querySelector('#delete-rule-title').textContent.includes('game.exe')";
  await evaluate(`${gameDelete}.focus(); document.activeElement.click()`);
  await until(gameDialogOpen);
  await evaluate('fixture.replayClose()');
  await send('Runtime.evaluate', { expression: 'new Promise(requestAnimationFrame)', awaitPromise: true });
  assert.equal(await evaluate(gameDialogOpen), true, 'a prior close cannot clear a new rule');
  await evaluate("fixture.button('取消').click()");
  await until(`!document.querySelector('dialog').open && document.activeElement === ${gameDelete}`);
  assert.equal(await evaluate('fixture.config.rules.length'), 2);
  await evaluate(`${gameDelete}.click()`);
  await until(gameDialogOpen);
  await evaluate("fixture.button('确认删除').click()");
  await until("fixture.config.rules.length === 1 && document.activeElement.textContent.includes('已保存的规则')");
  for (const width of [960, 640, 390]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await until('innerWidth === ' + width);
    assert.equal(await evaluate('document.querySelector(".content").scrollWidth <= document.querySelector(".content").clientWidth + 1'), true, 'no profile scroll overflow at ' + width);
  }
});
