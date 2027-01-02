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
  const scanComponent = async (file: string, component: string) => {
    write({
      'index.html': '<script data-text="a > b" type=module src=/main.ts></script>',
      'main.ts': `import './${file}';`,
      [file]: component,
    });
    return (await scan()).imports;
  };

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

  it.each([
    [
      'generic type parameters',
      'App.vue',
      `<script setup lang="ts" generic="T extends Record<string, unknown>">import Item from 'remote/Item';</script>`,
    ],
    [
      'a generic arrow function',
      'App.vue',
      `<script setup lang="ts">import Item from 'remote/Item'; const id = <T>(x: T) => x;</script>`,
    ],
    [
      'a type assertion',
      'App.vue',
      `<script setup lang="ts">import Item from 'remote/Item'; const name = <string>Item.name;</script>`,
    ],
    [
      'the same import in two script blocks',
      'App.vue',
      `<script>import Item from 'remote/Item';</script><script setup>import Item from 'remote/Item';</script>`,
    ],
    [
      'structured data for search engines',
      'App.svelte',
      `<script>import Item from 'remote/Item';</script>
        <svelte:head><script type="application/ld+json">{ "@type": "Product" }</script></svelte:head>`,
    ],
  ])('finds the remote of a component with %s', async (_, file, component) => {
    expect(await scanComponent(file, component)).toEqual([
      { source: 'remote/Item', isPreloaded: true },
    ]);
  });

  it('does not preload a remote that a component imports lazily', async () => {
    const component = `<script setup>const load = () => import('remote/Item');</script>`;

    expect(await scanComponent('App.vue', component)).toEqual([
      { source: 'remote/Item', isPreloaded: false },
    ]);
  });

  it('ignores types, markup and styles of a component', async () => {
    const component = `
      <script setup lang="ts">import type { Item } from 'remote/types';</script>
      <template><code>import 'remote/markup'</code></template>
      <style>/* import 'remote/style' */</style>`;

    expect(await scanComponent('App.vue', component)).toEqual([]);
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
