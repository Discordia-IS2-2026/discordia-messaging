/** UUID (con guiones, cualquier versión). Reusado por src/http/server.ts y src/ws/server.ts. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** timeuuid v1 (versión 1, variante IETF): el formato de los message_id. */
export const TIMEUUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
