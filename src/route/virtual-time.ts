// A clock for tests that drive timer-based code (hedges, deadlines, call timeouts) without waiting: while installed,
// `setTimeout` and `clearTimeout` schedule on a virtual timeline, and `run` advances it from one due timer to the next,
// letting every promise settle in between. Timers due at the same moment fire in the order they were set.

interface Timer {
  at: number;
  seq: number;
  fn: () => void;
}

export class VirtualTime {
  now = 0;
  private seq = 0;
  private nextId = 1;
  private readonly timers = new Map<number, Timer>();
  private saved: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } | null = null;

  install(): void {
    if (this.saved !== null) throw new Error("virtual time is already installed");
    this.saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = this.nextId++;
      this.timers.set(id, { at: this.now + Math.max(0, Number.isFinite(ms) ? Number(ms) : 0), seq: this.seq++, fn });
      return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: number | undefined) => {
      if (id !== undefined) this.timers.delete(id);
    }) as unknown as typeof clearTimeout;
  }

  uninstall(): void {
    if (this.saved === null) return;
    globalThis.setTimeout = this.saved.setTimeout;
    globalThis.clearTimeout = this.saved.clearTimeout;
    this.saved = null;
  }

  /** Lets every queued promise reaction run: one turn of the real event loop. */
  private settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /** Advances virtual time until `promise` settles; throws when nothing is scheduled and it is still pending. */
  async run<T>(promise: Promise<T>, limitMs = 3_600_000): Promise<T> {
    let done = false;
    const watched = promise.finally(() => {
      done = true;
    });
    for (;;) {
      await this.settle();
      if (done) return watched;
      let next: [number, Timer] | undefined;
      for (const entry of this.timers) {
        if (next === undefined || entry[1].at < next[1].at || (entry[1].at === next[1].at && entry[1].seq < next[1].seq)) next = entry;
      }
      if (next === undefined) throw new Error(`still pending at ${this.now} ms with no timer left`);
      if (next[1].at > limitMs) throw new Error(`still pending past ${limitMs} ms`);
      this.timers.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
  }

  get pending(): number {
    return this.timers.size;
  }
}
