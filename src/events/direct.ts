import type { DirectConversation, DirectMessage } from '../data/direct.js';
import type { ReactionGroup } from '../data/reactions.js';
import { publishEvent } from '../infra/rabbitmq.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('direct-events');
export type DirectEventType =
  | 'direct.message.created' | 'direct.message.updated' | 'direct.message.deleted'
  | 'direct.reaction.added' | 'direct.reaction.removed';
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
