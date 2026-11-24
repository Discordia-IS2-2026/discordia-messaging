import { describe, expect, it } from 'vitest';

import { embedsColumn, embedsField, embedsFromColumn, extractPreviewUrls, type MessageEmbed } from './embeds.js';

describe('extractPreviewUrls', () => {
  it('finds http and https urls in order', () => {
    expect(extractPreviewUrls('mirá https://github.com y http://example.com/a?b=1')).toEqual([
      'https://github.com/',
      'http://example.com/a?b=1',
    ]);
  });

  it('skips urls wrapped in <> (suppressed preview)', () => {
    expect(extractPreviewUrls('sin tarjeta <https://github.com> pero sí https://example.com')).toEqual([
      'https://example.com/',
    ]);
  });

  it('drops trailing punctuation and unbalanced parentheses', () => {
    expect(extractPreviewUrls('(ver https://example.com/a), ¿no? https://x.org/b.')).toEqual([
      'https://example.com/a',
      'https://x.org/b',
    ]);
    expect(extractPreviewUrls('https://en.wikipedia.org/wiki/Foo_(bar)')).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
  });

  it('deduplicates (ignoring the fragment) and caps at 3', () => {
    expect(
      extractPreviewUrls('https://a.com https://a.com#x https://b.com https://c.com https://d.com'),
    ).toEqual(['https://a.com/', 'https://b.com/', 'https://c.com/']);
  });

  it('ignores other schemes and text without urls', () => {
    expect(extractPreviewUrls('ftp://a.com javascript:alert(1) hola <@123>')).toEqual([]);
    expect(extractPreviewUrls('')).toEqual([]);
  });
});

describe('embeds column', () => {
  const embed: MessageEmbed = { type: 'link', url: 'https://a.com/', title: 'A' };

  it('round-trips and stores an empty list as null', () => {
    expect(embedsFromColumn(embedsColumn([embed]))).toEqual([embed]);
    expect(embedsColumn([])).toBeNull();
  });

  it('reads old rows and corrupt JSON as no embeds', () => {
    expect(embedsFromColumn(null)).toEqual([]);
    expect(embedsFromColumn('')).toEqual([]);
    expect(embedsFromColumn('{nope')).toEqual([]);
    expect(embedsFromColumn('{"a":1}')).toEqual([]);
  });

  it('embedsField omits the field when there are none', () => {
    expect(embedsField(null)).toEqual({});
    expect(embedsField(JSON.stringify([embed]))).toEqual({ embeds: [embed] });
  });
});
