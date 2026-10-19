import type { Channel, ConsumeMessage } from "amqplib";
import type { Server as SocketIOServer } from "socket.io";

import { config } from "../config/index.js";
import { markChannelDeleted } from "../data/channels.js";
import {
  getRabbitMQChannel,
  parseEventMessage,
  tryClaimEventId,
} from "../infra/rabbitmq.js";
import { loggerFor } from "../logging/logger.js";

const logger = loggerFor("ws-channel-deleted");

const QUEUE = "discordia-messaging.channel-deleted";
const CHANNEL_DELETED_ROUTING_KEY = "channel.deleted";
const SERVER_DELETED_ROUTING_KEY = "server.deleted";

const handleChannelDeleted = async (
  io: SocketIOServer,
  channelId: string,
): Promise<void> => {
  await markChannelDeleted(channelId);
  io.in(channelId).disconnectSockets(true);
  logger.info(
    { channelId },
    "channel.deleted: marked deleted and disconnected sockets",
  );
};

const handleMessage = async (
  io: SocketIOServer,
  ch: Channel,
  msg: ConsumeMessage,
): Promise<void> => {
  const parsed = parseEventMessage(msg);
  if (!parsed) {
    logger.error(
      "channel/server.deleted: malformed message or missing eventId, discarding",
    );
    ch.nack(msg, false, false);
    return;
  }
  const { eventId, event } = parsed;
  const type = msg.fields.routingKey;

  try {
    const isNew = await tryClaimEventId(eventId);
    if (!isNew) {
      logger.info(
        { eventId, type },
        "channel/server.deleted: duplicate eventId, ack without reprocessing",
      );
      ch.ack(msg);
      return;
    }

    if (type === CHANNEL_DELETED_ROUTING_KEY) {
      const channelId =
        typeof event.channelId === "string" ? event.channelId : undefined;
      if (!channelId) {
        logger.error(
          { eventId, event },
          "channel.deleted: missing channelId, discarding",
        );
        ch.nack(msg, false, false);
        return;
      }
      await handleChannelDeleted(io, channelId);
      ch.ack(msg);
      return;
    }

    if (type === SERVER_DELETED_ROUTING_KEY) {
      // BLOQUEANTE — pendiente de revisión conjunta con F antes de mergear.
      // El contrato no define el shape de server.deleted (sin ejemplo JSON,
      // confirmado por grep sobre docs/contracts y ADR-0002). Este servicio
      // no tiene ninguna tabla/relación channelId -> serverId (Cassandra no
      // guarda ese dato; vive en discordia-servers/PostgreSQL — confirmado
      // por grep sobre todo el repo). Sin uno de los dos:
      //   (a) el payload trae una lista de channelIds, o
      //   (b) un endpoint de discordia-servers para resolver serverId -> channelIds,
      // este servicio NO PUEDE marcar los canales de un servidor borrado.
      // Se ackea (no se reencola): no es un fallo transitorio, es un caso no
      // soportado hoy — reencolar solo generaría ruido sin resolver nada.
      logger.error(
        { eventId, event },
        "server.deleted: evento reconocido pero SIN EFECTO — no se puede resolver channelId(s) desde este servicio (ver TODO/bloqueante en el código)",
      );
      ch.ack(msg);
      return;
    }

    logger.warn({ eventId, type }, "routing key inesperado, descartando");
    ch.ack(msg);
  } catch (error) {
    logger.error(
      { err: error, eventId, type },
      "channel/server.deleted: processing failed, requeueing",
    );
    ch.nack(msg, false, true);
  }
};

let started = false;

/**
 * Cola propia bindeada a channel.deleted y server.deleted en el exchange de
 * discordia-servers. channel.deleted marca la tabla deleted_channels y
 * desconecta cualquier socket activo del canal. server.deleted queda
 * bloqueado sin efecto — ver comentario en handleMessage.
 */
export const initChannelDeletedConsumer = async (
  io: SocketIOServer,
): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  const ch = getRabbitMQChannel();

  await ch.assertQueue(QUEUE, { durable: true });
  await ch.bindQueue(
    QUEUE,
    config.rabbitmq.serversExchange,
    CHANNEL_DELETED_ROUTING_KEY,
  );
  await ch.bindQueue(
    QUEUE,
    config.rabbitmq.serversExchange,
    SERVER_DELETED_ROUTING_KEY,
  );

  await ch.consume(
    QUEUE,
    (msg) => {
      if (!msg) {
        return;
      }
      void handleMessage(io, ch, msg);
    },
    { noAck: false },
  );

  logger.info({ queue: QUEUE }, "channel/server-deleted consumer ready");
};
