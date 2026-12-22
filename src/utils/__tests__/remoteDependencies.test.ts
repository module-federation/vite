import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectRemoteDependencies } from '../remoteDependencies';

const isRemoteImport = (source: string) => source.startsWith('remote/');

describe('collectRemoteDependencies', () => {
  let root: string;

  const writeModule = (name: string, code: string) => writeFileSync(path.join(root, name), code);
  const resolve = vi.fn(async (source: string) =>
    source.startsWith('./') ? { id: path.join(root, source) } : undefined
  );
  const context = { resolve, getModuleInfo: () => null };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mf-remote-dependencies-'));
    resolve.mockClear();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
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
});
