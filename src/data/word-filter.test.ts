import { describe, expect, it } from 'vitest';

import { findBlockedWords, foldWord } from './word-filter.js';

describe('foldWord', () => {
  it('pasa a minúsculas y saca las tildes', () => {
    expect(foldWord('CAMIÓN')).toBe('camion');
    expect(foldWord('Ñandú')).toBe('nandu');
  });
});

describe('findBlockedWords', () => {
  const LIST = ['troll', 'camión', 'spoiler'];

  it('sin lista no filtra nada', () => {
    expect(findBlockedWords('troll', [])).toEqual([]);
  });

  it('detecta la palabra completa sin importar mayúsculas, tildes ni puntuación', () => {
    expect(findBlockedWords('sos un TROLL!', LIST)).toEqual(['troll']);
    expect(findBlockedWords('el camion, llegó', LIST)).toEqual(['camión']);
    expect(findBlockedWords('¿Camión?', LIST)).toEqual(['camión']);
    expect(findBlockedWords('spoiler:troll', LIST)).toEqual(['troll', 'spoiler']);
  });

  it('no bloquea una palabra que solo contiene a la prohibida (palabra completa)', () => {
    expect(findBlockedWords('trolling trolls', LIST)).toEqual([]);
    expect(findBlockedWords('spoilers', LIST)).toEqual([]);
    expect(findBlockedWords('clase', ['las'])).toEqual([]);
  });

  it('devuelve cada palabra una vez, tal como está en la lista y en su orden', () => {
    expect(findBlockedWords('spoiler troll troll Spoiler', LIST)).toEqual(['troll', 'spoiler']);
    expect(findBlockedWords('camion', ['camión', 'camion'])).toEqual(['camión']);
  });

  it('no confunde los UUID de las menciones con palabras', () => {
    const mention = '<@deadbeef-dead-4ead-8ead-deaddeaddead>';
    const roleMention = '<@&deadbeef-dead-4ead-8ead-deaddeaddead>';
    expect(findBlockedWords(`hola ${mention} ${roleMention}`, ['dead'])).toEqual([]);
    expect(findBlockedWords(`${mention} dead`, ['dead'])).toEqual(['dead']);
  });

  it('ignora entradas vacías de la lista', () => {
    expect(findBlockedWords('hola', ['', '  '])).toEqual([]);
  });
});
