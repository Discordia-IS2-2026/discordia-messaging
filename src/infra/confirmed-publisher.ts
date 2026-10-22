import type { ConfirmChannel, Message } from "amqplib";
import type { Logger } from "pino";

import { config } from "../config/index.js";
import { loggerFor } from "../logging/logger.js";
import { RabbitMQConnection } from "./rabbitmq-connection.js";
import type { RabbitMQConnectionOptions } from "./rabbitmq-connection.js";

const EXCHANGE = "discordia.messaging";
// Each consumer owns its queue declaration (Notifications has DLQ arguments).
// Binding existing queues also checks they exist. Do not confirm/drop an event
// before Notifications has ever started and declared its durable queue.
const DELIVERY_QUEUES = [
  "discordia-messaging.ws-fanout",
  "discordia-notifications.messaging",
];

export class ConfirmedEventPublisher {
  private readonly connection: RabbitMQConnection;

  constructor(
    url: string,
    logger: Logger,
    options: RabbitMQConnectionOptions = {},
    private readonly timeoutMs = 10_000,
  ) {
    this.connection = new RabbitMQConnection(url, logger, {
      ...options,
      confirm: true,
    });
    void this.connection.addSetup(async (ch) => {
      await ch.assertExchange(EXCHANGE, "topic", { durable: true });
      for (const queue of DELIVERY_QUEUES)
        await ch.bindQueue(queue, EXCHANGE, "dm.created");
    });
  }

  start(): Promise<void> {
    return this.connection.start();
  }
  close(): Promise<void> {
    return this.connection.close();
  }

  async publish(
    event: { eventId: string; type: string } & object,
  ): Promise<void> {
    const ch = this.connection.getChannel() as ConfirmChannel | undefined;
    if (!ch) throw new Error("confirmed publisher is not connected");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ch.removeListener("return", onReturn);
        ch.removeListener("close", onClose);
        if (error) reject(error);
        else resolve();
      };
      const onReturn = (message: Message) => {
        if (message.properties.messageId === event.eventId)
          finish(new Error("DM event was unroutable"));
      };
      const onClose = () =>
        finish(new Error("confirm channel closed before acknowledgement"));
      const timer = setTimeout(() => {
        finish(new Error("broker confirmation timed out"));
        // Rebuild the publisher channel to discard ambiguous buffered writes.
        void ch.close().catch(() => undefined);
      }, this.timeoutMs);
      ch.on("return", onReturn);
      ch.once("close", onClose);
      try {
        // A false return is backpressure, NOT a nack. Only the callback confirms
        // broker acceptance. The relay publishes sequentially, bounding memory.
        ch.publish(
          EXCHANGE,
          event.type,
          Buffer.from(JSON.stringify(event)),
          {
            contentType: "application/json",
            persistent: true,
            mandatory: true,
            messageId: event.eventId,
          },
          (error: Error | null) => finish(error),
        );
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error("confirmed publish failed"),
        );
      }
    });
  }
}

export const directEventPublisher = new ConfirmedEventPublisher(
  config.rabbitmq.url,
  loggerFor("dm-publisher"),
);
