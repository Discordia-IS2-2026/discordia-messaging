import { describe, expect, it } from 'vitest';

import {
  MAX_MENTIONS,
  extractMentionedRoleIds,
  extractMentionedUserIds,
  extractMentionsEveryone,
} from './mentions.js';

const AUTHOR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const USER_A = '11111111-2222-3333-4444-555555555555';
const USER_B = '66666666-7777-8888-9999-000000000000';
const ROLE = '99999999-8888-4777-8666-555555555555';

describe('extractMentionedUserIds', () => {
  it('extrae un único `<@userId>`', () => {
    expect(extractMentionedUserIds(`hola <@${USER_A}>`, AUTHOR)).toEqual([USER_A]);
  });

  it('extrae varios en orden de aparición', () => {
    expect(extractMentionedUserIds(`<@${USER_B}> y <@${USER_A}>`, AUTHOR)).toEqual([
      USER_B,
      USER_A,
    ]);
  });

  it('deduplica el mismo usuario repetido', () => {
    expect(extractMentionedUserIds(`<@${USER_A}> <@${USER_A}> <@${USER_A}>`, AUTHOR)).toEqual([
      USER_A,
    ]);
  });

  it('excluye la auto-mención (sin importar mayúsculas)', () => {
    expect(extractMentionedUserIds(`<@${AUTHOR}>`, AUTHOR)).toEqual([]);
    expect(extractMentionedUserIds(`<@${AUTHOR.toUpperCase()}>`, AUTHOR)).toEqual([]);
  });

  it('normaliza los ids a minúsculas', () => {
    expect(extractMentionedUserIds(`<@${USER_A.toUpperCase()}>`, AUTHOR)).toEqual([USER_A]);
  });

  it('ignora los tokens reservados sin romper el parseo', () => {
    const content = `<@&${ROLE}> @everyone <@${USER_A}>`;
    expect(extractMentionedUserIds(content, AUTHOR)).toEqual([USER_A]);
  });

  it('ignora tokens malformados', () => {
    const content = `<@> <@no-es-uuid> <@${USER_A.slice(0, -1)}> <@ ${USER_A} >`;
    expect(extractMentionedUserIds(content, AUTHOR)).toEqual([]);
  });

  it('devuelve [] si no hay menciones', () => {
    expect(extractMentionedUserIds('hola mundo', AUTHOR)).toEqual([]);
    expect(extractMentionedUserIds('', AUTHOR)).toEqual([]);
  });

  it(`corta en MAX_MENTIONS (${MAX_MENTIONS})`, () => {
    const ids = Array.from(
      { length: MAX_MENTIONS + 5 },
      (_unused, index) => `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
    );
    const content = ids.map((id) => `<@${id}>`).join(' ');
    expect(extractMentionedUserIds(content, AUTHOR)).toHaveLength(MAX_MENTIONS);
  });
});

describe('extractMentionedRoleIds', () => {
  it('extrae un único `<@&roleId>`', () => {
    expect(extractMentionedRoleIds(`hola <@&${ROLE}>`)).toEqual([ROLE]);
  });

  it('extrae varios en orden de aparición y deduplica', () => {
    const other = '12345678-1234-4234-8234-123456789012';
    expect(extractMentionedRoleIds(`<@&${ROLE}> <@&${other}> <@&${ROLE}>`)).toEqual([ROLE, other]);
  });

  it('normaliza a minúsculas', () => {
    expect(extractMentionedRoleIds(`<@&${ROLE.toUpperCase()}>`)).toEqual([ROLE]);
  });

  it('ignora usuarios, @everyone y tokens malformados', () => {
    const content = `<@${USER_A}> @everyone <@&> <@&no-es-uuid> <@&${ROLE}>`;
    expect(extractMentionedRoleIds(content)).toEqual([ROLE]);
  });

  it('devuelve [] si no hay roles mencionados', () => {
    expect(extractMentionedRoleIds('hola mundo')).toEqual([]);
    expect(extractMentionedRoleIds('')).toEqual([]);
  });

  it(`corta en MAX_MENTIONS (${MAX_MENTIONS})`, () => {
    const ids = Array.from(
      { length: MAX_MENTIONS + 5 },
      (_unused, index) => `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
    );
    const content = ids.map((id) => `<@&${id}>`).join(' ');
    expect(extractMentionedRoleIds(content)).toHaveLength(MAX_MENTIONS);
  });
});

describe('extractMentionsEveryone', () => {
  it('detecta @everyone como palabra completa', () => {
    expect(extractMentionsEveryone('hola @everyone')).toBe(true);
    expect(extractMentionsEveryone('@everyone')).toBe(true);
    expect(extractMentionsEveryone('(@everyone)')).toBe(true);
    expect(extractMentionsEveryone('@Everyone!')).toBe(true);
    expect(extractMentionsEveryone('hola @everyone, mirá')).toBe(true);
  });

  it('no matchea texto pegado ni variantes incompletas', () => {
    expect(extractMentionsEveryone('hola @everyonefoo')).toBe(false);
    expect(extractMentionsEveryone('foo@everyone')).toBe(false);
    expect(extractMentionsEveryone('hola @every')).toBe(false);
    expect(extractMentionsEveryone('hola mundo')).toBe(false);
    expect(extractMentionsEveryone('')).toBe(false);
  });
});
