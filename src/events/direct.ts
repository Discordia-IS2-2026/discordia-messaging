import type { DirectConversation, DirectMessage } from '../data/direct.js';
import type { ReactionGroup } from '../data/reactions.js';
import { publishEvent } from '../infra/rabbitmq.js';
import { directEventPublisher } from '../infra/confirmed-publisher.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('direct-events');
export interface DmCreatedPayload {
  conversationId: string;
  messageId: string;
  senderId: string;
  recipientId: string;
  createdAt: string;
}
export type DirectEventType =
  | 'dm.updated' | 'dm.deleted'
  | 'dm.reaction.added' | 'dm.reaction.removed'
  | 'dm.pinned' | 'dm.unpinned';
export type DirectEventPayload = { conversation: DirectConversation } & (
  { message: DirectMessage } |
  { messageId: string; emoji: string; userId: string; reactions: ReactionGroup[] } |
  // dm.pinned: el mensaje y el aviso "X fijó un mensaje" (null si no se pudo crear).
  {
    messageId: string; userId: string; pinnedAt: string;
    message: DirectMessage; systemMessage: DirectMessage | null;
  } |
  // dm.unpinned: a mano o porque se borró el mensaje.
  { messageId: string; userId: string }
);

// Mutation snapshots remain best effort. dm.created uses the durable relay.
export const publishDirectEvent = async (
  type: DirectEventType, payload: () => DirectEventPayload | Promise<DirectEventPayload>,
): Promise<void> => {
  try {
    await publishEvent(type, await payload());
  } catch (error) {
    logger.error({ err: error, type }, 'failed to publish direct event');
  }
};

/** Notification contract: explicit allowlist, never forward message content. */
export const publishDmCreated = async (message: DirectMessage, recipientId: string): Promise<void> => {
  const payload: DmCreatedPayload = {
    conversationId: message.conversationId,
    messageId: message.messageId,
    senderId: message.authorId,
    recipientId,
    createdAt: message.createdAt,
  };
  // messageId is globally unique and remains stable through every recovery.
  // Do not swallow failure: only a broker confirm may complete the outbox row.
  await directEventPublisher.publish({ eventId: message.messageId, type: 'dm.created', ...payload });
};
