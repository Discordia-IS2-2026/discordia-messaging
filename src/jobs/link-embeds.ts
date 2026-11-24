import { config } from '../config/index.js';
import { getDirectConversation, getDirectMessage, setDirectMessageEmbeds, type DirectMessage } from '../data/direct.js';
import { extractPreviewUrls, type MessageEmbed } from '../data/embeds.js';
import { bucketForMessageId, setMessageEmbeds, type Message } from '../data/messages.js';
import { publishDirectEvent } from '../events/direct.js';
import { publishEvent, type MessageUpdatedEventPayload } from '../infra/rabbitmq.js';
import { unfurl } from '../infra/unfurl.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('link-embeds');

/**
 * Cuántos mensajes se procesan a la vez. Las vistas previas son best effort: si
 * llegan muchos mensajes con links juntos, los que sobran se quedan sin tarjeta
 * en vez de abrir cientos de conexiones salientes.
 */
const MAX_IN_FLIGHT = 16;
let inFlight = 0;

const sameEmbeds = (a: readonly MessageEmbed[], b: readonly MessageEmbed[]): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** Las tarjetas de las URLs del texto, en el mismo orden (las que fallan no van). */
export const resolveEmbeds = async (content: string): Promise<MessageEmbed[]> => {
  const urls = extractPreviewUrls(content);
  if (urls.length === 0) return [];
  const embeds = await Promise.all(urls.map((url) => unfurl(url)));
  return embeds.filter((embed): embed is MessageEmbed => embed !== null);
};

/** Corre `job` sin bloquear al que llama; nunca lanza. */
const runInBackground = (name: string, ids: Record<string, string>, job: () => Promise<void>): Promise<void> => {
  if (!config.linkPreviews.enabled) return Promise.resolve();
  if (inFlight >= MAX_IN_FLIGHT) {
    logger.warn({ ...ids }, `${name}: too many link previews in flight, skipping`);
    return Promise.resolve();
  }
  inFlight += 1;
  return job()
    .catch((error: unknown) => logger.error({ err: error, ...ids }, `${name} failed`))
    .finally(() => {
      inFlight -= 1;
    });
};

/**
 * Después de enviar o editar un mensaje de canal: arma las vistas previas, las
 * guarda y, si cambiaron, publica `message.updated` con `embeds`. Devuelve la
 * promesa para los tests; las rutas no la esperan.
 */
export const scheduleChannelEmbeds = (message: Message, serverId?: string): Promise<void> =>
  runInBackground('channel embeds', { channelId: message.channelId, messageId: message.messageId }, async () => {
    if (message.deleted || message.system) return;
    const embeds = await resolveEmbeds(message.content);
    if (sameEmbeds(embeds, message.embeds ?? [])) return;
    const saved = await setMessageEmbeds({
      channelId: message.channelId,
      messageId: message.messageId,
      content: message.content,
      embeds,
    });
    if (!saved) return;
    const payload: MessageUpdatedEventPayload = {
      channelId: message.channelId,
      bucket: bucketForMessageId(message.messageId),
      messageId: message.messageId,
      authorId: message.authorId,
      content: message.content,
      edited: message.edited,
      deleted: false,
      createdAt: message.createdAt,
      embeds,
      ...(serverId ? { serverId } : {}),
    };
    await publishEvent('message.updated', payload);
  });

/** Lo mismo para un mensaje de chat privado: publica `dm.updated` con el mensaje releído. */
export const scheduleDirectEmbeds = (message: DirectMessage): Promise<void> =>
  runInBackground(
    'direct embeds',
    { conversationId: message.conversationId, messageId: message.messageId },
    async () => {
      if (message.deleted || message.system) return;
      const embeds = await resolveEmbeds(message.content);
      if (sameEmbeds(embeds, message.embeds ?? [])) return;
      const saved = await setDirectMessageEmbeds({
        conversationId: message.conversationId,
        messageId: message.messageId,
        content: message.content,
        embeds,
      });
      if (!saved) return;
      await publishDirectEvent('dm.updated', async () => ({
        conversation: await getDirectConversation(message.conversationId, message.authorId),
        message: await getDirectMessage(message.conversationId, message.messageId),
      }));
    },
  );
