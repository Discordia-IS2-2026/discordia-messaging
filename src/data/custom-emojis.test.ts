import { describe, expect, it } from 'vitest';
import {
  extractCustomEmojiIds,
  formatCustomEmoji,
  normalizeCustomEmojis,
  parseCustomEmoji,
} from './custom-emojis.js';

const ID = '0b0f7c4e-8e57-4b3c-9d8e-2a3c1d9f0a11';
const OTHER = '5d6f9a10-1b2c-4d3e-8f90-abcdefabcdef';

describe('custom emoji tokens', () => {
  it('reconoce <:nombre:id> y <a:nombre:id>; un emoji Unicode no es personalizado', () => {
    expect(parseCustomEmoji(`<:party_blob:${ID}>`)).toEqual({ id: ID, name: 'party_blob', animated: false });
    expect(parseCustomEmoji(`<a:dance:${ID.toUpperCase()}>`)).toEqual({ id: ID, name: 'dance', animated: true });
    expect(parseCustomEmoji('👍')).toBeNull();
    expect(parseCustomEmoji(`<:x:${ID}>`)).toBeNull();
    expect(parseCustomEmoji(`<:con espacio:${ID}>`)).toBeNull();
    expect(formatCustomEmoji({ id: ID, name: 'dance', animated: true })).toBe(`<a:dance:${ID}>`);
    // El token más largo entra en el límite de las reacciones.
    expect(formatCustomEmoji({ id: ID, name: 'a'.repeat(32), animated: true }).length).toBe(73);
  });

  it('extrae los ids distintos del texto', () => {
    expect(extractCustomEmojiIds(`hola <:a_b:${ID}> y <a:cd:${OTHER}> otra <:a_b:${ID}>`)).toEqual([ID, OTHER]);
    expect(extractCustomEmojiIds('sin emojis :party_blob:')).toEqual([]);
  });

  it('CA3: los que no se pueden usar quedan como :nombre:, los demás con su forma real', () => {
    const content = `gg <:viejo_nombre:${ID}> <a:borrado:${OTHER}>`;
    expect(normalizeCustomEmojis(content, [{ id: ID, serverId: OTHER, name: 'party_blob', animated: true }])).toBe(
      `gg <a:party_blob:${ID}> :borrado:`,
    );
  });

  it('preserva solo las apariciones históricas exactas; duplicar o alterar es un nuevo uso', () => {
    const token = `<:party_blob:${ID}>`;
    expect(extractCustomEmojiIds(`editado ${token}`, token)).toEqual([]);
    expect(normalizeCustomEmojis(`editado ${token}`, [], token)).toBe(`editado ${token}`);
    expect(extractCustomEmojiIds(`${token} ${token}`, token)).toEqual([ID]);
    expect(normalizeCustomEmojis(`${token} ${token}`, [], token)).toBe(`${token} :party_blob:`);
    expect(extractCustomEmojiIds(`<a:party_blob:${ID}>`, token)).toEqual([ID]);
    expect(extractCustomEmojiIds(`<:otro_nombre:${ID}>`, token)).toEqual([ID]);
  });
});
