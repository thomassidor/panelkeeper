export interface SseEvent {
  id: string | null;
  /** Empty for an id alone: no event, but where to resume from. */
  event: string;
  data: string;
}

/** Parses a Server-Sent Events stream, in whatever chunks it arrives. */
export class SseParser {
  private readonly decoder = new TextDecoder();
  private rest = '';
  private id: string | null = null;
  private event = '';
  private data: string[] = [];

  push(chunk: Uint8Array): SseEvent[] {
    const events: SseEvent[] = [];
    const lines = (this.rest + this.decoder.decode(chunk, { stream: true })).split('\n');
    this.rest = lines.pop()!;
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line === '') {
        const event = this.data.length ? this.event || 'message' : '';
        if (event || this.id !== null)
          events.push({
            id: this.id,
            event,
            data: this.data.join('\n'),
          });
        this.id = null;
        this.event = '';
        this.data = [];
        continue;
      }
      const m = /^([^:]*)(?:: ?(.*))?$/s.exec(line); // `s`: JSON may hold U+2028
      const value = m?.[2] ?? '';
      if (m?.[1] === 'id') this.id = value;
      else if (m?.[1] === 'event') this.event = value;
      else if (m?.[1] === 'data') this.data.push(value);
    }
    return events;
  }
}
