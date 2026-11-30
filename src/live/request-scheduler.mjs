// Local pacing policy, not a claim about an exchange's published rate limits.
// One scheduler owns the reservations: concurrent callers cannot share a slot.
const priorityOrder = { critical: 0, normal: 1, background: 2 };
const finiteNonnegative = value => Number.isFinite(value) && value >= 0;

export function beforeSendError(code) {
  const error = new Error(code);
  error.code = code;
  error.entryNotSent = true;
  error.definitive = true;
  return error;
}

export class RequestScheduler {
  constructor({ queryMinGapMs = 130, allRequestMinGapMs = 0, maxQueue = 128,
    maxQueueWaitMs = 8000, criticalReserve = null, now = () => performance.now() } = {}) {
    criticalReserve ??= maxQueue > 1 ? Math.min(8, Math.max(1, Math.floor(maxQueue / 8))) : 0;
    if (!finiteNonnegative(queryMinGapMs) || !finiteNonnegative(allRequestMinGapMs) ||
        !Number.isInteger(maxQueue) || maxQueue < 1 || !finiteNonnegative(maxQueueWaitMs) ||
        !Number.isInteger(criticalReserve) || criticalReserve < 0 || criticalReserve >= maxQueue) {
      throw new Error('invalid_request_scheduler_configuration');
    }
    this.queryMinGapMs = queryMinGapMs;
    this.allRequestMinGapMs = allRequestMinGapMs;
    this.maxQueue = maxQueue;
    this.criticalReserve = criticalReserve;
    this.maxQueueWaitMs = maxQueueWaitMs;
    this.now = now;
    this.lastQueryAt = -Infinity;
    this.lastRequestAt = -Infinity;
    this.blockedUntil = -Infinity;
    this.queue = [];
    this.timer = null;
    this.sequence = 0;
    this.closed = false;
  }

  #eligibleAt(task) {
    return Math.max(this.blockedUntil,
      this.lastRequestAt + this.allRequestMinGapMs,
      this.lastQueryAt + Math.max(this.queryMinGapMs, task.minGapMs));
  }

  #pump() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const now = this.now();
    const pending = [];
    for (const task of this.queue) {
      if (task.deadline < now) task.reject(beforeSendError('query_queue_timeout'));
      else pending.push(task);
    }
    this.queue = pending.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
    const index = this.queue.findIndex(task => this.#eligibleAt(task) <= now);
    if (index >= 0) {
      const [task] = this.queue.splice(index, 1);
      this.lastQueryAt = now;
      this.lastRequestAt = now;
      const slot = { waitMs: Math.max(0, now - task.enqueuedAt), dispatchedAt: now };
      try {
        // Start the read inside its slot. Resolving a reservation and sending
        // after await lets a synchronous stall bunch multiple actual requests.
        task.resolve(task.dispatch ? task.dispatch(slot) : slot);
      } catch (error) {
        task.reject(error);
      } finally {
        if (task.dispatch) {
          // A slow synchronous prelude must not consume the next read's gap.
          this.lastQueryAt = Math.max(this.lastQueryAt, this.now());
          this.lastRequestAt = Math.max(this.lastRequestAt, this.lastQueryAt);
        }
      }
    }
    if (!this.queue.length) return;
    // Deadline is included so a long Retry-After cannot leave reads hanging.
    const next = Math.min(...this.queue.map(task => Math.min(this.#eligibleAt(task), task.deadline + 1)));
    this.timer = setTimeout(() => this.#pump(), Math.max(1, Math.min(60_000, Math.ceil(next - this.now()))));
  }

  acquireQuery({ priority = 'normal', minGapMs = 0, maxWaitMs = this.maxQueueWaitMs, dispatch = null } = {}) {
    if (this.closed) return Promise.reject(beforeSendError('request_scheduler_closed'));
    if (!finiteNonnegative(minGapMs) || !finiteNonnegative(maxWaitMs) || !(priority in priorityOrder) ||
        (dispatch !== null && typeof dispatch !== 'function')) {
      return Promise.reject(beforeSendError('invalid_request_scheduler_request'));
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(beforeSendError('query_queue_full'));
    // Reserve queue MEMORY, not exchange quota. Background/normal work cannot
    // fill every pending slot and exclude protective exposure reconciliation.
    if (priority !== 'critical' && this.queue.filter(task => task.priority !== priorityOrder.critical).length >=
        this.maxQueue - this.criticalReserve) {
      return Promise.reject(beforeSendError('query_queue_full'));
    }
    const enqueuedAt = this.now();
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject, dispatch, priority: priorityOrder[priority], minGapMs,
        sequence: this.sequence++, enqueuedAt, deadline: enqueuedAt + maxWaitMs });
      this.#pump();
    });
  }

  // An entry cannot silently wait for a quota and then execute an expired signal.
  // Its caller must re-evaluate/reconcile rather than automatically retry a write.
  acquireMutation() {
    if (this.closed) throw beforeSendError('request_scheduler_closed');
    const now = this.now();
    if (now < Math.max(this.blockedUntil, this.lastRequestAt + this.allRequestMinGapMs)) {
      throw beforeSendError('request_budget_unavailable');
    }
    this.lastRequestAt = now;
    // Existing read timers recheck this later eligibility. Do not run a read's
    // dispatch callback before the mutation caller has synchronously sent.
    return { waitMs: 0, dispatchedAt: now };
  }

  defer(delayMs) {
    if (!finiteNonnegative(delayMs)) return;
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + delayMs);
    this.#pump();
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const task of this.queue.splice(0)) task.reject(beforeSendError('request_scheduler_closed'));
  }
}
