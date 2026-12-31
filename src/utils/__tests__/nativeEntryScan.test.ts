import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTempProject, writeFiles } from './tempProject';
import { scanEntryImports } from '../nativeEntryScan';

describe('scanEntryImports', () => {
  let root: string;

  const write = (files: Record<string, string>) => writeFiles(root, files);
  const scan = (options: Partial<Parameters<typeof scanEntryImports>[0]> = {}) =>
    scanEntryImports({
      root,
      entryFiles: [],
      exposes: [],
      aliases: [],
      remotes: ['remote'],
      shared: { 'react/': {}, 'lib/': {} },
      ...options,
    });

  beforeEach(() => {
    root = createTempProject();
  });

  it('follows the HTML entry and preloads only remotes on its static graph', async () => {
    write({
      'index.html': '<script type="module" src="/src/main.tsx?v=1"></script>',
      'src/main.tsx': `
        import './style.css';
        import logo from './logo.svg';
        import react from 'react';
        import other from 'not-installed';
        import type { T } from 'remote/types';
        import { a } from './dir';
        import('./lazy');
        export default <a>{logo}</a>;`,
      'src/style.css': 'a { color: red }',
      'src/logo.svg': '<svg/>',
      'src/dir/index.ts': `import { b } from 'remote/static'; export const a = b;`,
      'src/lazy.js': `import 'remote/lazy'; import 'react/jsx-runtime'; export default <b/>;`,
    });

    expect(await scan()).toEqual({
      hasJsxSource: true,
      imports: [
        { source: 'react', isPreloaded: true },
        { source: 'react/jsx-runtime', isPreloaded: false },
        { source: 'remote/lazy', isPreloaded: false },
        { source: 'remote/static', isPreloaded: true },
      ],
    });
  });

  it('follows aliases and components but not modules outside the root', async () => {
    write({
      'app/main.ts': `import '@/App.vue'; import '~x/one'; import '../outside';`,
      'app/src/App.vue': `<template/><script setup lang="ts">import W from 'remote/W'</script>`,
      'app/src/x/one.ts': `import 'lib/one';`,
      'outside.ts': `import 'lib/outside';`,
    });
    const app = path.join(root, 'app');

    const { imports } = await scan({
      root: app,
      entryFiles: [path.join(app, 'main.ts')],
      aliases: [
        { find: '@', replacement: path.join(app, 'src') },
        { find: /^~x\//, replacement: './src/x/' },
      ],
    });

    expect(imports).toEqual([
      { source: 'lib/one', isPreloaded: true },
      { source: 'remote/W', isPreloaded: true },
    ]);
  });

  it('scans a component with generic type parameters', async () => {
    write({
      'index.html': '<script type="module" src="/main.ts"></script>',
      'main.ts': `import './List.vue';`,
      'List.vue': `<script setup lang="ts" generic="T extends Record<string, unknown>">
        import Item from 'remote/Item';
        defineProps<{ items: T[] }>();
        </script>`,
    });

    expect((await scan()).imports).toEqual([{ source: 'remote/Item', isPreloaded: true }]);
  });

  it('follows an aliased HTML entry', async () => {
    write({
      'index.html': '<script type="module" src="@/main.ts"></script>',
      'src/main.ts': `import 'react';`,
    });

    const { imports } = await scan({
      aliases: [{ find: '@', replacement: path.join(root, 'src') }],
    });

    expect(imports).toEqual([{ source: 'react', isPreloaded: true }]);
  });

  it('scans exposes without preloading their remotes and ignores missing files', async () => {
    write({ 'src/Expose.ts': `import 'remote/a'; import './missing';` });

    expect(await scan({ exposes: ['./src/Expose', './src/not-generated-yet.tsx'] })).toEqual({
      hasJsxSource: false,
      imports: [{ source: 'remote/a', isPreloaded: false }],
    });
  });

  it('scans a root reached through a symlink', async () => {
    write({ 'real/index.html': '<script type="module" src="/main.ts"></script>' });
    write({ 'real/main.ts': `import 'react';` });
    symlinkSync(path.join(root, 'real'), path.join(root, 'linked'));

    expect((await scan({ root: path.join(root, 'linked') })).imports).toEqual([
      { source: 'react', isPreloaded: true },
    ]);
  });
});
