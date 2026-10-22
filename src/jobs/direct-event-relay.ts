import { completeDirectEvent, recoverDirectSend } from "../data/direct.js";
import {
  DIRECT_OUTBOX_SHARDS,
  pendingDirectEvents,
} from "../data/direct-outbox.js";
import { publishDmCreated } from "../events/direct.js";
import { directEventPublisher } from "../infra/confirmed-publisher.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("dm-outbox");
const defaults = {
  list: pendingDirectEvents,
  recover: recoverDirectSend,
  publish: publishDmCreated,
  complete: completeDirectEvent,
};

/** No in-memory delivery queue: a fresh process discovers all pending intents. */
export class DirectEventRelay {
  private readonly cursors: (string | undefined)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;
  private stopped = true;
  private stopping = false;

  constructor(
    private readonly dependencies = defaults,
    private readonly intervalMs = 1000,
  ) {}

  async runOnce(): Promise<void> {
    if (this.active) return this.active;
    this.active = this.drain().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async drain(): Promise<void> {
    for (let shard = 0; shard < DIRECT_OUTBOX_SHARDS; shard++) {
      if (this.stopping) return;
      try {
        const pending = await this.dependencies.list(
          shard,
          this.cursors[shard],
        );
        for (const intent of pending) {
          if (this.stopping) return;
          this.cursors[shard] = intent.messageId;
          try {
            // Repairs partial writes before either consumer can see the event.
            const message = await this.dependencies.recover(intent);
            if (!message) continue; // Confirmed previously; cleanup was repaired.
            await this.dependencies.publish(message, intent.recipientId);
            await this.dependencies.complete(intent);
          } catch (error) {
            logger.warn(
              { err: error, messageId: intent.messageId },
              "DM event remains pending; will retry",
            );
          }
        }
        if (pending.length < 50) this.cursors[shard] = undefined;
      } catch (error) {
        logger.warn({ err: error, shard }, "cannot read DM outbox; will retry");
      }
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.stopping = false;
    const tick = async () => {
      await this.runOnce();
      if (!this.stopped)
        this.timer = setTimeout(() => {
          void tick();
        }, this.intervalMs);
    };
    void tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping = true;
    clearTimeout(this.timer);
    await this.active;
  }
}

const relay = new DirectEventRelay();
export async function startDirectEventRelay(): Promise<void> {
  await directEventPublisher.start();
  relay.start();
}
export async function stopDirectEventRelay(): Promise<void> {
  // Closing the channel releases any pending confirmation before waiting.
  const stopped = relay.stop();
  await directEventPublisher.close();
  await stopped;
}
