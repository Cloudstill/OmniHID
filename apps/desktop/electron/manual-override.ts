/** Pending manual changes pause automation. Only successful changes hold it
 * for the rest of the same foreground session. */
export function createManualOverride() {
  const pending = new Map<string, number>();
  const held = new Set<string>();
  let session = 0;
  return {
    isBlocked(deviceId: string): boolean {
      return held.has(deviceId) || pending.has(deviceId);
    },
    reset(): void {
      session++;
      held.clear();
    },
    begin(deviceId: string): (success: boolean) => void {
      const started = session;
      pending.set(deviceId, (pending.get(deviceId) ?? 0) + 1);
      let finished = false;
      return (success) => {
        if (finished) return;
        finished = true;
        const count = pending.get(deviceId)! - 1;
        if (count > 0) pending.set(deviceId, count);
        else pending.delete(deviceId);
        if (success && started === session) held.add(deviceId);
      };
    },
  };
}
