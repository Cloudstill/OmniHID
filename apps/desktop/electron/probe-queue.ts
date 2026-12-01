interface ProbeJob<T> {
  handshake: boolean;
  result: Promise<T>;
  resolve: (report: T) => void;
  reject: (error: unknown) => void;
}

function createJob<T>(handshake: boolean): ProbeJob<T> {
  let resolve!: ProbeJob<T>['resolve'];
  let reject!: ProbeJob<T>['reject'];
  const result = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { handshake, result, resolve, reject };
}

/**
 * Share compatible refresh requests and run at most one native probe at a time.
 * A hardware change must be observed by a probe that starts after the change.
 */
export function createProbeQueue<T>(probe: (handshake: boolean) => Promise<T>) {
  let running: ProbeJob<T> | undefined;
  let pending: ProbeJob<T> | undefined;

  async function run(job: ProbeJob<T>): Promise<void> {
    running = job;
    try {
      job.resolve(await probe(job.handshake));
    } catch (error) {
      job.reject(error);
    } finally {
      running = undefined;
      if (pending) {
        const next = pending;
        pending = undefined;
        void run(next);
      }
    }
  }

  return (handshake = false, afterChange = false): Promise<T> => {
    if (!running) {
      const job = createJob<T>(handshake);
      void run(job);
      return job.result;
    }
    if (pending) {
      pending.handshake ||= handshake;
      return pending.result;
    }
    if (!afterChange && (!handshake || running.handshake)) {
      return running.result;
    }
    pending = createJob<T>(handshake);
    return pending.result;
  };
}
