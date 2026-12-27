import type { ServerSseEvent } from "@echo-relay/shared";

export type EventListener = (event: ServerSseEvent) => void;

export class EventBus {
  private readonly listeners = new Set<EventListener>();

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: ServerSseEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one broken stream does not block others
      }
    }
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}
