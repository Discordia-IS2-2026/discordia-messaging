import type { Channel, ConsumeMessage } from "amqplib";
import type { Server as SocketIOServer } from "socket.io";

import {
  getRabbitMQChannel,
  MESSAGING_EXCHANGE,
  parseEventMessage,
  tryClaimEventId,
} from "../infra/rabbitmq.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("ws-fanout");

const QUEUE = "discordia-messaging.ws-fanout";
const ROUTING_KEYS = [
  "message.created",
  "message.updated",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
];

const handleFanoutMessage = async (
  io: SocketIOServer,
  ch: Channel,
  msg: ConsumeMessage,
): Promise<void> => {
  const parsed = parseEventMessage(msg);
  if (!parsed) {
    logger.error("ws-fanout: malformed message or missing eventId, discarding");
    ch.nack(msg, false, false);
    return;
  }
  const { eventId, event } = parsed;

  const channelId =
    typeof event.channelId === "string" ? event.channelId : undefined;
  if (!channelId) {
    logger.error(
      { eventId, event },
      "ws-fanout: missing channelId in payload, discarding",
    );
    ch.nack(msg, false, false);
    return;
  }

  // El routing key de la entrega AMQP es la fuente de verdad del tipo de
  // evento (no el campo "type" del body) — es lo que efectivamente enrutó
  // el mensaje a esta cola.
  const type = msg.fields.routingKey;

  try {
    const isNew = await tryClaimEventId(eventId);
    if (!isNew) {
      logger.info(
        { eventId, type },
        "ws-fanout: duplicate eventId, ack without reprocessing",
      );
      ch.ack(msg);
      return;
    }

    io.to(channelId).emit(type, event);
    logger.info(
      { eventId, type, channelId },
      "ws-fanout: event emitted to room",
    );

    ch.ack(msg);
  } catch (error) {
    logger.error(
      { err: error, eventId, type, channelId },
      "ws-fanout: processing failed, requeueing",
    );
    ch.nack(msg, false, true);
  }
};

let started = false;

/**
 * Declara la cola propia de fanout a WS, bindeada a message.created/updated/
 * deleted en discordia.messaging, y reenvía cada evento a io.to(channelId).
 * Requiere que initRabbitMQ() ya haya corrido (usa el channel compartido) y
 * que exista el Server de socket.io (createSocketServer()).
 */
export const initWsFanoutConsumer = async (
  io: SocketIOServer,
): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  const ch = getRabbitMQChannel();

  await ch.assertQueue(QUEUE, { durable: true });
  await Promise.all(
    ROUTING_KEYS.map((key) => ch.bindQueue(QUEUE, MESSAGING_EXCHANGE, key)),
  );

  await ch.consume(
    QUEUE,
    (msg) => {
      if (!msg) {
        return;
      }
      void handleFanoutMessage(io, ch, msg);
    },
    { noAck: false },
  );

  logger.info(
    { queue: QUEUE, routingKeys: ROUTING_KEYS },
    "ws fanout consumer ready",
  );
};
