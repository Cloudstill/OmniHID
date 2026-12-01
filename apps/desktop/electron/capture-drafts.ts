import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Write only to the per-user draft directory, never the live protocol database. */
export function registerCaptureDraftIpc(
  ipc: Pick<IpcMain, 'handle'>,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  userDataDir: () => string,
): void {
  ipc.handle('omnihid:save-yaml-draft', async (event, filename: unknown, content: unknown) => {
    if (!trusted(event)) throw new Error('仅可从主窗口保存草稿');
    if (typeof filename !== 'string' || !/^captured-(?:draft|[0-9a-f]{1,4}-[0-9a-f]{1,4})\.yaml$/i.test(filename) ||
        typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 1024 * 1024) {
      throw new Error('草稿名称或内容无效');
    }
    const dir = path.join(userDataDir(), 'drafts');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // Unique across repeated captures, restarts and concurrent windows. Creation is
    // exclusive even in the unlikely event that a UUID collides with an existing file.
    const dest = path.join(dir, `${filename.slice(0, -5)}-${randomUUID()}.yaml`);
    const file = await fs.open(dest, 'wx', 0o600);
    try {
      try { await file.writeFile(content, 'utf8'); } finally { await file.close(); }
    } catch (error) {
      await fs.unlink(dest).catch(() => {});
      throw error;
    }
    return { ok: true, path: dest };
  });
}
