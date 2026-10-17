import { UUID_RE } from '../validation.js';

/**
 * Tope de menciones por mensaje. Alineado con el tope del endpoint interno de
 * `discordia-servers` (MAX_MENTION_IDS = 100): más allá de eso la validación
 * devolvería 400 y, con fail-soft, se perderían todas.
 */
export const MAX_MENTIONS = 100;

/**
 * Extrae los userIds mencionados en `content`, en orden de aparición, sin
 * repetidos y sin el autor (auto-mención). Ver docs/contracts/mensajeria.contract.md
 * ("Menciones").
 *
 * El token es `<@userId>`; cualquier otro `<@...>` (p. ej. el reservado
 * `<@&roleId>`) y `@everyone` se ignoran sin romper el parseo. No valida contra
 * el servidor: eso lo hace `resolveMentionedMembers()` en `src/infra/mentions.ts`.
 */
export const extractMentionedUserIds = (content: string, authorId: string): string[] => {
  const author = authorId.toLowerCase();
  const seen = new Set<string>();
  const ids: string[] = [];

  for (const match of content.matchAll(/<@([^>]+)>/g)) {
    const raw = match[1];
    // UUID_RE descarta los tokens reservados (`<@&roleId>`) y cualquier malformado.
    if (raw === undefined || !UUID_RE.test(raw)) {
      continue;
    }
    const userId = raw.toLowerCase();
    if (userId === author || seen.has(userId)) {
      continue;
    }
    seen.add(userId);
    ids.push(userId);
    if (ids.length >= MAX_MENTIONS) {
      break;
    }
  }

  return ids;
};
