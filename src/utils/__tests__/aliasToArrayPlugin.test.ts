import type { AliasOptions, UserConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import { appendAlias } from '../aliasToArrayPlugin';

const added = { find: 'added', replacement: '/added' };
const existing = { find: 'existing', replacement: '/existing' };

describe('appendAlias', () => {
  it.each([
    ['no alias', undefined, [added]],
    ['null', null as unknown as AliasOptions, [added]],
    ['an object', { existing: '/existing' }, [existing, added]],
    ['an array', [existing], [existing, added]],
  ])('adds an alias to %s', (_name, alias, expected) => {
    const config: UserConfig = { resolve: { alias } };
    appendAlias(config, added);
    expect(config.resolve?.alias).toEqual(expected);
  });
});
