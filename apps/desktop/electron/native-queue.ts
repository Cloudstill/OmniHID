/** CLI operations in one desktop instance share a snapshot file. Never overlap
 * one command's read-modify-write with another command's read or write. */
export function createNativeQueue() {
  let pending = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const release = () => { pending--; };

  function run<T>(operation: () => Promise<T>): Promise<T> {
    pending++;
    const completed = tail.then(operation);
    // A rejection belongs to that caller, not to the next queued operation.
    tail = completed.then(release, release);
    return completed;
  }

  return {
    get busy(): boolean { return pending > 0; },
    run,
    runIfCurrent<T>(operation: () => Promise<T>, isCurrent: () => boolean): Promise<T | undefined> {
      return run(async () => isCurrent() ? operation() : undefined);
    },
  };
}
