import type { ChildProcess } from 'node:child_process';
import { TextDecoder } from 'node:util';

interface WatcherOptions {
  launch: () => ChildProcess;
  // Each process gets fresh parser state; late output from an old generation is ignored.
  consume: () => (chunk: Buffer) => void;
  lost: (reason: string) => void;
  reconnected?: () => void;
}

interface WatcherClock {
  now: () => number;
  after: (callback: () => void, ms: number) => () => void;
}

const clock: WatcherClock = {
  now: () => performance.now(),
  after: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

/** One child or one backoff timer at a time. Invalidate its input immediately on exit. */
export function superviseWatcher(options: WatcherOptions, timer: WatcherClock = clock): () => void {
  let stopped = false;
  let stopChild: (() => void) | undefined;
  let cancelRetry: (() => void) | undefined;
  let retryDelay = 1_000;
  let interrupted = false;

  function retry(reason: string, started: number) {
    if (stopped) return;
    interrupted = true;
    options.lost(reason);
    // A healthy, long-lived process may legitimately go minutes without events.
    if (timer.now() - started >= 60_000) retryDelay = 1_000;
    const delay = retryDelay;
    retryDelay = Math.min(60_000, retryDelay * 2);
    cancelRetry = timer.after(launch, delay);
  }

  function launch() {
    if (stopped) return;
    cancelRetry = undefined;
    const started = timer.now();
    let child: ChildProcess;
    try { child = options.launch(); }
    catch (error) { retry(String(error), started); return; }
    const consume = options.consume();
    let active = true;
    child.stdout?.on('data', consume);
    const detach = () => {
      active = false;
      child.stdout?.off('data', consume);
    };
    stopChild = () => { detach(); child.kill(); };
    const lost = (reason: string) => {
      if (!active) return;
      detach();
      stopChild = undefined;
      retry(reason, started);
    };
    child.on('error', (error) => lost(error.message));
    child.once('exit', (code, signal) => lost('exit: ' + (signal ?? code)));
    child.once('spawn', () => {
      if (active && interrupted) options.reconnected?.();
    });
  }
  launch();
  return () => {
    if (stopped) return;
    stopped = true;
    cancelRetry?.();
    stopChild?.();
  };
}

/** Each native event is a newline-delimited UTF-8 JSON record. */
export function foregroundReader(update: (exe: string | null) => void): (chunk: Buffer) => void {
  const decoder = new TextDecoder();
  let lineBuf = '';
  return chunk => {
    lineBuf += decoder.decode(chunk, { stream: true });
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? '';
    for (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.exe === null || typeof event?.exe === 'string') update(event.exe);
    }
  };
}
