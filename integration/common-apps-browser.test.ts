import vue from '@vitejs/plugin-vue';
import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { getFreePort } from './helpers/browser';
import { createFederationTest } from './helpers/federation';
import { nodeModules, react } from './helpers/react';
import { pkg } from './helpers/workspace';

describe.each([
  ['a build', 'app'],
  ['dev', 'devApp'],
] as const)('in %s', { timeout: 60_000 }, (_, mode) => {
  it('a React app opens a lazy page with a component and a context of a remote', async () => {
    const { [mode]: start, open } = await createFederationTest();
    const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };
    const shop = await start({
      nodeModules,
      files: {
        'main.js': '',
        'src/Cart.tsx': `
          import { createContext, useContext, useState } from 'react';
          export const Currency = createContext('EUR');
          export default function Cart({ label }: { label: string }) {
            const [count, setCount] = useState(0);
            const price = count * 5 + ' ' + useContext(Currency);
            return <button onClick={() => setCount(count + 1)}>{label}: {price}</button>;
          }`,
      },
      federation: { name: 'shop', exposes: { './Cart': './src/Cart.tsx' }, shared },
      viteConfig: { plugins: [await react()] },
    });
    const host = await start({
      nodeModules,
      files: {
        'index.html': '<div id="root"></div><script type="module" src="/src/main.tsx"></script>',
        'src/main.tsx': `
          import { lazy, StrictMode, Suspense, useState } from 'react';
          import { createRoot } from 'react-dom/client';
          const Checkout = lazy(() => import('./Checkout'));
          function App() {
            const [isOpen, setOpen] = useState(false);
            if (!isOpen) return <a onClick={() => setOpen(true)}>Checkout</a>;
            return <Suspense fallback="Loading"><Checkout /></Suspense>;
          }
          createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);`,
        'src/Checkout.tsx': `
          import Cart, { Currency } from 'shop/Cart';
          export default () => <Currency.Provider value="USD"><Cart label="Total" /></Currency.Provider>;`,
      },
      federation: { name: 'host', shared },
      remotes: { shop },
      viteConfig: { plugins: [await react()] },
    });

    const { page, pageErrors } = await open(host);
    await page.click('a');
    await page.click('button');

    expect(await page.innerText('body')).toBe('Total: 5 USD');
    expect(pageErrors).toEqual([]);
  });

  // @vitejs/plugin-vue 6.1 cannot load components on a Vite 5 dev server.
  it.skipIf(viteVersion.startsWith('5.') && mode === 'devApp')(
    'a Vue app opens an async page with a styled component of a remote',
    async () => {
      const { [mode]: start, open } = await createFederationTest();
      const project = {
        nodeModules: 'examples/vite-vite/vite-remote/node_modules',
        viteConfig: { plugins: [vue()] },
      };
      const shared = { vue: { singleton: true } };
      const shop = await start({
        ...project,
        files: {
          'main.js': '',
          'src/Cart.vue': `
            <script setup lang="ts">
            import { inject, ref } from 'vue';
            defineProps<{ label: string }>();
            const count = ref(0);
            const currency = inject('currency');
            </script>
            <template><button @click="count++">{{ label }}: {{ count * 5 }} {{ currency }}</button></template>
            <style scoped>button { color: rgb(1, 2, 3); }</style>`,
        },
        federation: { name: 'shop', exposes: { './Cart': './src/Cart.vue' }, shared },
      });
      const host = await start({
        ...project,
        files: {
          'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>',
          'src/main.ts': `
            import { createApp, defineAsyncComponent } from 'vue';
            const Checkout = defineAsyncComponent(() => import('./Checkout.vue'));
            createApp(Checkout).provide('currency', 'USD').mount('#app');`,
          'src/Checkout.vue': `
            <script setup lang="ts">import Cart from 'shop/Cart';</script>
            <template><Cart label="Total" /></template>`,
        },
        federation: { name: 'host', shared },
        remotes: { shop },
      });

      const { page, pageErrors } = await open(host);
      await page.click('button');

      expect(await page.innerText('body')).toBe('Total: 5 USD');
      const color = await page.evaluate("getComputedStyle(document.querySelector('button')).color");
      expect(color).toBe('rgb(1, 2, 3)');
      expect(pageErrors).toEqual([]);
    }
  );

  it('a host shares a singleton with two remotes, one of which uses the other', async () => {
    const { [mode]: start, open } = await createFederationTest();
    const shared = { store: { singleton: true } };
    const store = pkg(
      'store',
      { version: '1.0.0', type: 'module', exports: './index.js' },
      { 'index.js': 'export const users = [];' }
    );
    const icons = await start({
      files: {
        ...store,
        'main.js': '',
        'cart.js': `import { users } from 'store'; users.push('icons'); export const icon = '*';`,
      },
      federation: { name: 'icons', exposes: { './cart': './cart.js' }, shared },
    });
    const shop = await start({
      files: {
        ...store,
        'main.js': '',
        'cart.js': `import { icon } from 'icons/cart'; import { users } from 'store';
          users.push('shop'); export const cart = icon + 'cart';`,
      },
      federation: { name: 'shop', exposes: { './cart': './cart.js' }, shared },
      remotes: { icons },
    });
    const host = await start({
      files: {
        ...store,
        'main.js': `import { icon } from 'icons/cart'; import { cart } from 'shop/cart';
          import { users } from 'store';
          document.body.textContent = [icon, cart, ...users].join(' ');`,
      },
      federation: { name: 'host', shared },
      remotes: { icons, shop },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('* *cart icons shop');
    expect(pageErrors).toEqual([]);
  });
});

it('two dev servers load modules of each other', async () => {
  const { devApp, open } = await createFederationTest();
  const port = await getFreePort();
  const shop = await devApp({
    files: {
      'main.js': '',
      'cart.js': `import { user } from 'host/user'; export const cart = 'cart of ' + user;`,
    },
    federation: { name: 'shop', exposes: { './cart': './cart.js' } },
    remotes: { host: { origin: `http://127.0.0.1:${port}` } },
  });
  const host = await devApp({
    files: {
      'main.js': `import { cart } from 'shop/cart'; document.body.textContent = cart;`,
      'user.js': `export const user = 'Ada';`,
    },
    federation: { name: 'host', exposes: { './user': './user.js' } },
    remotes: { shop },
    viteConfig: { server: { port } },
  });

  const { page, pageErrors, waitFor } = await open(host);
  await waitFor(() => document.body.innerText);

  expect(await page.innerText('body')).toBe('cart of Ada');
  expect(pageErrors).toEqual([]);
}, 30_000);
