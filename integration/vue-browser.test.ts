import { createRequire } from 'node:module';
import path from 'node:path';
import type { Plugin } from 'vite';
import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

const nodeModules = 'examples/vite-vite/vite-remote/node_modules';
const { compileScript, parse } = createRequire(path.resolve(nodeModules))('vue/compiler-sfc');

const vue: Plugin = {
  name: 'vue',
  transform(code, id) {
    if (!id.endsWith('.vue')) return;
    return compileScript(parse(code).descriptor, { id, inlineTemplate: true }).content;
  },
};

it('renders a Vue component that imports a component and a value from a remote in dev', async () => {
  const { app, devApp, open } = await createFederationTest();
  const shared = ['vue'];

  const remote = await app({
    nodeModules,
    files: {
      'main.js': '',
      'product.js': `
        import { h } from 'vue';
        export const currency = 'EUR';
        export const Price = { props: ['amount'], render() { return h('b', this.amount); } };`,
    },
    federation: { name: 'remote', exposes: { './product': './product.js' }, shared },
  });
  const host = await devApp({
    nodeModules,
    files: {
      'main.js': `
        import { createApp } from 'vue';
        import App from './App.vue';
        createApp(App).mount(document.body);`,
      'App.vue': `
        <script setup>
          import { Price, currency } from 'remote/product';
          const amount = '10 ' + currency.toLowerCase();
        </script>
        <template><Price :amount /></template>`,
    },
    remotes: { remote },
    viteConfig: { plugins: [vue] },
    federation: { name: 'host', shared },
  });

  const { page, pageErrors, waitFor } = await open(host);
  await waitFor(() => document.querySelector('b'));
  expect(await page.textContent('b')).toBe('10 eur');
  expect(pageErrors).toEqual([]);
});
