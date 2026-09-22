import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('membership');

export class MembershipCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MembershipCheckError';
  }
}

/**
 * GET /internal/channels/{channelId}/membership?userId={userId} en
 * discordia-servers (docs/contracts/mensajeria.contract.md). 200 {allowed:true}
 * → true; 403 → false; cualquier otra respuesta/timeout/error de red → throw
 * (fail-closed: la conexión o lectura se rechaza).
 */
const checkMembership = async (userId: string, channelId: string): Promise<boolean> => {
  if (!config.serversServiceUrl) {
    throw new MembershipCheckError('SERVERS_SERVICE_URL is not configured');
  }

  const url =
    `${config.serversServiceUrl}/internal/channels/${encodeURIComponent(channelId)}` +
    `/membership?userId=${encodeURIComponent(userId)}`;

  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

  if (response.status === 403) {
    return false;
  }
  if (response.status !== 200) {
    throw new MembershipCheckError(`unexpected check-membership response: ${response.status}`);
  }

  const body = (await response.json()) as { allowed?: unknown };
  return body.allowed === true;
};

/**
 * Puerta de membresía compartida por el WebSocket (src/ws/server.ts) y el
 * historial (src/http/server.ts). En dev / sin discordia-servers se deja pasar
 * con SKIP_MEMBERSHIP_CHECK=true; con el check activo, falla cerrado
 * (throw MembershipCheckError) ante errores de red o configuración ausente.
 */
export const requireMembership = async (userId: string, channelId: string): Promise<boolean> => {
  if (config.skipMembershipCheck) {
    return true;
  }
  if (!config.serversServiceUrl) {
    logger.error(
      { userId, channelId },
      'SERVERS_SERVICE_URL is not configured and SKIP_MEMBERSHIP_CHECK is false',
    );
    throw new MembershipCheckError('SERVERS_SERVICE_URL is not configured');
  }

  try {
    return await checkMembership(userId, channelId);
  } catch (error) {
    if (error instanceof MembershipCheckError) {
      throw error;
    }
    logger.error({ err: error, userId, channelId }, 'membership check failed');
    throw new MembershipCheckError('membership check failed');
  }
};