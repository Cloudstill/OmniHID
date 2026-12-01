import type { ProfileConfig, ProfileRule } from '../src/types';

export interface ProfileIntent {
  exe: string;
  rule: ProfileRule;
}

interface ProfileIo {
  setPolling: (deviceId: string, rate: number, isCurrent: () => boolean) => Promise<unknown>;
  setDpi: (deviceId: string, dpi: number, isCurrent: () => boolean) => Promise<unknown>;
  onApplied: (intent: ProfileIntent) => void;
  onFailure: (error: unknown, intent: ProfileIntent) => void;
}

export function selectProfile(config: ProfileConfig, foreground: string): ProfileRule | undefined {
  if (!config.autoSwitchEnabled) return;
  const exe = foreground.trim().toLowerCase();
  const actionable = (rule: ProfileRule) => rule.enabled &&
    (rule.pollingRateHz !== undefined || rule.dpi !== undefined);
  return config.rules.find((rule) => actionable(rule) && rule.exe.trim().toLowerCase() === exe) ??
    config.rules.find((rule) => actionable(rule) && rule.exe.trim() === '*');
}

function key(intent: ProfileIntent): string {
  const { id, deviceId, pollingRateHz, dpi } = intent.rule;
  return JSON.stringify([id, deviceId, pollingRateHz, dpi]);
}

/** Keep at most one profile in flight; apply the newest eligible profile after it. */
export function createProfileScheduler(io: ProfileIo) {
  let desired: ProfileIntent | null = null;
  const applied = new Map<string, string>();
  let active: Promise<void> | null = null;

  async function drain(): Promise<void> {
    try {
      while (desired && applied.get(desired.rule.deviceId) !== key(desired)) {
        const target = desired;
        const { deviceId, pollingRateHz, dpi } = target.rule;
        const current = () => desired && key(desired) === key(target) ? desired : null;
        const isCurrent = () => current() !== null;
        // A partly applied profile can invalidate the previous hardware settings.
        applied.delete(deviceId);
        try {
          if (pollingRateHz !== undefined) await io.setPolling(deviceId, pollingRateHz, isCurrent);
          if (!current()) continue;
          if (dpi !== undefined) await io.setDpi(deviceId, dpi, isCurrent);
        } catch (error) {
          if (!current()) continue;
          io.onFailure(error, target);
          // The next foreground/config/inventory event can retry, without spinning.
          return;
        }
        const latest = current();
        if (latest) {
          applied.set(deviceId, key(latest));
          io.onApplied(latest);
        }
      }
    } finally {
      active = null;
    }
  }

  return {
    request(intent: ProfileIntent | null): Promise<void> {
      desired = intent;
      if (!active) {
        active = Promise.resolve().then(drain);
      }
      return active;
    },
    invalidateDevice(deviceId: string): void {
      applied.delete(deviceId);
    },
  };
}
