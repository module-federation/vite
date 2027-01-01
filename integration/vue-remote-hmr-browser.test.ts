import vue from '@vitejs/plugin-vue';
import { version as viteVersion } from 'vite';
import { expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';

const nodeModules = 'examples/vite-vite/vite-remote/node_modules';
const shared = { vue: { singleton: true } };
const dev = { remoteHmr: true };

const counter = (label: string) => `
  <script setup>
  import { ref } from 'vue';
  const count = ref(0);
  </script>
  <template><button @click="count++">${label} {{ count }}</button></template>`;

// @vitejs/plugin-vue 6.1 cannot load components on a Vite 5 dev server.
// In bundled dev, Vue components lose their state on an edit, also without this plugin.
it.skipIf(viteVersion.startsWith('5.') || bundledDev)(
  'hot updates a Vue component of a remote that has the same path as one of the host',
  async () => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      nodeModules,
      files: { 'main.js': '', 'src/App.vue': counter('before') },
      federation: { name: 'remote', exposes: { './App': './src/App.vue' }, shared, dev },
      viteConfig: { plugins: [vue()] },
    });
    const host = await devApp({
      nodeModules,
      files: {
        'index.html': '<div id="app"></div><script type="module" src="/main.js"></script>',
        'main.js': `
          import { createApp } from 'vue';
          import App from './src/App.vue';
          createApp(App).mount('#app');`,
        'src/App.vue': `
          <script setup>
          import RemoteApp from 'remote/App';
          </script>
          <template><h1>Host</h1><RemoteApp /></template>`,
      },
      federation: { name: 'host', shared, dev },
      remotes: { remote },
      viteConfig: { plugins: [vue()] },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('button')?.textContent === 'before 0');
    await page.click('button');
    await waitFor(() => document.querySelector('button')?.textContent === 'before 1');

    // The count survives only without a page reload.
    await remote.writeFiles({ 'src/App.vue': counter('after') });
    await waitFor(() => document.querySelector('button')?.textContent === 'after 1');
    expect(await page.textContent('h1')).toBe('Host');
    expect(pageErrors).toEqual([]);
  },
  60_000
);
