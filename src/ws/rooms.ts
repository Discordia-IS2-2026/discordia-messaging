/** Room por usuario, prefijado para no colisionar con rooms de canal (channelId pelado). */
export const userRoom = (userId: string): string => `user:${userId}`;
