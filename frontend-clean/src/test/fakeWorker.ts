/**
 * Minimal Worker stand-in for pool tests. Records posted messages and lets a
 * test reply as the worker would (via onmessage and 'message' listeners).
 */
export class FakeWorker extends EventTarget {
  static instances: FakeWorker[] = [];

  posted: { msg: unknown; transfer: unknown }[] = [];
  terminated = false;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;

  constructor(
    public url: unknown,
    public options?: unknown
  ) {
    super();
    FakeWorker.instances.push(this);
  }

  postMessage(msg: unknown, transfer?: unknown): void {
    this.posted.push({ msg, transfer });
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Deliver a message from the "worker" to the main thread. */
  reply(data: unknown): void {
    const event = new MessageEvent('message', { data });
    Object.defineProperty(event, 'target', { value: this });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }

  fail(message: string): void {
    const event = new ErrorEvent('error', { message });
    this.onerror?.(event);
    this.dispatchEvent(event);
  }

  get last(): { msg: any; transfer: unknown } | undefined {
    return this.posted[this.posted.length - 1] as { msg: any; transfer: unknown } | undefined;
  }
}
