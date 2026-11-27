interface ScheduledTaskSource {
  readonly poll: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
  running: boolean;
  requested: boolean;
}

/** Drives the existing task sources. Each source still owns its durable claim and execution. */
export class StudioTaskScheduler {
  private readonly sources = new Map<string, ScheduledTaskSource>();
  private timer?: ReturnType<typeof setInterval>;

  register(id: string, poll: () => Promise<void>, onError?: (error: unknown) => void): () => void {
    if (this.sources.has(id)) throw new Error(`Task source ${id} is already registered`);
    const source = { poll, onError, running: false, requested: false };
    this.sources.set(id, source);
    this.wake(id);
    return () => { if (this.sources.get(id) === source) this.sources.delete(id); };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.pollAll(), 1_000);
    this.timer.unref();
    this.pollAll();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const source of this.sources.values()) source.requested = false;
  }

  /** Wake after a durable input arrives. A busy source gets one more pass when it settles. */
  wake(id: string): void {
    const source = this.sources.get(id);
    if (!this.timer || !source) return;
    if (source.running) { source.requested = true; return; }
    this.poll(id, source);
  }

  private pollAll(): void {
    for (const [id, source] of this.sources) if (!source.running) this.poll(id, source);
  }

  private poll(id: string, source: ScheduledTaskSource): void {
    source.running = true;
    void Promise.resolve().then(() => {
      if (this.timer && this.sources.get(id) === source) return source.poll();
    }).catch(error => {
      if (source.onError) source.onError(error);
      else console.warn(`[scheduler] ${id} pass failed`, error instanceof Error ? error.message : String(error));
    }).finally(() => {
      source.running = false;
      if (!source.requested || this.sources.get(id) !== source) return;
      source.requested = false;
      this.wake(id);
    });
  }
}
