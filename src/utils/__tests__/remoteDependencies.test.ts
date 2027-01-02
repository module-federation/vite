import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempProject, writeFiles } from './tempProject';
import { collectRemoteDependencies } from '../remoteDependencies';

const isRemoteImport = (source: string) => source.startsWith('remote/');

describe('collectRemoteDependencies', () => {
  let root: string;

  const writeModule = (name: string, code: string) => writeFiles(root, { [name]: code });
  const resolve = vi.fn(async (source: string) =>
    source.startsWith('./') ? { id: path.join(root, source) } : undefined
  );
  const context = { resolve, getModuleInfo: () => null };

  beforeEach(() => {
    root = createTempProject();
    resolve.mockClear();
  });

  it('collects sorted remotes once from a graph with cycles and shared modules', async () => {
    writeModule('entry.js', `import './b.js'; import './a.js'; import 'remote/z';`);
    writeModule('a.js', `import './shared.js'; import './entry.js';`);
    writeModule('b.js', `import './shared.js'; import 'remote/b';`);
    writeModule('shared.js', `import './a.js'; import 'remote/a'; import 'remote/b';`);

    const dependencies = await collectRemoteDependencies(
      context,
      path.join(root, 'entry.js'),
      isRemoteImport
    );

    expect(dependencies).toEqual(['remote/a', 'remote/b', 'remote/z']);
  });

  it('skips lazy resolution without losing edges for a later full scan', async () => {
    writeModule('entry.js', `import 'remote/a'; import('./lazy.js');`);
    writeModule('lazy.js', `import 'remote/b';`);
    const entry = path.join(root, 'entry.js');
    const cache = new Map();
    const options = { cache, followDynamicImports: false };
    expect(await collectRemoteDependencies(context, entry, isRemoteImport, options)).toEqual([
      'remote/a',
    ]);
    expect(resolve).not.toHaveBeenCalled();
    expect(await collectRemoteDependencies(context, entry, isRemoteImport, { cache })).toEqual([
      'remote/a',
      'remote/b',
    ]);
  });

  it('resolves the imports of a module concurrently', async () => {
    writeModule('entry.js', `import './a.js'; import './b.js';`);
    writeModule('a.js', `import 'remote/a';`);
    writeModule('b.js', `import 'remote/b';`);
    let releaseFirst = () => {};
    const bothRequested = new Promise<void>((release) => {
      releaseFirst = release;
    });
    resolve.mockImplementationOnce(async (source) => {
      await bothRequested;
      return { id: path.join(root, source) };
    });
    resolve.mockImplementationOnce(async (source) => {
      releaseFirst();
      return { id: path.join(root, source) };
    });

    const dependencies = await collectRemoteDependencies(
      context,
      path.join(root, 'entry.js'),
      isRemoteImport
    );

    expect(dependencies).toEqual(['remote/a', 'remote/b']);
  });

  it('never resolves an import TypeScript drops, even in a module without remote imports', async () => {
    writeModule('entry.ts', `import { Data } from 'types-only'; export const id = (x: Data) => x;`);

    await collectRemoteDependencies(context, path.join(root, 'entry.ts'), isRemoteImport);

    expect(resolve).not.toHaveBeenCalled();
  });

  it('reads modules whose path has a query, without the imports TypeScript drops', async () => {
    writeModule('entry.ts', `import { a } from './a.ts?split=component'; export const b = a;`);
    writeModule(
      'a.ts',
      `import { Props } from 'remote/types'; import { b } from 'remote/b'; export const a: Props = b;`
    );

    const entry = path.join(root, 'entry.ts?split=component');

    expect(await collectRemoteDependencies(context, entry, isRemoteImport)).toEqual(['remote/b']);
  });

  it.each(['raw', 'url', 'worker', 'sharedworker', 'worker&inline'])(
    'ignores the remotes of a module imported with ?%s, which does not run it',
    async (query) => {
      writeModule('entry.js', `import 'remote/a'; import value from './b.js?${query}';`);
      writeModule('b.js', `import 'remote/b';`);

      const entry = path.join(root, 'entry.js');

      expect(await collectRemoteDependencies(context, entry, isRemoteImport)).toEqual(['remote/a']);
    }
  );
});
