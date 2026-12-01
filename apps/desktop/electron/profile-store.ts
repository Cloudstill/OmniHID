import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProfileConfig } from '../src/types';

const defaultConfig = (): ProfileConfig => ({ autoSwitchEnabled: false, rules: [] });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validSetting(value: unknown, max: number): boolean {
  return value === undefined || (typeof value === 'number' &&
    Number.isSafeInteger(value) && value > 0 && value <= max);
}

export function isProfileConfig(value: unknown): value is ProfileConfig {
  if (!isObject(value) || typeof value.autoSwitchEnabled !== 'boolean' ||
      !Array.isArray(value.rules)) return false;
  const ids = new Set<string>();
  for (const item of value.rules) {
    if (!isObject(item) || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id) ||
        typeof item.name !== 'string' || !item.name.trim() ||
        typeof item.exe !== 'string' || !item.exe.trim() ||
        typeof item.deviceId !== 'string' || !item.deviceId.trim() ||
        typeof item.enabled !== 'boolean' ||
        !validSetting(item.pollingRateHz, 0xffff) || !validSetting(item.dpi, 0xffffffff)) {
      return false;
    }
    ids.add(item.id);
  }
  return true;
}

/** Load once; publish a new in-memory snapshot only after an atomic file replace. */
export function createProfileStore(file: string, onLoadError: (error: unknown) => void) {
  let current: ProfileConfig | undefined;
  let readFailed = false;
  function load(): ProfileConfig {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isProfileConfig(parsed)) throw new Error('Invalid profile configuration');
      current = parsed;
      readFailed = false;
    } catch (error) {
      readFailed = (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      if (readFailed) onLoadError(error);
      current = defaultConfig();
    }
    return current;
  }

  function getForEditing(): ProfileConfig {
    // Runtime may safely fall back to disabled rules, but that fallback is not a
    // user's editable configuration. On explicit retry, recheck the original.
    const editable = !current || readFailed ? load() : current;
    if (readFailed) {
      throw new Error(`无法读取联动配置，已暂停自动切换并保留原文件。请备份并修复文件，或将其移出后重试：${file}`);
    }
    return editable;
  }

  return {
    get: (): ProfileConfig => current ?? load(),
    getForEditing,
    save(next: unknown): void {
      if (!isProfileConfig(next)) throw new Error('联动规则格式无效');
      getForEditing();
      const snapshot = structuredClone(next);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
        fs.renameSync(temporary, file);
        current = snapshot;
      } catch (error) {
        try { fs.rmSync(temporary, { force: true }); } catch { /* retain original error */ }
        throw error;
      }
    },
  };
}
