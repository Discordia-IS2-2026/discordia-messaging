import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';

const logger = loggerFor('mentions');

/**
 * GET /internal/servers/{serverId}/mentions?userIds={csv} en `discordia-servers`
 * (docs/contracts/mensajeria.contract.md, "Integración con la validación de
 * menciones"). Devuelve la intersección entre los ids pedidos y los miembros
 * reales del servidor; los ids inexistentes o no-miembros se filtran.
 *
 * Fail-soft: ante cualquier fallo (URL sin configurar, timeout, error de red,
 * status != 200 o body inválido) devuelve `[]`. Un fallo de validación nunca
 * tumba el envío: Cassandra es la fuente de verdad del mensaje.
 */
export const resolveMentionedMembers = async (
  serverId: string,
  userIds: string[],
): Promise<string[]> => {
  if (userIds.length === 0) {
    return [];
  }
  if (!config.serversServiceUrl) {
    logger.warn({ serverId }, 'SERVERS_SERVICE_URL is not configured; dropping mentions');
    return [];
  }

  const url =
    `${config.serversServiceUrl}/internal/servers/${encodeURIComponent(serverId)}` +
    `/mentions?userIds=${encodeURIComponent(userIds.join(','))}`;

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (response.status !== 200) {
      logger.warn(
        { serverId, status: response.status },
        'mention resolution returned a non-200; dropping mentions',
      );
      return [];
    }

    const body = (await response.json()) as { userIds?: unknown };
    if (!Array.isArray(body.userIds)) {
      return [];
    }
    return body.userIds.filter((id): id is string => typeof id === 'string' && UUID_RE.test(id));
  } catch (error) {
    logger.error({ err: error, serverId }, 'mention resolution failed; dropping mentions');
    return [];
  }
};
