import type { Plugin } from 'vite';
import { expect, it } from 'vitest';
import { federation } from '../src';
import { bundledDev, createFederationTest } from './helpers/federation';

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
  const ids = await page.evaluate<number[]>('window.ids');

  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(1);
  expect(pageErrors).toEqual([]);
}, 60_000);

// Like a file-based router, which imports the routes of the app through its own ids.
const router: Plugin = {
  name: 'router',
  resolveId(id) {
    return id.startsWith('#') ? this.resolve(id.replace('#', '/')) : undefined;
  },
};

// Every instance has to register its own remotes before the app imports them.
it.each([
  { command: 'build', inject: 'entry', imports: 'separate files', base: '/' },
  { command: 'build', inject: 'html', imports: 'one file', base: '/' },
  { command: 'serve', inject: 'html', imports: 'separate files', base: '/' },
  { command: 'serve', inject: 'html', imports: 'separate files', base: '/app/' },
  { command: 'serve', inject: 'entry', imports: 'separate files', base: '/' },
  { command: 'serve', inject: 'html', imports: 'one file', base: '/' },
  // Bundled dev generates the bootstrap before it has found these remotes.
  ...(bundledDev
    ? []
    : [{ command: 'build', inject: 'entry', imports: 'files of a plugin', base: '/' } as const]),
] as const)(
  'starts three instances ($command, $inject injection, remotes imported in $imports, base $base)',
  async ({ command, inject, imports, base }) => {
    const { app, devApp, open } = await createFederationTest();
    const createApp = command === 'build' ? app : devApp;
    const names = ['one', 'two', 'three'];
    const remotes = await Promise.all(
      names.map((name) =>
        createApp({
          files: { 'index.html': '<!doctype html>', 'name.js': `export const name = '${name}';` },
          federation: { name, exposes: { './name': './name.js' } },
        })
      )
    );
    const [first, ...others] = names.map((name, index) => ({
      name: `${name}Host`,
      filename: `${name}Entry.js`,
      dts: false,
      hostInitInjectLocation: inject,
      remotes: {
        [name]: { name, type: 'module', entry: `${remotes[index].origin}/remoteEntry.js` },
      },
    }));
    const separate = imports !== 'one file';
    const directory = imports === 'files of a plugin' ? '#' : './';
    const host = await createApp({
      files: {
        'index.html': '<script type="module" src="/app.js"></script>',
        ...Object.fromEntries(
          names.map((name) => [
            `${name}.js`,
            `import { name } from '${name}/name'; export const read = () => name;`,
          ])
        ),
        'app.js': `
          ${names
            .map((name) =>
              separate
                ? `import { read as ${name} } from '${directory}${name}.js';`
                : `import { name as ${name}Name } from '${name}/name'; const ${name} = () => ${name}Name;`
            )
            .join('\n')}
          window.names = [${names.map((name) => `${name}()`).join(', ')}];
        `,
      },
      federation: first,
      viteConfig: { base, plugins: [router, ...others.map((options) => federation(options))] },
    });

    const { page, pageErrors, waitFor } = await open({ origin: host.origin + base });
    await waitFor(() => 'names' in window);

    expect(await page.evaluate('window.names')).toEqual(names);
    expect(pageErrors).toEqual([]);
  },
  60_000
);
