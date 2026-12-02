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
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { verifyPackage } from './package-check';
import { desktopRuntimePaths } from './runtime-paths';
import { claimDesktopInstance } from './single-instance';
import { registerCaptureDraftIpc } from './capture-drafts';
import { foregroundReader, superviseWatcher } from './watcher';
import { createProbeQueue } from './probe-queue';
import { createNativeQueue } from './native-queue';
import { createManualOverride } from './manual-override';
import { createProfileScheduler, selectProfile } from './profile-scheduler';
import { createProfileStore } from './profile-store';
import {
  httpsOrigin, isAllowedWebHidOrigin, pickWebHidDeviceId, WebHidTarget,
} from './webhid-policy';
import type { LogicalDevice, ProbeReport, WebHidFallback } from '../src/types';

const execFileAsync = promisify(execFile);

const nativeQueue = createNativeQueue();

interface ActiveWebHidLease {
  deviceId: string;
  target: WebHidTarget | null;
  view: WebContentsView;
  cleanup: () => void;
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let stopHotplug: (() => void) | undefined;
let stopAppWatch: (() => void) | undefined;
let pollInterval: NodeJS.Timeout | null = null;
let hotplugDebounce: NodeJS.Timeout | null = null;
let activeWebHid: ActiveWebHidLease | null = null;
let lastKnownDevices: LogicalDevice[] = [];
let currentForegroundExe: string | null = null;
const manualOverride = createManualOverride();
let snifferEnabled = false;
let isQuitting = false;
const lastLowBatteryAlertMs = new Map<string, number>();

const runtime = desktopRuntimePaths({
  packaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  userData: app.getPath('userData'),
  developmentRoot: path.resolve(__dirname, '..', '..', '..'),
  platform: process.platform,
});

const profiles = createProfileStore(runtime.profilesFile, (error) => {
  console.warn('OmniHID profile config could not load:', error);
});

function requireNativeDeviceAccess(deviceId: string): void {
  if (activeWebHid?.target && activeWebHid.deviceId === deviceId) {
    throw new Error('设备当前由 WebHID 容器接管，请先关闭网页驱动标签页');
  }
}

function applyDeviceSetting(
  deviceId: string, setting: { rateHz: number } | { dpi: number },
  isCurrent = () => true,
): Promise<unknown> {
  requireNativeDeviceAccess(deviceId);
  return nativeQueue.runIfCurrent(async () => {
    requireNativeDeviceAccess(deviceId);
    const args = 'rateHz' in setting
      ? ['set-polling', '--device-id', deviceId, '--rate', String(setting.rateHz)]
      : ['set-dpi', '--device-id', deviceId, '--dpi', String(setting.dpi)];
    const command = runtime.nativeCommand(...args);
    const { stdout } = await execFileAsync(command.file, command.args, {
      cwd: command.cwd,
      timeout: 5000,
    });
    return JSON.parse(stdout);
  }, isCurrent);
}

const applyDevicePolling = (deviceId: string, rateHz: number, isCurrent?: () => boolean) =>
  applyDeviceSetting(deviceId, { rateHz }, isCurrent);
const applyDeviceDpi = (deviceId: string, dpi: number, isCurrent?: () => boolean) =>
  applyDeviceSetting(deviceId, { dpi }, isCurrent);

const profileScheduler = createProfileScheduler({
  setPolling: applyDevicePolling,
  setDpi: applyDeviceDpi,
  onApplied: ({ rule, exe }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('omnihid:profile-applied', { ruleId: rule.id, ruleName: rule.name, exe });
    }
  },
  onFailure: (error) => console.warn('OmniHID could not apply profile:', error),
});

function evaluateAutoSwitch(): void {
  const exe = currentForegroundExe;
  const rule = exe ? selectProfile(profiles.get(), exe) : undefined;
  const device = rule ? lastKnownDevices.find((entry) => entry.id === rule.deviceId) : undefined;
  const eligible = device && !manualOverride.isBlocked(device.id) && (device.status === 'online' || device.status === 'sleeping') &&
    !(activeWebHid?.target && activeWebHid.deviceId === device.id);
  void profileScheduler.request(exe && rule && eligible && !isQuitting ? { exe, rule } : null)
    .catch((error) => console.warn('OmniHID profile scheduler error:', error));
}

async function applyManualSetting(deviceId: string, apply: () => Promise<unknown>): Promise<unknown> {
  requireNativeDeviceAccess(deviceId);
  const finish = manualOverride.begin(deviceId);
  profileScheduler.invalidateDevice(deviceId);
  evaluateAutoSwitch();
  let success = false;
  try {
    const result = await apply();
    success = true;
    return result;
  } finally {
    finish(success);
    evaluateAutoSwitch();
  }
}

function maybeNotifyLowBattery(devices: LogicalDevice[]): void {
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
  const { stdout } = await nativeQueue.run(() => {
    const args = ['probe', '--json'];
    if (handshake && !activeWebHid?.target) args.push('--handshake');
    const command = runtime.nativeCommand(...args);
    return execFileAsync(command.file, command.args, {
      cwd: command.cwd,
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
  });
  const parsed: ProbeReport = JSON.parse(stdout);

  if (activeWebHid?.target && Array.isArray(parsed.logical_devices)) {
    for (const dev of parsed.logical_devices) {
      if (dev.id === activeWebHid.deviceId) {
        dev.status = 'leased_webhid';
      }
    }
  }

  const priorDevices = lastKnownDevices;
  lastKnownDevices = parsed.logical_devices ?? [];
  const deviceIds = new Set(lastKnownDevices.map((device) => device.id));
  for (const device of priorDevices) {
    if (!deviceIds.has(device.id)) profileScheduler.invalidateDevice(device.id);
  }
  evaluateAutoSwitch();
  maybeNotifyLowBattery(lastKnownDevices);
  refreshTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('omnihid:probe-updated', parsed);
  }
  return parsed;
});

function startBackgroundBridges(): void {
  const changed = () => {
    if (hotplugDebounce) clearTimeout(hotplugDebounce);
    hotplugDebounce = setTimeout(() => {
      hotplugDebounce = null;
      void runProbe(false, true).catch(() => {});
    }, 350);
  };
  const foreground = (exe: string | null) => {
    if (exe?.trim().toLowerCase() !== currentForegroundExe?.trim().toLowerCase()) {
      manualOverride.reset();
    }
    currentForegroundExe = exe;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('omnihid:foreground-app', exe);
    }
    evaluateAutoSwitch();
  };

  if (process.platform === 'win32') {
    const start = (...args: string[]) => {
      const command = runtime.nativeCommand(...args);
      return spawn(command.file, command.args, { cwd: command.cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    };
    stopHotplug = superviseWatcher({
      launch: () => start('watch', '--json'),
      consume: () => changed,
      lost: reason => console.warn('OmniHID hotplug watcher interrupted:', reason),
      reconnected: changed, // A device might have changed while disconnected.
    });
    stopAppWatch = superviseWatcher({
      launch: () => start('watch-app', '--json', '--interval-ms', '800'),
      consume: () => foregroundReader(foreground),
      lost: reason => {
        console.warn('OmniHID foreground watcher interrupted:', reason);
        foreground(null); // Never apply a stale scene while the watcher is unavailable.
      },
    });
  }

  // 3. Gentle 60s background battery refresh (skipped when WebHID lease is active)
  pollInterval = setInterval(() => {
    if (!activeWebHid?.target) void runProbe(true).catch(() => {});
  }, 60_000);
}

function closeActiveWebHidLease(): void {
  if (!activeWebHid) return;
  const lease = activeWebHid;
  activeWebHid = null;
  lease.cleanup();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.contentView.removeChildView(lease.view);
    } catch {
      // ignore
    }
  }
  try {
    lease.view.webContents.close();
  } catch {
    // ignore
  }
}

function createMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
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

  const devUrl = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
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
    .flatMap((d) => d.snapshot.battery ? [`${d.name}: ${d.snapshot.battery.level_percent}%`] : [])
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

function readWebHidDirectory(): WebHidFallback[] {
  const file = path.join(runtime.dbDir, 'webhid-directory', 'vendors.json');
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf-8')).entries ?? [];
}

function fromMainWindow(event: Electron.IpcMainInvokeEvent): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame);
}

function registerIpcHandlers(): void {
  ipcMain.handle('omnihid:probe', async (_evt, handshake: boolean) => {
    return runProbe(Boolean(handshake));
  });

  ipcMain.handle('omnihid:set-polling', async (event, deviceId: string, rateHz: number) => {
    if (!fromMainWindow(event) || typeof deviceId !== 'string' ||
        !Number.isSafeInteger(rateHz) || rateHz < 1 || rateHz > 0xffff) {
      throw new Error('回报率设置无效');
    }
    return applyManualSetting(deviceId, () => applyDevicePolling(deviceId, rateHz));
  });

  ipcMain.handle('omnihid:set-dpi', async (event, deviceId: string, dpi: number) => {
    if (!fromMainWindow(event) || typeof deviceId !== 'string' ||
        !Number.isSafeInteger(dpi) || dpi < 1 || dpi > 0xffffffff) {
      throw new Error('DPI 设置无效');
    }
    return applyManualSetting(deviceId, () => applyDeviceDpi(deviceId, dpi));
  });

  ipcMain.handle('omnihid:get-profiles', async () => {
    const config = profiles.getForEditing();
    evaluateAutoSwitch();
    return {
      config,
      foregroundExe: currentForegroundExe,
    };
  });

  ipcMain.handle('omnihid:save-profiles', async (event, cfg: unknown) => {
    if (!fromMainWindow(event)) return { ok: false };
    profiles.save(cfg);
    manualOverride.reset();
    evaluateAutoSwitch();
    return { ok: true };
  });

  registerCaptureDraftIpc(ipcMain, fromMainWindow, () => app.getPath('userData'));

  ipcMain.handle('omnihid:set-sniffer', async (_evt, enabled: boolean) => {
    snifferEnabled = Boolean(enabled);
    return { enabled: snifferEnabled };
  });

  ipcMain.on('omnihid:sniffer-packet', (event, packet) => {
    if (!snifferEnabled || !activeWebHid || event.sender !== activeWebHid.view.webContents ||
        event.senderFrame !== event.sender.mainFrame) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('omnihid:sniffer-packet', packet);
    }
  });

  ipcMain.handle('omnihid:webhid-directory', () => readWebHidDirectory());

  ipcMain.handle(
    'omnihid:open-webhid',
    async (event, opts: {
      deviceId: string;
      bounds: { x: number; y: number; width: number; height: number };
    }) => {
      if (!fromMainWindow(event) || !mainWindow) return { ok: false };

      // URL, origin policy and device identity come from the main-process inventory, not IPC.
      const inventoryDevice = lastKnownDevices.find((device) => device.id === opts.deviceId);
      const fallback = opts.deviceId.startsWith('dir-')
        ? readWebHidDirectory().find((entry) => `dir-${entry.id}` === opts.deviceId)
        : inventoryDevice?.webhid_fallback;
      if (!fallback) throw new Error('未找到该设备的网页驱动');
      const allowed = new Set(fallback.allowed_origins.map(httpsOrigin)
        .filter((origin): origin is string => origin !== null));
      if (!isAllowedWebHidOrigin(fallback.url, allowed)) throw new Error('网页驱动地址不在允许范围');

      const target: WebHidTarget | null = inventoryDevice ? {
        vid: inventoryDevice.vid,
        pid: inventoryDevice.pid,
        serial: inventoryDevice.serial_number ?? undefined,
      } : null;
      if (target && nativeQueue.busy) throw new Error('设备正在同步，请稍后重试');
      closeActiveWebHidLease();

      // A separate in-memory session for each paired view confines Electron's built-in
      // per-origin HID grants (including devices with no serial number) to this lease.
      const ses = session.fromPartition(target ? `webhid-${randomUUID()}` : 'webhid-preview');
      const view = new WebContentsView({
        webPreferences: {
          session: ses,
          preload: path.join(__dirname, 'webhid-sniffer-preload.js'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });

      const contents = view.webContents;
      const isActive = () => activeWebHid?.view === view && !contents.isDestroyed();
      const originAllowed = (url: string) => isAllowedWebHidOrigin(url, allowed);
      ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler((wc, permission, origin, details) =>
        isActive() && target !== null && wc === contents && details.isMainFrame &&
        permission === 'hid' && originAllowed(origin));
      const select = (
        chooserEvent: Electron.Event, details: Electron.SelectHidDeviceDetails,
        callback: (deviceId?: string) => void,
      ) => {
        chooserEvent.preventDefault();
        const selectedId = isActive() && details.frame === contents.mainFrame &&
          Boolean(details.frame && originAllowed(details.frame.url))
          ? pickWebHidDeviceId(details.deviceList, target)
          : undefined;
        callback(selectedId);
      };
      ses.on('select-hid-device', select);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (navigationEvent, url) => {
        if (!originAllowed(url)) navigationEvent.preventDefault();
      });
      contents.on('will-redirect', (navigationEvent, url, _isInPlace, isMainFrame) => {
        if (isMainFrame && !originAllowed(url)) navigationEvent.preventDefault();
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
        target,
        view,
        cleanup: () => {
          ses.off('select-hid-device', select);
          // A closed view must no longer accept permission checks.
          ses.setPermissionCheckHandler(() => false);
        },
      };

      evaluateAutoSwitch();
      try {
        await contents.loadURL(fallback.url);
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
    async (event, bounds: { x: number; y: number; width: number; height: number }) => {
      if (!fromMainWindow(event) || !activeWebHid) return;
      activeWebHid.view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.max(200, Math.round(bounds.width)),
        height: Math.max(200, Math.round(bounds.height)),
      });
    }
  );

  ipcMain.handle('omnihid:close-webhid', async (event) => {
    if (!fromMainWindow(event)) return { ok: false };
    closeActiveWebHidLease();
    void runProbe(false, true).catch(() => {});
    return { ok: true };
  });
}

if (app.isPackaged && process.argv.includes('--verify-package')) {
  // The hidden window closes before we record success. Do not let Electron quit mid-check.
  app.on('window-all-closed', () => {});
  void app.whenReady().then(async () => {
    await verifyPackage(runtime);
    // A fixed exclusive receipt works even for Windows GUI executables with no stdout.
    if (process.argv.includes('--verify-package-receipt')) {
      fs.writeFileSync(path.join(app.getPath('userData'), 'omnihid-package-verified'),
        'OK\n', { flag: 'wx' });
    }
    app.exit(0);
  }).catch(error => { console.error('Package validation failed:', error); app.exit(1); });
} else if (claimDesktopInstance(app, () => { if (!isQuitting) createMainWindow(); })) {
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
    evaluateAutoSwitch();
    closeActiveWebHidLease();
    if (pollInterval) clearInterval(pollInterval);
    if (hotplugDebounce) clearTimeout(hotplugDebounce);
    stopHotplug?.();
    stopAppWatch?.();
  });
}
