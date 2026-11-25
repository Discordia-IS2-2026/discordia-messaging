import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';

const logger = loggerFor('mentions');

/** Menciones ya validadas por `discordia-servers`. */
export interface ResolvedMentions {
  /** Usuarios a notificar: `<@userId>` válidos + miembros de los roles aceptados. */
  userIds: string[];
  /** Roles aceptados (`<@&roleId>`): existen en el servidor y el autor puede mencionarlos. */
  roleIds: string[];
  /** `true` si `@everyone` fue aceptado (CA3). */
  everyone: boolean;
}

export interface MentionCandidates {
  /** Ids de `<@userId>` extraídos del content. */
  userIds: string[];
  /** Ids de `<@&roleId>` extraídos del content (CA2). */
  roleIds: string[];
  /** `true` si el content contiene `@everyone` (CA3). */
  everyone?: boolean;
}

const EMPTY: ResolvedMentions = { userIds: [], roleIds: [], everyone: false };

const filterUuids = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))
    : [];

/**
 * GET /internal/servers/{serverId}/mentions?userIds={csv}&roleIds={csv} en
 * `discordia-servers` (docs/contracts/mensajeria.contract.md, "Menciones").
 *
 * - `userIds`: intersección con los miembros reales del servidor.
 * - `roleIds`: roles que servers acepta (pertenecen al servidor y el autor tiene
 *   MENTION_ROLES) y que además se expanden a sus miembros en `userIds`.
 * - `everyone`: `true` si el author tiene MENTION_EVERYONE; servers expande todos
 *   los miembros del servidor en `userIds`. El autor viaja en `x-user-id` para
 *   que servers evalúe ambos permisos.
 *
 * Fail-soft: ante cualquier fallo (URL sin configurar, timeout, error de red,
 * status != 200 o body inválido) devuelve listas vacías. Un fallo de validación
 * nunca tumba el envío: Cassandra es la fuente de verdad del mensaje y los
 * tokens quedan como texto plano.
 */
export const resolveMentions = async (
  serverId: string,
  authorId: string | undefined,
  candidates: MentionCandidates,
): Promise<ResolvedMentions> => {
  if (candidates.userIds.length === 0 && candidates.roleIds.length === 0 && !candidates.everyone) {
    return EMPTY;
  }
  if (!config.serversServiceUrl) {
    logger.warn({ serverId }, 'SERVERS_SERVICE_URL is not configured; dropping mentions');
    return EMPTY;
  }

  const query = new URLSearchParams();
  if (candidates.userIds.length > 0) query.set('userIds', candidates.userIds.join(','));
  if (candidates.roleIds.length > 0) query.set('roleIds', candidates.roleIds.join(','));
  if (candidates.everyone) query.set('everyone', 'true');
  const url =
    `${config.serversServiceUrl}/internal/servers/${encodeURIComponent(serverId)}` +
    `/mentions?${query.toString()}`;

  try {
    const headers: Record<string, string> = {
      ...(authorId ? { 'x-user-id': authorId } : {}),
      // Servers exige x-internal-token en /internal/* si INTERNAL_SERVICE_TOKEN está definido.
      ...(process.env.INTERNAL_SERVICE_TOKEN
        ? { 'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN }
        : {}),
    };
    const response = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    if (response.status !== 200) {
      logger.warn(
        { serverId, status: response.status },
        'mention resolution returned a non-200; dropping mentions',
      );
      return EMPTY;
    }

    const body = (await response.json()) as {
      userIds?: unknown;
      roleIds?: unknown;
      everyone?: unknown;
    };
    const requestedRoles = new Set(candidates.roleIds);
    return {
      userIds: filterUuids(body.userIds),
      // Defensa: servers solo debería devolver roles pedidos.
      roleIds: filterUuids(body.roleIds).filter((roleId) => requestedRoles.has(roleId)),
      // Defensa: no aceptamos @everyone si no lo pedimos.
      everyone: Boolean(candidates.everyone) && body.everyone === true,
    };
  } catch (error) {
    logger.error({ err: error, serverId }, 'mention resolution failed; dropping mentions');
    return EMPTY;
  }
};
