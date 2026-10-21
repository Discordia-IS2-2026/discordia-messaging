import type { Channel, ConsumeMessage } from "amqplib";
import type { Server as SocketIOServer } from "socket.io";

import { config } from "../config/index.js";
import {
  addRabbitMQSetup,
  logConsumerFailure,
  parseEventMessage,
  tryClaimEventId,
} from "../infra/rabbitmq.js";
import { loggerFor } from "../logging/logger.js";
import { UUID_RE } from "../validation.js";

const logger = loggerFor("ws-server-suspended");

const QUEUE = "discordia-messaging.server-suspended";
const ROUTING_KEY = "server.suspended";

/**
 * servers manda los channelIds del servidor en el evento (este servicio no
 * conoce la relación canal → servidor). Se aceptan en la raíz o en payload.
 */
const extractChannelIds = (
  event: Record<string, unknown>,
): string[] | undefined => {
  const payload =
    typeof event.payload === "object" && event.payload !== null
      ? (event.payload as Record<string, unknown>)
      : {};
  const raw = Array.isArray(event.channelIds)
    ? event.channelIds
    : payload.channelIds;
  if (
    !Array.isArray(raw) ||
    !raw.every((id) => typeof id === "string" && UUID_RE.test(id))
  ) {
    return undefined;
  }
  return raw as string[];
};

const handleServerSuspended = async (
  io: SocketIOServer,
  ch: Channel,
  msg: ConsumeMessage,
): Promise<void> => {
  const parsed = parseEventMessage(msg);
  if (!parsed) {
    logger.error(
      "server.suspended: malformed message or missing eventId, discarding",
    );
    ch.nack(msg, false, false);
    return;
  }
  const { eventId, event } = parsed;

  const channelIds = extractChannelIds(event);
  if (!channelIds) {
    logger.error(
      { eventId },
      "server.suspended: missing or invalid channelIds, discarding",
    );
    ch.nack(msg, false, false);
    return;
  }

  try {
    const isNew = await tryClaimEventId(eventId);
    if (!isNew) {
      logger.info(
        { eventId },
        "server.suspended: duplicate eventId, ack without reprocessing",
      );
      ch.ack(msg);
      return;
    }

    // Solo los sockets de los canales de este servidor: los del mismo usuario en
    // otros servidores siguen conectados (por eso no se usa la room user:{id}).
    // No se guarda ninguna marca: la fuente de verdad es servers, que niega el
    // reconnect (check de membresía 200 allowed:false) mientras dure la suspensión
    // y vuelve a permitirlo al reactivar, sin limpieza de este lado.
    if (channelIds.length > 0) io.in(channelIds).disconnectSockets(true);
    logger.info(
      { eventId, channels: channelIds.length },
      "server.suspended: disconnected sockets of the server channels",
    );
    ch.ack(msg);
  } catch (error) {
    logger.error(
      { err: error, eventId },
      "server.suspended: processing failed, requeueing",
    );
    ch.nack(msg, false, true);
  }
};

const onHandlerFailure = logConsumerFailure(QUEUE);

let started = false;

/**
 * Cola propia bindeada a server.suspended en el exchange de discordia-servers.
 * Cierra de inmediato los WebSockets abiertos en canales del servidor suspendido.
 */
export const initServerSuspendedConsumer = async (
  io: SocketIOServer,
): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  // Se reaplica con un channel nuevo después de cada reconexión a RabbitMQ.
  await addRabbitMQSetup(async (ch) => {
    await ch.assertQueue(QUEUE, { durable: true });
    await ch.bindQueue(QUEUE, config.rabbitmq.serversExchange, ROUTING_KEY);

    await ch.consume(
      QUEUE,
      (msg) => {
        if (!msg) {
          return;
        }
        void handleServerSuspended(io, ch, msg).catch(onHandlerFailure);
      },
      { noAck: false },
    );

    logger.info(
      { queue: QUEUE, routingKey: ROUTING_KEY },
      "server.suspended consumer ready",
    );
  });
};
