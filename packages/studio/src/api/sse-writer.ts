export interface SseFrame { event: string; data: string; id?: string }

/** Only one transport write may be pending; producers never wait for readers. */
export class BoundedSseWriter {
  private readonly queue: Array<{ frame: SseFrame; bytes: number }> = [];
  private bytes = 0;
  private writing = false;
  private closed = false;
  constructor(
    private readonly write: (frame: SseFrame) => Promise<unknown>,
    private readonly disconnect: () => void,
    private readonly maxBytes = 256 * 1024,
  ) {}

  send(frame: SseFrame): void {
    if (this.closed) return;
    const bytes = Buffer.byteLength(frame.data) + Buffer.byteLength(frame.event) + (frame.id?.length ?? 0) + 32;
    if (this.bytes + bytes > this.maxBytes) { this.close(); return; }
    this.bytes += bytes;
    this.queue.push({ frame, bytes });
    void this.flush();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.bytes = 0;
    this.disconnect();
  }
  private async flush(): Promise<void> {
    if (this.writing || this.closed) return;
    this.writing = true;
    try {
      while (!this.closed && this.queue.length) {
        const item = this.queue.shift()!;
        await this.write(item.frame);
        if (!this.closed) this.bytes -= item.bytes;
      }
    } catch { this.close(); }
    finally { this.writing = false; }
  }
}
