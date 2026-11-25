import { describe, expect, it } from 'vitest';

import { componentsColumn, componentsField, componentsFromColumn, parseComponentsInput } from './components.js';

describe('components', () => {
  it('normaliza los botones válidos', () => {
    expect(parseComponentsInput([{ type: 'button', id: 'music:skip', label: ' Saltar ', emoji: '⏭️' }])).toEqual([
      { type: 'button', id: 'music:skip', label: 'Saltar', emoji: '⏭️' },
    ]);
    expect(parseComponentsInput([])).toEqual([]);
  });

  it('la columna guarda null sin botones y tolera JSON roto', () => {
    expect(componentsColumn([])).toBeNull();
    const column = componentsColumn([{ type: 'button', id: 'a', label: 'A' }]);
    expect(componentsFromColumn(column)).toEqual([{ type: 'button', id: 'a', label: 'A' }]);
    expect(componentsFromColumn('{roto')).toEqual([]);
    expect(componentsFromColumn(null)).toEqual([]);
    expect(componentsField(null)).toEqual({});
  });
});
