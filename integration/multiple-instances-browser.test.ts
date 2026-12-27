import { expect, it } from 'vitest';
import { federation } from '../src';
import { createFederationTest } from './helpers/federation';

const singleton = { singleton: true };
const packages = {
  'share-base': {
    'package.json': '{"name":"share-base","version":"1.0.0","type":"module","main":"index.js"}',
    'index.js': 'export const base = { id: Math.random() }; export const read = () => base.id;',
  },
  'share-top': {
    'package.json':
      '{"name":"share-top","version":"1.0.0","type":"module","main":"index.js","peerDependencies":{"share-base":"*"}}',
    'index.js': 'import { base } from "share-base"; export const topId = () => base.id;',
  },
};
const shared = { 'share-base': singleton, 'share-top': singleton };
const files = Object.fromEntries(
  Object.entries(packages).flatMap(([name, contents]) =>
    Object.entries(contents).map(([file, code]) => [`node_modules/${name}/${file}`, code])
  )
);

// The app and the second instance's shares go through the first instance's share wrappers.
it('starts a host with two federation instances that load remotes', async () => {
  const { app, open } = await createFederationTest();
  const [first, second] = await Promise.all(
    ['firstRemote', 'secondRemote'].map((name) =>
      app({
        files: {
          ...files,
          'index.html': '<!doctype html>',
          'widget.js': `
            import { read } from 'share-base';
            import { topId } from 'share-top';
            export const ids = () => [read(), topId()];
          `,
        },
        federation: { name, exposes: { './Widget': './widget.js' }, shared },
      })
    )
  );
  const host = await app({
    files: {
      ...files,
      'index.html': '<script type="module" src="/app.js"></script>',
      'first.js': `import { ids as load } from 'firstRemote/Widget'; export const ids = () => load();`,
      'second.js': `import { ids as load } from 'secondRemote/Widget'; export const ids = () => load();`,
      'app.js': `
        import { read } from 'share-base';
        import { topId } from 'share-top';
        import { ids as first } from './first.js';
        import { ids as second } from './second.js';
        window.ids = [read(), topId(), ...first(), ...second()];
      `,
    },
    remotes: { firstRemote: first },
    federation: { name: 'firstHost', shared },
    viteConfig: {
      plugins: [
        federation({
          name: 'secondHost',
          filename: 'secondRemoteEntry.js',
          dts: false,
          remotes: {
            secondRemote: {
              name: 'secondRemote',
              type: 'module',
              entry: `${second.origin}/remoteEntry.js`,
            },
          },
          shared,
        }),
      ],
    },
  });

  const { page, pageErrors, waitFor } = await open(host);
  await waitFor(() => 'ids' in window);
  const ids = await page.evaluate(() => (window as unknown as { ids: number[] }).ids);

  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(1);
  expect(pageErrors).toEqual([]);
}, 60_000);
