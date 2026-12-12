import { EventEmitter } from 'node:events';
import { createWriteStream, type WriteStream } from 'node:fs';
import type { TimelineEvent } from '../contracts/types.js';
import { nowIso } from '../util/ids.js';

/**
 * Append-only session event timeline with a monotonic sequence number (spec §8.2, §12.2).
 * Persisted as JSONL; recent events kept in memory for queries and live streaming (SSE).
 */
export class Timeline extends EventEmitter {
  private seqCounter = 0;
  private events: TimelineEvent[] = [];
  private stream: WriteStream;

  constructor(
    private readonly sessionId: string,
    file: string,
    private readonly keep = 5000,
  ) {
    super();
    this.setMaxListeners(100);
    this.stream = createWriteStream(file, { flags: 'a', mode: 0o600 });
    this.stream.on('error', () => undefined);
  }

  get seq(): number {
    return this.seqCounter;
  }

  append(type: string, data: Record<string, unknown>, extra: { tab_id?: string; action_id?: string } = {}): TimelineEvent {
    const ev: TimelineEvent = { seq: ++this.seqCounter, ts: nowIso(), session_id: this.sessionId, type, ...extra, data };
    this.events.push(ev);
    if (this.events.length > this.keep) this.events.splice(0, this.events.length - this.keep);
    this.stream.write(JSON.stringify(ev) + '\n');
    this.emit('event', ev);
    return ev;
  }

  since(seq: number, filter?: (e: TimelineEvent) => boolean): TimelineEvent[] {
    return this.events.filter((e) => e.seq > seq && (!filter || filter(e)));
  }

  all(): TimelineEvent[] {
    return [...this.events];
  }

  close(): Promise<void> {
    return new Promise((r) => this.stream.end(r));
  }
}
