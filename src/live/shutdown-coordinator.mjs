// Keep request/strategy work alive until it settles, then close resources in
// order. A failed cleanup must not strand later resources or release a writer
// lock while an earlier request is still running.
export class ShutdownCoordinator {
  constructor({ stop = () => {}, cleanup = [] } = {}) {
    this.stop = stop;
    this.cleanup = cleanup;
    this.pending = new Set();
    this.stopping = false;
    this.finished = false;
    this.promise = null;
  }

  track(work) {
    const promise = Promise.resolve(work);
    this.pending.add(promise);
    const settled = () => this.pending.delete(promise);
    promise.then(settled, settled);
    return promise;
  }

  shutdown({ code = 0, reason = null } = {}) {
    if (this.promise) return this.promise;
    // This gate is synchronous: a request paused before dispatch sees it before
    // the asynchronous stop journal or any other cleanup starts.
    this.stopping = true;
    this.promise = Promise.resolve().then(async () => {
      const failures = [];
      const attempt = async (phase, run) => {
        try { await run(); }
        catch (error) { failures.push({ phase, error }); }
      };
      await attempt('stop', () => this.stop({ code, reason }));
      // Settling work can schedule more cleanup/reconciliation work. Drain the
      // current set again before beginning resource teardown.
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      for (const step of this.cleanup) await attempt(step.name, () => step.run({ code, reason }));
      this.finished = true;
      return { code: failures.length && code === 0 ? 1 : code, reason, failures };
    });
    return this.promise;
  }
}
