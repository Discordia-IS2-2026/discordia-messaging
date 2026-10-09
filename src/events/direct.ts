import type { DirectConversation, DirectMessage } from '../data/direct.js';
import type { ReactionGroup } from '../data/reactions.js';
import { publishEvent } from '../infra/rabbitmq.js';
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
  | 'dm.reaction.added' | 'dm.reaction.removed';
export type DirectEventPayload = { conversation: DirectConversation } & (
  { message: DirectMessage } |
  { messageId: string; emoji: string; userId: string; reactions: ReactionGroup[] }
);

// Persistence is authoritative, as for channels. A broker failure must not
// report a failed send after Cassandra has already saved it.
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
  try {
    await publishEvent('dm.created', payload);
  } catch (error) {
    logger.error({ err: error, type: 'dm.created' }, 'failed to publish DM notification event');
  }
};
