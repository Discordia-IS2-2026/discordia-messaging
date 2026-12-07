import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';
import { UUID_RE } from '../validation.js';

const logger = loggerFor('membership');

export class MembershipCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MembershipCheckError';
  }
}

export interface MembershipCheckResult {
  allowed: boolean;
  /** Permisos efectivos calculados por Servers; nunca inferidos de allowed. */
  permissions: string[];
  /**
   * Servidor dueño del canal, si discordia-servers lo devuelve como UUID
   * válido. Un servers sin actualizar no lo manda: el chequeo sigue igual.
   */
  serverId?: string;
  /**
   * Palabras prohibidas del servidor (filtro automático). Servers las manda en
   * check-membership; un servers sin actualizar no las manda y queda `[]`.
   */
  blockedWords: string[];
  /**
   * Fin del aislamiento temporal vigente (ISO 8601), si servers lo informa. Solo
   * viene mientras dura; en ese caso `permissions` ya llega sin SEND_MESSAGES.
   * Messaging no compara fechas: la expiración y el levantamiento los resuelve
   * servers en cada consulta (sin caché).
   */
  timedOutUntil?: string;
  /**
   * Nombres del servidor y del canal (solo si allowed). Se guardan al reenviar un
   * mensaje mostrando su origen; un servers sin actualizar no los manda.
   */
  serverName?: string;
  channelName?: string;
  /**
   * Solo en hilos: el canal del que salió, si servers lo devuelve como UUID válido.
   * Se reenvía en message.created (notifications le aplica sus preferencias).
   */
  parentChannelId?: string;
}

const parseParentChannelId = (body: object): { parentChannelId?: string } =>
  'parentChannelId' in body &&
  typeof body.parentChannelId === 'string' &&
  UUID_RE.test(body.parentChannelId)
    ? { parentChannelId: body.parentChannelId }
    : {};

const parseTimedOutUntil = (body: object): { timedOutUntil?: string } =>
  'timedOutUntil' in body &&
  typeof body.timedOutUntil === 'string' &&
  !Number.isNaN(Date.parse(body.timedOutUntil))
    ? { timedOutUntil: body.timedOutUntil }
    : {};

const NAME_MAX_LENGTH = 100;

/** serverName / channelName: solo strings no vacíos, recortados. */
const nameField = (body: object, key: 'serverName' | 'channelName'): string | undefined => {
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().slice(0, NAME_MAX_LENGTH)
    : undefined;
};

const parseNames = (body: object): { serverName?: string; channelName?: string } => {
  const serverName = nameField(body, 'serverName');
  const channelName = nameField(body, 'channelName');
  return { ...(serverName ? { serverName } : {}), ...(channelName ? { channelName } : {}) };
};

/**
 * GET /internal/channels/{channelId}/membership?userId={userId} en
 * discordia-servers (docs/contracts/mensajeria.contract.md). 200 {allowed:true}
 * → allowed; 403 → no allowed; cualquier otra respuesta/timeout/error de red →
 * throw (fail-closed: la conexión o lectura se rechaza).
 */
const checkMembership = async (userId: string, channelId: string): Promise<MembershipCheckResult> => {
  if (!config.serversServiceUrl) {
    throw new MembershipCheckError('SERVERS_SERVICE_URL is not configured');
  }

  const url =
    `${config.serversServiceUrl}/internal/channels/${encodeURIComponent(channelId)}` +
    `/membership?userId=${encodeURIComponent(userId)}`;

  const response = await fetch(url, {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
    headers: process.env.INTERNAL_SERVICE_TOKEN
      ? { 'x-internal-token': process.env.INTERNAL_SERVICE_TOKEN } : {},
  });

  if (response.status === 403) {
    return { allowed: false, permissions: [], blockedWords: [] };
  }
  if (response.status !== 200) {
    throw new MembershipCheckError(`unexpected check-membership response: ${response.status}`);
  }

  const body: unknown = await response.json();
  if (
    typeof body !== 'object' || body === null || !('allowed' in body) ||
    typeof body.allowed !== 'boolean'
  ) {
    throw new MembershipCheckError('invalid check-membership response');
  }
  const allowed = body.allowed === true;
  // Un servidor antiguo o un array malformado nunca habilita escrituras.
  // No replicar aquí el catálogo ni la resolución de permisos de Servers.
  const permissions =
    'permissions' in body && Array.isArray(body.permissions) &&
    body.permissions.every((permission): permission is string =>
      typeof permission === 'string' && permission.length > 0)
      ? [...new Set(body.permissions)]
      : [];
  // Un array malformado o ausente se trata como lista vacía: no filtra nada.
  const blockedWords =
    'blockedWords' in body && Array.isArray(body.blockedWords)
      ? body.blockedWords.filter((word): word is string =>
        typeof word === 'string' && word.length > 0)
      : [];
  return 'serverId' in body && typeof body.serverId === 'string' && UUID_RE.test(body.serverId)
    ? {
      allowed, permissions, blockedWords, serverId: body.serverId,
      ...parseTimedOutUntil(body), ...(allowed ? parseNames(body) : {}),
      ...parseParentChannelId(body),
    }
    : { allowed, permissions, blockedWords, ...parseTimedOutUntil(body), ...parseParentChannelId(body) };
};

/**
 * Puerta de membresía con el serverId del canal (cuando servers lo devuelve).
 * La usan los handlers de mensajes de src/http/server.ts para incluir serverId
 * en message.created/updated/deleted sin una llamada extra a servers.
 *
 * En dev / sin discordia-servers se deja pasar con SKIP_MEMBERSHIP_CHECK=true
 * (sin serverId); con el check activo, falla cerrado (throw
 * MembershipCheckError) ante errores de red o configuración ausente.
 */
export const checkChannelMembership = async (
  userId: string,
  channelId: string,
): Promise<MembershipCheckResult> => {
  if (config.skipMembershipCheck) {
    return {
      allowed: true,
      permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES', 'PIN_MESSAGES', 'MANAGE_MESSAGES'],
      blockedWords: [],
    };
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

/**
 * Fin del aislamiento si es la causa de que falte SEND_MESSAGES; si no, undefined.
 * Lo usan los caminos que suman contenido a un canal (enviar, editar, reaccionar)
 * para responder 403 member_timed_out en vez del error genérico.
 */
export const timedOutUntilBlockingSend = (
  membership: MembershipCheckResult,
): string | undefined =>
  membership.allowed && !membership.permissions.includes('SEND_MESSAGES')
    ? membership.timedOutUntil
    : undefined;

/**
 * Puede eliminar mensajes de cualquier miembro en ese canal. Servers ya resuelve rol,
 * overrides y owner; ADMINISTRATOR lo incluye (por si servers no conoce MANAGE_MESSAGES).
 */
export const canManageMessages = (membership: MembershipCheckResult): boolean =>
  membership.allowed &&
  (membership.permissions.includes('MANAGE_MESSAGES') ||
    membership.permissions.includes('ADMINISTRATOR'));

/**
 * Misma puerta, solo el boolean: la usan el WebSocket (src/ws/server.ts), el
 * historial y las reacciones (src/http/server.ts), que no publican serverId.
 */
export const requireMembership = async (userId: string, channelId: string): Promise<boolean> =>
  (await checkChannelMembership(userId, channelId)).allowed;
