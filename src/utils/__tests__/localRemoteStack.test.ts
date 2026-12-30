import { describe, expect, it } from 'vitest';
import { resolveLocalRemoteStack } from '../localRemoteStack';

type Remotes = Parameters<typeof resolveLocalRemoteStack>[1];

const BASE = '/app/__mf_remote__/catalog/';
const URL_BASE = `http://localhost:5173${BASE}`;
// Column 7 of the first line is line 4, column 3 of App.ts. The second line has no mappings.
const MAP = { version: 3, sources: ['App.ts'], names: [], mappings: 'AAGA,MAAE' };

const modules = {
  '/src/App.ts': { file: '/repo/catalog/src/App.ts', transformResult: { map: MAP } },
  '/src/(a) b/App.vue?vue&lang.ts': {
    file: '/repo/catalog/src/(a) b/App.vue',
    transformResult: { map: { ...MAP, sources: ['App.vue'] } },
  },
  '/src/plain.js': { file: '/repo/catalog/src/plain.js', transformResult: { map: null } },
  '/src/unmapped.js': {
    file: '/repo/catalog/src/unmapped.js',
    transformResult: { map: { mappings: '' } },
  },
  '/src/changed.ts': { file: '/repo/catalog/src/changed.ts', transformResult: null },
  '/@id/__x00__virtual:entry': { file: '\0virtual:entry', transformResult: { map: MAP } },
};
const remotes = [
  { base: BASE, moduleGraph: { urlToModuleMap: new Map(Object.entries(modules)) } },
] as unknown as Remotes;
const resolve = (stack: string, otherServers: string[] = []) =>
  resolveLocalRemoteStack(stack, remotes, otherServers);

describe('resolveLocalRemoteStack', () => {
  it('resolves the frames of Chrome, Firefox and Safari', () => {
    expect(
      resolve(
        `Error: boom\n    at Module.boom [as default] (${URL_BASE}src/App.ts:1:8)\n    at ${URL_BASE}src/App.ts:1:1`
      )
    ).toBe(
      'Error: boom\n    at Module.boom [as default] (/repo/catalog/src/App.ts?remote:4:3)\n    at /repo/catalog/src/App.ts?remote:4:1'
    );
    expect(resolve(`boom@${URL_BASE}src/App.ts:1:8\n@${URL_BASE}src/App.ts:1:1`)).toBe(
      'boom@/repo/catalog/src/App.ts?remote:4:3\n@/repo/catalog/src/App.ts?remote:4:1'
    );
  });

  it.each(['?t=1700000000000', '?import', '?import=&t=1700000000000', '?t=1700000000000&import'])(
    'finds modules requested with %s',
    (query) => {
      expect(resolve(`at ${URL_BASE}src/App.ts${query}:1:8`)).toBe(
        'at /repo/catalog/src/App.ts?remote:4:3'
      );
    }
  );

  it('finds modules with a query and encoded characters', () => {
    expect(resolve(`at a (${URL_BASE}src/(a)%20b/App.vue?t=1700000000000&vue&lang.ts:1:8)`)).toBe(
      'at a (/repo/catalog/src/(a) b/App.vue?remote:4:3)'
    );
  });

  it('keeps the position in a file without a source map', () => {
    expect(resolve(`at ${URL_BASE}src/plain.js:12:34`)).toBe(
      'at /repo/catalog/src/plain.js?remote:12:34'
    );
  });

  it('leaves the frames of another server that has a local remote of the same name', () => {
    const frame = `at http://localhost:5174${BASE}src/App.ts:1:8`;
    expect(resolve(`${frame}\nat ${URL_BASE}src/App.ts:1:8`, ['http://localhost:5174/'])).toBe(
      `${frame}\nat /repo/catalog/src/App.ts?remote:4:3`
    );
  });

  it.each([
    ['a module of the host', 'http://localhost:5173/app/src/main.ts:1:8'],
    ['an unknown module', `${URL_BASE}src/missing.ts:1:8`],
    ['a virtual module', `${URL_BASE}@id/__x00__virtual:entry:1:8`],
    ['a line without mappings', `${URL_BASE}src/App.ts:2:1`],
    ['a module without mappings', `${URL_BASE}src/unmapped.js:1:8`],
    ['a module that changed since', `${URL_BASE}src/changed.ts:1:8`],
    ['a malformed URL', `${URL_BASE}%E0%A4%A.ts:1:8`],
  ])('leaves %s as it is', (_, url) => {
    expect(resolve(`at ${url}`)).toBe(`at ${url}`);
  });
});
