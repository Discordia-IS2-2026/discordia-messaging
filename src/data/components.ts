/**
 * Botones en los mensajes (docs/contracts/mensajeria.contract.md, "Componentes"):
 * solo los pone una cuenta de servicio (un bot), p. ej. el reproductor del bot de
 * música (⏯️ ⏭️). Al tocar uno, messaging publica `message.interaction` y el bot
 * decide qué hacer; el mensaje en sí no cambia.
 */
export interface MessageComponent {
  type: 'button';
  /** Lo que recibe el bot en `message.interaction` (p. ej. `music:skip`). */
  id: string;
  /** Texto accesible del botón (y visible si no hay emoji). */
  label: string;
  /** Emoji Unicode que se muestra en el botón. */
  emoji?: string;
}

/** Como Discord: hasta 5 botones por fila; acá hay una sola fila. */
export const MAX_COMPONENTS = 5;

const ID_RE = /^[A-Za-z0-9:_-]{1,64}$/;
const MAX_LABEL_LENGTH = 80;
const MAX_EMOJI_LENGTH = 32;

export class InvalidComponentsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidComponentsError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Valida los botones que manda el cliente (un bot). Una lista vacía es válida:
 * en `PUT .../components` saca los botones del mensaje.
 */
export const parseComponentsInput = (value: unknown): MessageComponent[] => {
  if (!Array.isArray(value)) throw new InvalidComponentsError('components must be an array');
  if (value.length > MAX_COMPONENTS) {
    throw new InvalidComponentsError(`a message can have at most ${MAX_COMPONENTS} components`);
  }
  const ids = new Set<string>();
  return value.map((item, index) => {
    if (!isRecord(item)) throw new InvalidComponentsError(`components[${index}] must be an object`);
    const { type, id, label, emoji } = item;
    if (type !== 'button') throw new InvalidComponentsError(`components[${index}].type must be "button"`);
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      throw new InvalidComponentsError(`components[${index}].id must be 1-64 letters, digits, ":", "_" or "-"`);
    }
    if (ids.has(id)) throw new InvalidComponentsError(`components[${index}].id is repeated`);
    ids.add(id);
    if (typeof label !== 'string' || label.trim().length === 0 || label.length > MAX_LABEL_LENGTH) {
      throw new InvalidComponentsError(`components[${index}].label must be 1-${MAX_LABEL_LENGTH} characters`);
    }
    if (
      emoji !== undefined &&
      (typeof emoji !== 'string' || emoji.trim().length === 0 || emoji.length > MAX_EMOJI_LENGTH)
    ) {
      throw new InvalidComponentsError(`components[${index}].emoji must be 1-${MAX_EMOJI_LENGTH} characters`);
    }
    return { type: 'button', id, label: label.trim(), ...(emoji ? { emoji: emoji.trim() } : {}) };
  });
};

/** Valor de la columna `components`: null si no hay (una lista vacía también). */
export const componentsColumn = (components: readonly MessageComponent[]): string | null =>
  components.length > 0 ? JSON.stringify(components) : null;

/** Lee la columna `components`. Filas viejas (null) o JSON corrupto → []. */
export const componentsFromColumn = (value: unknown): MessageComponent[] => {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as MessageComponent[]) : [];
  } catch {
    return [];
  }
};

/** `{ components }` si la columna tiene alguno; si no, nada (el campo no va). */
export const componentsField = (value: unknown): { components?: MessageComponent[] } => {
  const components = componentsFromColumn(value);
  return components.length > 0 ? { components } : {};
};
