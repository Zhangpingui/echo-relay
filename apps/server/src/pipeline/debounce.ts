import { randomUUID } from "node:crypto";
import type { Message } from "@echo-relay/shared";

export interface DebouncedBatch {
  channelId: string;
  contactId: string;
  batchId: string;
  messages: Message[];
  manualReview?: boolean;
}

interface PendingBucket {
  channelId: string;
  contactId: string;
  batchId: string;
  messages: Message[];
  timer: ReturnType<typeof setTimeout> | null;
}

export class DebounceAggregator {
  private readonly buckets = new Map<string, PendingBucket>();
  private readonly inflight = new Set<Promise<void>>();
  private closed = false;

  constructor(
    private readonly getDebounceMs: () => number,
    private readonly onFlush: (batch: DebouncedBatch) => Promise<void>,
  ) {}

  enqueue(channelId: string, contactId: string, message: Message): {
    batchId: string;
    immediatePromise: Promise<void> | null;
  } {
    if (this.closed) {
      return { batchId: `batch_${randomUUID().slice(0, 12)}`, immediatePromise: null };
    }

    const delayMs = Math.max(0, this.getDebounceMs());
    let bucket = this.buckets.get(contactId);

    if (!bucket) {
      bucket = {
        channelId,
        contactId,
        batchId: `batch_${randomUUID().slice(0, 12)}`,
        messages: [message],
        timer: null,
      };
      this.buckets.set(contactId, bucket);
    } else {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      bucket.messages.push(message);
    }

    if (delayMs === 0) {
      const p = this.flushContact(contactId);
      return { batchId: bucket.batchId, immediatePromise: p };
    }

    bucket.timer = setTimeout(() => {
      void this.flushContact(contactId);
    }, delayMs);

    return { batchId: bucket.batchId, immediatePromise: null };
  }

  flushContact(contactId: string): Promise<void> {
    const bucket = this.buckets.get(contactId);
    if (!bucket) {
      return Promise.resolve();
    }

    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.buckets.delete(contactId);

    const task = Promise.resolve()
      .then(() =>
        this.onFlush({
          channelId: bucket.channelId,
          contactId: bucket.contactId,
          batchId: bucket.batchId,
          messages: bucket.messages,
        }),
      )
      .catch((err) => {
        // Prevent unhandled rejections from crashing background timers
        console.error("[DebounceAggregator] flush error:", err);
      })
      .finally(() => {
        this.inflight.delete(task);
      });

    this.inflight.add(task);
    return task;
  }

  async flushAll(): Promise<void> {
    const keys = Array.from(this.buckets.keys());
    await Promise.all(keys.map((contactId) => this.flushContact(contactId)));
    await this.waitForInflight();
  }

  async waitForInflight(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.all(Array.from(this.inflight));
    }
  }

  async clearAll(): Promise<void> {
    this.closed = true;
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }
    this.buckets.clear();
    await this.waitForInflight();
  }

  pendingCount(): number {
    return this.buckets.size;
  }
}
