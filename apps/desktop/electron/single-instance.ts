import type { App } from 'electron';

type InstanceApp = Pick<App, 'requestSingleInstanceLock' | 'quit' | 'isReady' | 'on'>;

/** Only the lock holder may start the tray or the native bridge processes. */
export function claimDesktopInstance(app: InstanceApp, reveal: () => void): boolean {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on('second-instance', () => {
    // Initial startup already opens the primary window.
    if (app.isReady()) reveal();
  });
  return true;
}
