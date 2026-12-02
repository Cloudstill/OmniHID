const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stagePortable } = require('../../../scripts/package-portable.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omni portable build '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(rel, text = 'fixture') {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const opts = { platform: 'win32', desktop: path.join(root,'desktop'), db: path.join(root,'device-db'),
    cli: path.join(root,'target/release/omnihid-cli.exe'), electronDist: path.join(root,'runtime'),
    out: path.join(root,'relocated output') };
  for (const rel of ['dist/index.html', 'dist-electron/main.js', 'dist-electron/preload.js',
    'dist-electron/webhid-sniffer-preload.js']) put('desktop/' + rel);
  put('desktop/package.json', '{"version":"1.2.3"}');
  put('runtime/electron.exe'); put('runtime/LICENSE'); put('runtime/resources/default_app.asar');
  put('runtime/resources/app.asar'); put('runtime/resources/app/unrelated');
  put('target/release/omnihid-cli.exe'); put('device-db/conflicts.json');
  put('device-db/webhid-directory/vendors.json'); put('device-db/devices/mouse.yaml');
  put('.omnihid/profiles.json'); put('device-db/drafts/private.yaml');
  return { opts, put };
}

test('assembles Windows directory with ordinary native files, bundled UI and no captured settings', t => {
  const { opts } = fixture(t);
  assert.equal(stagePortable(opts), path.join(opts.out,'OmniHID.exe'));
  const files = fs.readdirSync(opts.out, { recursive: true })
    .map(f => f.split(path.sep).join('/'));
  for (const name of ['OmniHID.exe', 'LICENSE', 'resources/app/dist/index.html',
    'resources/bin/omnihid-cli.exe','resources/device-db/devices/mouse.yaml']) assert.ok(files.includes(name), name);
  for (const name of ['app.asar','default_app.asar','unrelated','electron.exe','private.yaml','profiles.json'])
    assert.ok(!files.some(f => f.split('/').pop() === name), name);
  const pkg = JSON.parse(fs.readFileSync(path.join(opts.out, 'resources/app/package.json')));
  assert.deepEqual(pkg, { name:'omnihid', productName:'OmniHID', version:'1.2.3', main:'dist-electron/main.js' });
});

test('rejects incomplete builds and never replaces an existing destination', t => {
  const { opts, put } = fixture(t);
  fs.unlinkSync(opts.cli);
  assert.throws(() => stagePortable(opts), /ENOENT/);
  assert.ok(!fs.existsSync(opts.out));
  put('relocated output/keep.txt', 'keep');
  assert.throws(() => stagePortable(opts), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(opts.out,'keep.txt'), 'utf8'), 'keep');
});
