import { BrowserWindow, ipcMain } from 'electron';
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createTrayIcon } from './tray-icon';
import type { desktopRuntimePaths } from './runtime-paths';

/** Explicit packaging diagnostic. Never registers native settings, starts a watcher,
 * probes hardware, or reads/saves the user's scene profiles. */
export async function verifyPackage(runtime: ReturnType<typeof desktopRuntimePaths>): Promise<void> {
  // Exercise the real Electron image decoder used by the normal tray launch.
  createTrayIcon();
  const cmd = runtime.nativeCommand('validate-db');
  await promisify(execFile)(cmd.file, cmd.args, { cwd: cmd.cwd, timeout: 15_000 });
  const empty = { total_raw_endpoints: 0, logical_devices: [], active_conflicts: [] };
  ipcMain.handle('omnihid:probe', () => empty);
  ipcMain.handle('omnihid:webhid-directory', () => []);
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  } });
  try {
    await win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
    const deadline = Date.now() + 10_000;
    do {
      // Verify the actual renderer mounted, stylesheet loaded, and preload bridge is present.
      if (await win.webContents.executeJavaScript(
        `document.querySelector('#root h1')?.textContent === 'OmniHID' &&
         [...document.styleSheets].some(sheet => sheet.href?.startsWith('file:')) &&
         typeof window.omnihid?.probe === 'function'`
      )) return;
      await delay(100);
    } while (Date.now() < deadline);
    throw new Error('Packaged renderer or preload did not become ready.');
  } finally {
    win.destroy();
    ipcMain.removeHandler('omnihid:probe');
    ipcMain.removeHandler('omnihid:webhid-directory');
  }
}
