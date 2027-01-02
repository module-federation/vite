import { mergeConfig, type UserConfig } from 'vite';
import { expect } from 'vitest';
import { nodeModules } from '../helpers/react';
import { test, type SsrAppOptions } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };

const catalog: SsrAppOptions = {
  nodeModules,
  files: {
    'price.js': `export const price = '10 EUR';`,
    'Product.jsx': `
      import { useState } from 'react';
      import { price } from './price.js';

      export default function Product() {
        const [name] = useState(import.meta.env.SSR ? 'Lamp' : 'Lamp for browsers');
        return <b>{name}, {price}</b>;
      }`,
  },
  federation: {
    name: 'catalog',
    exposes: { './Product': './Product.jsx' },
    shared,
    dev: { remoteHmr: true },
  },
};

const shop: SsrAppOptions = {
  nodeModules,
  files: {
    'entry-server.js': `
      import { createElement } from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';

      export async function render() {
        const { default: Product } = await import('catalog/Product');
        return renderToStaticMarkup(createElement(Product));
      }`,
  },
  federation: { name: 'shop', shared, dev: { remoteHmr: true } },
};

test.for([
  ['dev-bundled-server', 'dev'],
  ['dev-bundled', 'dev'],
  ['dev', 'dev-bundled-server'],
  ['dev', 'dev-bundled'],
  ['dev', 'build'],
  ['dev-bundled-server', 'build'],
] as const)(
  'renders a remote React component with a host in %s and a remote in %s mode, also after a restart',
  async ([hostMode, remoteMode], { ssrApp }) => {
    const remote = await ssrApp({ ...catalog, mode: remoteMode });
    const host = await ssrApp({ ...shop, mode: hostMode, remotes: { catalog: remote } });

    expect(await host.render()).toBe('<b>Lamp, 10 EUR</b>');
    await host.restart();
    expect(await host.render()).toBe('<b>Lamp, 10 EUR</b>');
  }
);
