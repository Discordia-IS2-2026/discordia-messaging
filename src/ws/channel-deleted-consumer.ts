import type { Channel, ConsumeMessage } from 'amqplib';
import type { Server as SocketIOServer } from 'socket.io';

import { config } from '../config/index.js';
import { markChannelDeleted } from '../data/channels.js';
import { purgeChannel } from '../data/purge.js';
import {
  addRabbitMQSetup,
  logConsumerFailure,
  isEventProcessed,
  parseEventMessage,
  tryClaimEventId,
} from '../infra/rabbitmq.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('ws-channel-deleted');

const QUEUE = 'discordia-messaging.channel-deleted';
const CHANNEL_DELETED_ROUTING_KEY = 'channel.deleted';
const SERVER_DELETED_ROUTING_KEY = 'server.deleted';

/** servers manda los datos en payload y una copia en la raíz; se acepta cualquiera. */
const field = (event: Record<string, unknown>, name: string): unknown => {
  const payload =
    typeof event.payload === 'object' && event.payload !== null
      ? (event.payload as Record<string, unknown>)
      : {};
  return payload[name] ?? event[name];
};

/** channelCreatedAt es opcional (eventos viejos no lo traen); uno inválido se ignora. */
const parseCreatedAt = (raw: unknown): Date | undefined => {
  if (typeof raw !== 'string') return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

/**
 * Orden deliberado:
 * 1. marca en deleted_channels: desde acá todo request nuevo da 404 y no escribe;
 * 2. corta los sockets del canal;
 * 3. purga física de mensajes, índice y reacciones (CA 1: borrado permanente).
 * La marca se conserva (es una lápida sin contenido): impide que un request
 * tardío vuelva a escribir en un canal que ya no existe.
 */
const handleChannelDeleted = async (
  io: SocketIOServer,
  channelId: string,
  channelCreatedAt: Date | undefined,
): Promise<void> => {
  await markChannelDeleted(channelId);
  io.in(channelId).disconnectSockets(true);
  const { messages } = await purgeChannel(channelId, channelCreatedAt);
  logger.info({ channelId, messages }, 'channel.deleted: marked, disconnected and purged');
};

const handleMessage = async (
  io: SocketIOServer,
  ch: Channel,
  msg: ConsumeMessage,
): Promise<void> => {
  const parsed = parseEventMessage(msg);
  if (!parsed) {
    logger.error('channel/server.deleted: malformed message or missing eventId, discarding');
    ch.nack(msg, false, false);
    return;
  }
  const { eventId, event } = parsed;
  const type = msg.fields.routingKey;

  try {
    if (await isEventProcessed(eventId)) {
      logger.info(
        { eventId, type },
        'channel/server.deleted: duplicate eventId, ack without reprocessing',
      );
      ch.ack(msg);
      return;
    }

    if (type === CHANNEL_DELETED_ROUTING_KEY) {
      const channelId = field(event, 'channelId');
      if (typeof channelId !== 'string') {
        logger.error({ eventId }, 'channel.deleted: missing channelId, discarding');
        ch.nack(msg, false, false);
        return;
      }
      await handleChannelDeleted(io, channelId, parseCreatedAt(field(event, 'channelCreatedAt')));
      // El eventId se registra DESPUÉS del efecto: si la purga falla, el reintento
      // la vuelve a correr en vez de tomarlo como duplicado. Como el efecto es
      // idempotente, procesarlo dos veces (dos entregas a la vez) no rompe nada.
      await tryClaimEventId(eventId);
      ch.ack(msg);
      return;
    }

    if (type === SERVER_DELETED_ROUTING_KEY) {
      // Sin efecto propio a propósito: servers publica un channel.deleted por cada
      // canal del servidor y ese evento es el que purga (este servicio no conoce la
      // relación canal → servidor).
      logger.info({ eventId }, 'server.deleted: covered by the channel.deleted of each channel');
      await tryClaimEventId(eventId);
      ch.ack(msg);
      return;
    }

    logger.warn({ eventId, type }, 'routing key inesperado, descartando');
    ch.ack(msg);
  } catch (error) {
    logger.error(
      { err: error, eventId, type },
      'channel/server.deleted: processing failed, requeueing',
    );
    ch.nack(msg, false, true);
  }
};

const onHandlerFailure = logConsumerFailure(QUEUE);

let started = false;

/**
 * Cola propia bindeada a channel.deleted y server.deleted en el exchange de
 * discordia-servers. channel.deleted marca deleted_channels, desconecta los
 * sockets del canal y purga sus mensajes.
 */
export const initChannelDeletedConsumer = async (io: SocketIOServer): Promise<void> => {
  if (started) {
    return;
  }
  started = true;

  // Se reaplica con un channel nuevo después de cada reconexión a RabbitMQ.
  await addRabbitMQSetup(async (ch) => {
    await ch.assertQueue(QUEUE, { durable: true });
    await ch.bindQueue(QUEUE, config.rabbitmq.serversExchange, CHANNEL_DELETED_ROUTING_KEY);
    await ch.bindQueue(QUEUE, config.rabbitmq.serversExchange, SERVER_DELETED_ROUTING_KEY);

    await ch.consume(
      QUEUE,
      (msg) => {
        if (!msg) {
          return;
        }
        void handleMessage(io, ch, msg).catch(onHandlerFailure);
      },
      { noAck: false },
    );

    logger.info({ queue: QUEUE }, 'channel/server-deleted consumer ready');
  });
};
