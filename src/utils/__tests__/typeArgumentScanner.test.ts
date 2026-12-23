import { describe, expect, it } from 'vitest';
import { createCodePositionMap } from '../codePositionMap';
import { findLikelyTypeArgumentEnd } from '../typeArgumentScanner';

function findTypeArgumentRange(source: string): string | undefined {
  const start = source.indexOf('<');
  const end = findLikelyTypeArgumentEnd(source, start, createCodePositionMap(source));
  return end === undefined ? undefined : source.slice(start, end + 1);
}

describe('findLikelyTypeArgumentEnd', () => {
  it.each([
    ['const registry = new WeakMap<object, any>();', '<object, any>'],
    ['const value = factory<Result, Options>();', '<Result, Options>'],
    [
      'const registry: Map<string, WeakMap<object, any>> = new Map();',
      '<string, WeakMap<object, any>>',
    ],
    ['const identity = <T = string, U = number>(value: T) => value;', '<T = string, U = number>'],
  ])('finds a balanced type argument range in %s', (source, expected) => {
    expect(findTypeArgumentRange(source)).toBe(expected);
  });

  it('allows TypeScript assertion keywords after the range', () => {
    expect(findTypeArgumentRange('const value = factory<Result, Options> as unknown;')).toBe(
      '<Result, Options>'
    );
  });

  it.each([
    ["type Shape = Pick<Options, 'onClick'>\nconst later = 1", "<Options, 'onClick'>"],
    ['let registry: Map<string, number>\nregistry = new Map()', '<string, number>'],
    ['const registry = new WeakMap<object, any> // comment\nconst later = 1', '<object, any>'],
  ])('ends the range at a line break in semicolon-less %s', (source, expected) => {
    expect(findTypeArgumentRange(source)).toBe(expected);
  });

  it('finds nested type arguments in a TypeScript angle-bracket assertion', () => {
    expect(findTypeArgumentRange('const registry = <Map<object, any>>new Map();')).toBe(
      '<Map<object, any>>'
    );
  });

  it.each([
    ['const Store = class Store<K, V> {}', '<K, V>'],
    ['const Store = class Store<K, V> extends Base {}', '<K, V>'],
    ['const Store = class Store<K, V> implements Shape {}', '<K, V>'],
  ])('finds class type parameters in %s', (source, expected) => {
    expect(findTypeArgumentRange(source)).toBe(expected);
  });

  it.each([
    ['const pick = flag ? <T, U>(value: T) => value : null;', '<T, U>'],
    ['const registry = flag && <Map<object, any>>value;', '<Map<object, any>>'],
    ['const registry = value || <Map<object, any>>fallback;', '<Map<object, any>>'],
  ])('finds a generic after an operator in %s', (source, expected) => {
    expect(findTypeArgumentRange(source)).toBe(expected);
  });

  it.each([
    'const value = left < right;',
    'const first = left < right, second = value > fallback;',
    'const first = left < right, second = value > { size: 1 }.size;',
    'const first = flag ? left < right : other, second = value > (fallback);',
    'const first = mask | left < right, second = value > (fallback);',
    'const first = flag ? left < right : value > other, second = 2;',
    'const value = factory<Result, Options;',
  ])('fails closed for ambiguous syntax in %s', (source) => {
    expect(findTypeArgumentRange(source)).toBeUndefined();
  });
});
