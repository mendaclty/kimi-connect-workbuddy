// Per-account concurrency lanes: requests over an account's limit queue locally
// instead of spilling across the whole pool. Queueing is not failure (magpie concurrency.go).

export class QueueAbortedError extends Error {
  constructor(message = '请求在等待并发槽位时已被取消') {
    super(message);
    this.name = 'QueueAbortedError';
    this.code = 'QUEUE_ABORTED';
  }
}

export class QueueTimeoutError extends Error {
  constructor(message = '账号繁忙，排队等待超时') {
    super(message);
    this.name = 'QueueTimeoutError';
    this.code = 'QUEUE_TIMEOUT';
  }
}

export class LaneLimiter {
  constructor({ defaultLimit = 2 } = {}) {
    this.defaultLimit = defaultLimit;
    this.lanes = new Map(); // id -> { active: number, queue: Array<{ resolve, reject, signal, timer, onAbort }> }
  }

  laneFor(id) {
    if (!this.lanes.has(id)) this.lanes.set(id, { active: 0, queue: [] });
    return this.lanes.get(id);
  }

  stats(id) {
    const l = this.laneFor(id);
    return { active: l.active, queued: l.queue.length };
  }

  setLimit(limit) {
    this.defaultLimit = Math.max(1, Number(limit) || 2);
  }

  acquire(id, { limit = this.defaultLimit, signal = null, timeoutMs = 90000 } = {}) {
    const max = Math.max(1, Number(limit) || 1);
    const l = this.laneFor(id);

    if (signal?.aborted) return Promise.reject(new QueueAbortedError());

    if (l.active < max) {
      l.active += 1;
      return Promise.resolve(this._makeRelease(id, l));
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, timer: null, onAbort: null };
      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer);
        if (signal && entry.onAbort) signal.removeEventListener('abort', entry.onAbort);
      };
      entry.onAbort = () => {
        const idx = l.queue.indexOf(entry);
        if (idx !== -1) l.queue.splice(idx, 1);
        cleanup();
        reject(new QueueAbortedError());
        // Note: we do NOT free an active slot on abort-in-queue; existing holders still finish.
      };
      if (signal) signal.addEventListener('abort', entry.onAbort, { once: true });
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const idx = l.queue.indexOf(entry);
          if (idx !== -1) l.queue.splice(idx, 1);
          cleanup();
          reject(new QueueTimeoutError());
        }, timeoutMs);
        entry.timer.unref?.();
      }
      l.queue.push(entry);
    });
  }

  _makeRelease(id, l) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Hand slot to the next non-aborted waiter in FIFO order, else decrement active.
      while (l.queue.length) {
        const next = l.queue.shift();
        if (next.signal?.aborted) {
          if (next.timer) clearTimeout(next.timer);
          continue;
        }
        if (next.timer) clearTimeout(next.timer);
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
        next.resolve(this._makeRelease(id, l));
        return;
      }
      l.active = Math.max(0, l.active - 1);
    };
  }
}
