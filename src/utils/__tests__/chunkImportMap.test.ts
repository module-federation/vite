import { describe, expect, it } from 'vitest';
import { findFileReferences, findFilesWithMappedImports } from '../chunkImportMap';

const stableNames = new Map([
  ['assets/App-KEY.js', 'assets/App-HASH.js'],
  ['assets/App-KEY.css', 'assets/App-HASH.css'],
]);
const outputFiles = ['assets/vendor-HASH.js', 'remoteEntry.js'];

const references = (code: string, fileName = 'assets/main-HASH.js') =>
  findFileReferences(code, fileName, stableNames, (file) => outputFiles.includes(file)).map(
    ({ start, end, toLiteral, ...reference }) => ({
      ...reference,
      source: code.slice(start, end),
      copy: toLiteral('assets/App-COPY.js'),
    })
  );

describe('findFileReferences', () => {
  it.each([
    ['import{a}from"./App-KEY.js";', true],
    ['import"./App-KEY.js";', true],
    ['export{a}from"./App-KEY.js";', true],
    ['import("./App-KEY.js")', false],
    ['import(`./App-KEY.js`)', false],
  ])('finds the import in %s', (code, isStatic) => {
    expect(references(code)).toEqual([
      {
        file: 'assets/App-HASH.js',
        isStable: true,
        isStatic,
        source: expect.stringContaining('./App-KEY.js'),
        copy: './App-COPY.js',
      },
    ]);
  });

  it('resolves paths from the chunk and from the output directory', () => {
    const found = references('import("./assets/App-KEY.js",["assets/App-KEY.js"])', 'entry.js');
    expect(found.map(({ file, copy }) => [file, copy])).toEqual([
      ['assets/App-HASH.js', './assets/App-COPY.js'],
      ['assets/App-HASH.js', 'assets/App-COPY.js'],
    ]);
    expect(references('import("../assets/App-KEY.js")', 'nested/entry.js')).toMatchObject([
      { file: 'assets/App-HASH.js', copy: '../assets/App-COPY.js' },
    ]);
  });

  it('finds bare names of CSS files', () => {
    const [reference] = findFileReferences(
      '["App-KEY.css"].some(f=>u.endsWith("/"+f))',
      'remoteEntry.js',
      stableNames,
      () => false
    );
    expect(reference).toMatchObject({ file: 'assets/App-HASH.css', isStable: true });
    expect(reference.toLiteral('assets/App-HASH.css')).toBe('App-HASH.css');
  });

  it('finds imports of files without a stable name, and ignores other strings', () => {
    expect(
      references('import"./vendor-HASH.js";import"../remoteEntry.js";f("./unknown.js","a/b.css")')
    ).toMatchObject([
      { file: 'assets/vendor-HASH.js', isStable: false },
      { file: 'remoteEntry.js', isStable: false },
    ]);
    expect(
      references('f({"remoteEntry.js":`remoteEntry.js`},\'from "../remoteEntry.js"\')')
    ).toEqual([]);
    expect(references('f(["assets/App-HASH.js"])')).toMatchObject([{ isStable: false }]);
  });

  it('finds names with spaces, quotes and other characters', () => {
    const names = new Map([["assets/it's 페이지-KEY.js", "assets/it's 페이지-HASH.js"]]);
    const code =
      'f("페이지", \'"\');import(`./it\'s 페이지-KEY.js`);export * from "./it\'s 페이지-KEY.js"';
    const found = findFileReferences(code, 'assets/a.js', names, () => false);
    expect(found.map(({ start, end, isStatic }) => [code.slice(start, end), isStatic])).toEqual([
      ["`./it's 페이지-KEY.js`", false],
      [`"./it's 페이지-KEY.js"`, true],
    ]);
  });
});

it('only checks sync preloads outside the entry for mapped imports', () => {
  const context = {
    environment: { name: 'client', config: { build: { chunkImportMap: true } } },
  } as Parameters<typeof findFilesWithMappedImports>[0];
  const chunk = (fileName: string) => ({
    type: 'chunk' as const,
    fileName,
    modules: {},
    dynamicImports: [],
    code: 'import "./assets/App-KEY.js";',
  });
  const files = findFilesWithMappedImports(
    context,
    {
      'importmap.json': {
        type: 'asset',
        fileName: 'importmap.json',
        source: JSON.stringify({ imports: { '/assets/App-KEY.js': '/assets/App-HASH.js' } }),
      },
      'entry.js': chunk('entry.js'),
      'widget.js': chunk('widget.js'),
      'lazy.js': chunk('lazy.js'),
    },
    ['entry.js'],
    {
      widget: {
        js: { sync: ['entry.js', 'widget.js'], async: ['lazy.js'] },
        css: { sync: [], async: [] },
      },
    }
  );
  expect([...files]).toEqual(['widget.js']);
});
