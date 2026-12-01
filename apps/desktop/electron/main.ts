import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  session,
  Tray,
  WebContentsView,
} from 'electron';
import { execFile, spawn, ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify, TextDecoder } from 'node:util';
import { createProbeQueue } from './probe-queue';

const execFileAsync = promisify(execFile);

interface ActiveWebHidLease {
  deviceId: string;
  vid: number;
  pid: number;
  url: string;
  allowedOrigins: string[];
  view: WebContentsView;
}

interface ProfileRule {
  id: string;
  name: string;
  exe: string; // e.g. "cs2.exe" or "*" for desktop fallback
  deviceId: string;
  pollingRateHz?: number;
  dpi?: number;
  enabled: boolean;
}

interface ProfileConfig {
  autoSwitchEnabled: boolean;
  rules: ProfileRule[];
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let hotplugProc: ChildProcess | null = null;
let appWatchProc: ChildProcess | null = null;
let pollInterval: NodeJS.Timeout | null = null;
let hotplugDebounce: NodeJS.Timeout | null = null;
let activeWebHid: ActiveWebHidLease | null = null;
let lastKnownDevices: any[] = [];
let currentForegroundExe: string | null = null;
let lastAppliedRuleId: string | null = null;
let snifferEnabled = false;
let isQuitting = false;
const lastLowBatteryAlertMs = new Map<string, number>();

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DB_DIR = path.join(REPO_ROOT, 'device-db');
const PROFILES_FILE = path.join(REPO_ROOT, '.omnihid', 'profiles.json');

function resolveCliBinary(): string {
  const releaseBin = path.join(REPO_ROOT, 'target', 'release', 'omnihid-cli.exe');
  if (fs.existsSync(releaseBin)) return releaseBin;
  const debugBin = path.join(REPO_ROOT, 'target', 'debug', 'omnihid-cli.exe');
  if (fs.existsSync(debugBin)) return debugBin;
  return 'omnihid-cli';
}

function loadProfileConfig(): ProfileConfig {
  try {
    if (fs.existsSync(PROFILES_FILE)) {
      return JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf-8'));
    }
  } catch {
    // fallback to default
  }
  return {
    autoSwitchEnabled: false,
    rules: [],
  };
}

function saveProfileConfig(cfg: ProfileConfig): void {
  fs.mkdirSync(path.dirname(PROFILES_FILE), { recursive: true });
  fs.writeFileSync(PROFILES_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
}

async function applyDevicePolling(deviceId: string, rateHz: number): Promise<any> {
  if (activeWebHid && activeWebHid.deviceId === deviceId) {
    throw new Error('设备当前由 WebHID 容器接管，请先关闭网页驱动标签页');
  }
  const cli = resolveCliBinary();
  const { stdout } = await execFileAsync(
    cli,
    ['--db-dir', DB_DIR, 'set-polling', '--device-id', deviceId, '--rate', String(rateHz)],
    { cwd: REPO_ROOT, timeout: 5000 }
  );
  return JSON.parse(stdout);
}

async function applyDeviceDpi(deviceId: string, dpi: number): Promise<any> {
  if (activeWebHid && activeWebHid.deviceId === deviceId) {
    throw new Error('设备当前由 WebHID 容器接管，请先关闭网页驱动标签页');
  }
  const cli = resolveCliBinary();
  const { stdout } = await execFileAsync(
    cli,
    ['--db-dir', DB_DIR, 'set-dpi', '--device-id', deviceId, '--dpi', String(dpi)],
    { cwd: REPO_ROOT, timeout: 5000 }
  );
  return JSON.parse(stdout);
}

async function evaluateAutoSwitch(exeName: string): Promise<void> {
  const cfg = loadProfileConfig();
  if (!cfg.autoSwitchEnabled || activeWebHid) return;

  const lower = exeName.toLowerCase();
  const matched =
    cfg.rules.find((r) => r.enabled && r.exe.toLowerCase() === lower) ??
    cfg.rules.find((r) => r.enabled && r.exe.trim() === '*');

  if (!matched || matched.id === lastAppliedRuleId) return;
  lastAppliedRuleId = matched.id;

  try {
    if (matched.pollingRateHz) {
      await applyDevicePolling(matched.deviceId, matched.pollingRateHz);
    }
    if (matched.dpi) {
      await applyDeviceDpi(matched.deviceId, matched.dpi);
    }
    mainWindow?.webContents.send('omnihid:profile-applied', {
      ruleId: matched.id,
      ruleName: matched.name,
      exe: exeName,
    });
  } catch {
    // Device may be sleeping or disconnected; ignore silently
  }
}

function maybeNotifyLowBattery(devices: any[]): void {
  const now = Date.now();
  for (const dev of devices) {
    const bat = dev.snapshot?.battery;
    if (!bat || bat.charging) continue;
    if (bat.level_percent <= 15) {
      const last = lastLowBatteryAlertMs.get(dev.id) ?? 0;
      if (now - last > 30 * 60 * 1000) {
        lastLowBatteryAlertMs.set(dev.id, now);
        if (Notification.isSupported()) {
          new Notification({
            title: 'OmniHID 低电量提醒',
            body: `${dev.name} 剩余电量 ${bat.level_percent}%，请及时充电。`,
          }).show();
        }
      }
    }
  }
}

const runProbe = createProbeQueue(async (handshake) => {
  const cli = resolveCliBinary();
  const args = ['--db-dir', DB_DIR, 'probe', '--json'];
  if (handshake && !activeWebHid) {
    args.push('--handshake');
  }

  const { stdout } = await execFileAsync(cli, args, {
    cwd: REPO_ROOT,
    timeout: 8000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout);

  if (activeWebHid && Array.isArray(parsed.logical_devices)) {
    for (const dev of parsed.logical_devices) {
      if (dev.id === activeWebHid.deviceId) {
        dev.status = 'leased_webhid';
      }
    }
  }

  lastKnownDevices = parsed.logical_devices ?? [];
  maybeNotifyLowBattery(lastKnownDevices);
  refreshTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('omnihid:probe-updated', parsed);
  }
  return parsed;
});

function startBackgroundBridges(): void {
  const cli = resolveCliBinary();

  // 1. Native Windows WM_DEVICECHANGE HID hotplug watcher
  const hotplug = spawn(cli, ['--db-dir', DB_DIR, 'watch', '--json'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  hotplugProc = hotplug;
  hotplug.on('error', (error) => {
    console.warn('OmniHID hotplug watcher could not start:', error.message);
  });
  hotplug.stdout?.on('data', () => {
    if (hotplugDebounce) clearTimeout(hotplugDebounce);
    hotplugDebounce = setTimeout(() => {
      hotplugDebounce = null;
      void runProbe(false, true).catch(() => {});
    }, 350);
  });

  // 2. Read-only foreground window .exe watcher for Auto-Profile switching
  const appWatch = spawn(cli, ['--db-dir', DB_DIR, 'watch-app', '--json', '--interval-ms', '800'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  appWatchProc = appWatch;
  appWatch.on('error', (error) => {
    console.warn('OmniHID foreground watcher could not start:', error.message);
  });
  const decoder = new TextDecoder();
  let lineBuf = '';
  appWatch.stdout?.on('data', (chunk: Buffer) => {
    lineBuf += decoder.decode(chunk, { stream: true });
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const evt = JSON.parse(trimmed);
        if (typeof evt.exe === 'string') {
          currentForegroundExe = evt.exe;
          mainWindow?.webContents.send('omnihid:foreground-app', evt.exe);
          void evaluateAutoSwitch(evt.exe);
        }
      } catch {
        // ignore malformed line
      }
    }
  });

  // 3. Gentle 60s background battery refresh (skipped when WebHID lease is active)
  pollInterval = setInterval(() => {
    if (!activeWebHid) void runProbe(true).catch(() => {});
  }, 60_000);
}

function closeActiveWebHidLease(): void {
  if (!activeWebHid) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.contentView.removeChildView(activeWebHid.view);
    } catch {
      // ignore
    }
  }
  try {
    activeWebHid.view.webContents.close();
  } catch {
    // ignore
  }
  activeWebHid = null;
}

function createMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1260,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0b0e14',
    title: 'OmniHID',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  // Windowless low-memory resident mode
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      closeActiveWebHidLease();
      mainWindow?.destroy();
      mainWindow = null;
    }
  });
}

function refreshTrayMenu(): void {
  if (!tray) return;

  const realDevices = lastKnownDevices.filter((d) => !d.is_system_or_virtual);
  const deviceItems: Electron.MenuItemConstructorOptions[] =
    realDevices.length === 0
      ? [{ label: '未检测到可管理外设', enabled: false }]
      : realDevices.slice(0, 8).map((dev) => {
          const bat = dev.snapshot?.battery
            ? ` · ${dev.snapshot.battery.level_percent}%${dev.snapshot.battery.charging ? '⚡' : ''}`
            : '';
          const statusTag =
            dev.status === 'conflict_locked'
              ? ' [冲突]'
              : dev.status === 'sleeping'
                ? ' [休眠]'
                : '';
          return {
            label: `${dev.name}${bat}${statusTag}`,
            click: () => createMainWindow(),
          };
        });

  const menu = Menu.buildFromTemplate([
    { label: 'OmniHID 外设控制中心', enabled: false },
    { type: 'separator' },
    ...deviceItems,
    { type: 'separator' },
    { label: '打开主界面', click: () => createMainWindow() },
    {
      label: '立即同步电量与状态',
      click: () => {
        void runProbe(true).catch((error) => console.warn('OmniHID refresh failed:', error.message));
      },
    },
    { type: 'separator' },
    {
      label: '退出 OmniHID',
      click: () => {
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
  const batterySummary = realDevices
    .filter((d) => d.snapshot?.battery)
    .map((d) => `${d.name}: ${d.snapshot.battery.level_percent}%`)
    .join('\n');
  tray.setToolTip(
    batterySummary ? `OmniHID\n${batterySummary}` : `OmniHID (${realDevices.length} 件外设)`
  );
}

function createTray(): void {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#3b82f6"/><circle cx="8" cy="8" r="4" fill="#ffffff"/></svg>`;
  const icon = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  );
  tray = new Tray(icon);
  tray.on('double-click', () => createMainWindow());
  refreshTrayMenu();
}

function registerIpcHandlers(): void {
  ipcMain.handle('omnihid:probe', async (_evt, handshake: boolean) => {
    return runProbe(Boolean(handshake));
  });

  ipcMain.handle('omnihid:set-polling', async (_evt, deviceId: string, rateHz: number) => {
    return applyDevicePolling(deviceId, rateHz);
  });

  ipcMain.handle('omnihid:set-dpi', async (_evt, deviceId: string, dpi: number) => {
    return applyDeviceDpi(deviceId, dpi);
  });

  ipcMain.handle('omnihid:get-profiles', async () => {
    return {
      config: loadProfileConfig(),
      foregroundExe: currentForegroundExe,
    };
  });

  ipcMain.handle('omnihid:save-profiles', async (_evt, cfg: ProfileConfig) => {
    saveProfileConfig(cfg);
    lastAppliedRuleId = null;
    return { ok: true };
  });

  ipcMain.handle('omnihid:save-yaml-draft', async (_evt, filename: string, content: string) => {
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '-');
    const finalName = safeName.endsWith('.yaml') ? safeName : `${safeName}.yaml`;
    const targetPath = path.join(DB_DIR, 'devices', finalName);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf-8');
    return { ok: true, path: targetPath };
  });

  ipcMain.handle('omnihid:set-sniffer', async (_evt, enabled: boolean) => {
    snifferEnabled = Boolean(enabled);
    return { enabled: snifferEnabled };
  });

  ipcMain.on('omnihid:sniffer-packet', (_evt, packet) => {
    if (!snifferEnabled) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('omnihid:sniffer-packet', packet);
    }
  });

  ipcMain.handle('omnihid:webhid-directory', async () => {
    const file = path.join(DB_DIR, 'webhid-directory', 'vendors.json');
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return parsed.entries ?? [];
  });

  ipcMain.handle(
    'omnihid:open-webhid',
    async (
      _evt,
      opts: {
        deviceId: string;
        label: string;
        url: string;
        allowedOrigins: string[];
        vid: number;
        pid: number;
        bounds: { x: number; y: number; width: number; height: number };
      }
    ) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: false };
      }

      closeActiveWebHidLease();

      const partition = `persist:webhid-${opts.vid.toString(16)}`;
      const ses = session.fromPartition(partition);

      ses.setDevicePermissionHandler((details) => {
        if (details.deviceType !== 'hid') return false;
        const originAllowed =
          opts.allowedOrigins.length === 0 ||
          opts.allowedOrigins.some((orig) => details.origin.startsWith(orig));
        if (!originAllowed) return false;
        if (opts.vid > 0 && details.device.vendorId !== opts.vid) return false;
        return true;
      });

      ses.removeAllListeners('select-hid-device');
      ses.on('select-hid-device', (event, details, callback) => {
        event.preventDefault();
        const exact = details.deviceList.find(
          (d) => d.vendorId === opts.vid && (opts.pid === 0 || d.productId === opts.pid)
        );
        const byVendor = details.deviceList.find((d) => d.vendorId === opts.vid);
        const chosen = exact ?? byVendor ?? details.deviceList[0];
        callback(chosen ? chosen.deviceId : '');
      });

      const view = new WebContentsView({
        webPreferences: {
          session: ses,
          preload: path.join(__dirname, 'webhid-sniffer-preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
        },
      });

      mainWindow.contentView.addChildView(view);
      view.setBounds({
        x: Math.round(opts.bounds.x),
        y: Math.round(opts.bounds.y),
        width: Math.max(200, Math.round(opts.bounds.width)),
        height: Math.max(200, Math.round(opts.bounds.height)),
      });

      activeWebHid = {
        deviceId: opts.deviceId,
        vid: opts.vid,
        pid: opts.pid,
        url: opts.url,
        allowedOrigins: opts.allowedOrigins,
        view,
      };

      try {
        await view.webContents.loadURL(opts.url);
        return { ok: activeWebHid?.view === view };
      } catch (error) {
        if (activeWebHid?.view === view) {
          closeActiveWebHidLease();
          void runProbe(false, true).catch(() => {});
        }
        throw error;
      }
    }
  );

  ipcMain.handle(
    'omnihid:resize-webhid',
    async (_evt, bounds: { x: number; y: number; width: number; height: number }) => {
      if (!activeWebHid) return;
      activeWebHid.view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.max(200, Math.round(bounds.width)),
        height: Math.max(200, Math.round(bounds.height)),
      });
    }
  );

  ipcMain.handle('omnihid:close-webhid', async () => {
    closeActiveWebHidLease();
    void runProbe(false, true).catch(() => {});
    return { ok: true };
  });
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  createTray();
  createMainWindow();
  startBackgroundBridges();
  void runProbe(true).catch(() => {});
});

app.on('window-all-closed', () => {
  // Stay resident in tray
});

app.on('before-quit', () => {
  isQuitting = true;
  closeActiveWebHidLease();
  if (pollInterval) clearInterval(pollInterval);
  if (hotplugDebounce) clearTimeout(hotplugDebounce);
  hotplugProc?.kill();
  appWatchProc?.kill();
});
