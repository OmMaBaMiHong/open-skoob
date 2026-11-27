export interface TaskStreamEvent {
  readonly sequence: number;
  readonly type: string;
  readonly data: unknown;
}

export interface EventSourceLike {
  close(): void;
  addEventListener?(type: string, listener: (event: { data: string; lastEventId: string }) => void): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export class TaskEventStream {
  private readonly url: string;
  private readonly factory: EventSourceFactory;
  private source?: EventSourceLike;
  private sequence = 0;
  private listener?: (event: TaskStreamEvent) => void;

  constructor(url: string, factory: EventSourceFactory = (value) => new EventSource(value)) {
    this.url = url;
    this.factory = factory;
  }

  onEvent(listener: (event: TaskStreamEvent) => void): this {
    this.listener = listener;
    return this;
  }

  recordSequence(sequence: number): void {
    this.sequence = Math.max(this.sequence, sequence);
  }

  connect(): void {
    this.close();
    const separator = this.url.includes("?") ? "&" : "?";
    this.source = this.factory(`${this.url}${separator}after=${this.sequence}`);
    for (const type of ["task.started", "stage.changed", "text.delta", "artifact.changed", "task.warning", "task.completed", "task.failed", "task.cancelled"]) {
      this.source.addEventListener?.(type, (event) => {
        const sequence = Number(event.lastEventId);
        if (Number.isFinite(sequence)) this.recordSequence(sequence);
        this.listener?.({ sequence: this.sequence, type, data: JSON.parse(event.data) });
      });
    }
  }

  close(): void {
    this.source?.close();
    this.source = undefined;
  }
}
