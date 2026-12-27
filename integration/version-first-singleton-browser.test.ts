import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURES } from './helpers/build';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

async function readNegotiatedSharedVersions(
  sharedImports: { host?: string; remote?: string } = {}
) {
  const { app, open } = await createFederationTest();
  // The remote provides 1.5.0 and the host provides 1.0.0.
  const remote = await app({
    fixture: 'version-first-singleton-remote',
    federation: {
      name: 'remoteApp',
      exposes: { './Module': './exposed-module.js' },
      shareStrategy: 'version-first',
      shared: { 'shared-lib': { singleton: true, import: sharedImports.remote } },
    },
  });
  const host = await app({
    fixture: 'version-first-singleton-host',
    remotes: { remote1: remote },
    federation: {
      name: 'hostApp',
      shareStrategy: 'version-first',
      shared: { 'shared-lib': { singleton: true, import: sharedImports.host } },
      hostInitInjectLocation: 'html',
    },
  });

  const { page, pageErrors, consoleErrors, waitFor } = await open(host);
  await waitFor(() => document.querySelector('#app')?.textContent?.startsWith('host:'));

  const [hostSaw, remoteSaw, evaluated] = await Promise.all([
    page.evaluate(() => (window as any).__host_saw_version__),
    page.evaluate(() => (window as any).__remote_saw_version__),
    page.evaluate(() => (window as any).__shared_lib_evaluated__),
  ]);
  return { hostSaw, remoteSaw, evaluated, pageErrors, consoleErrors };
}

/** The fake React of react-skew-host in another version, with a renderer that exports its version. */
async function createReact19(version: string) {
  const [react, client] = await Promise.all(
    ['react/index.js', 'react-dom/client.js'].map((file) =>
      readFile(path.join(FIXTURES, 'react-skew-host/node_modules', file), 'utf8')
    )
  );

  return {
    ...pkg('react', { version }, { 'index.js': react.replaceAll('19.2.8', version) }),
    ...pkg(
      'react-dom',
      { version, exports: { './client': './client.js' } },
      { 'client.js': `${client.replaceAll('19.2.8', version)}exports.version = '${version}';` }
    ),
  };
}

async function renderRemoteInReactHost(
  remoteFiles: Record<string, string>,
  hostFiles: Record<string, string> = {}
) {
  const { app, open } = await createFederationTest();
  const singleton = { singleton: true, strictVersion: true };
  const shared = { react: singleton, 'react-dom/client': singleton };

  const remote = await app({
    fixture: 'react-skew-remote',
    files: remoteFiles,
    federation: {
      name: 'reactSkewRemote',
      exposes: { './Module': './exposed-module.js' },
      shared,
    },
  });
  const host = await app({
    fixture: 'react-skew-host',
    files: hostFiles,
    remotes: { remote },
    federation: { name: 'reactSkewHost', shared },
  });

  const { pageErrors, consoleErrors, waitFor } = await open(host);
  await waitFor(() => document.querySelector('#app')?.textContent === 'rendered');
  return { pageErrors, consoleErrors };
}

describe('version-first singleton static import browser bootstrap', () => {
  it.each([
    [
      'Vite',
      {
        remove: ['node_modules/shared-lib'],
        alias: { 'shared-lib': './commented-shared.js' },
      },
    ],
    [
      'npm',
      {
        files: pkg('shared-lib', {
          name: '@scope/original-lib',
          version: '1.0.0',
          type: 'module',
        }),
      },
    ],
  ])(
    'loads a lazy remote when a shared package is aliased through %s',
    async (_aliasKind, project) => {
      const { app, open } = await createFederationTest();
      const remote = await app({
        fixture: 'version-first-singleton-remote',
        federation: {
          name: 'remoteApp',
          exposes: { './Module': './exposed-module.js' },
          shareStrategy: 'version-first',
        },
      });
      const host = await app({
        ...project,
        fixture: 'version-first-singleton-host',
        remotes: { remote1: remote },
        federation: {
          name: 'hostApp',
          shareStrategy: 'version-first',
          shared: { 'shared-lib': { singleton: true } },
          hostInitInjectLocation: 'html',
        },
      });

      const { page, pageErrors } = await open(host);
      await expect
        .poll(async () => pageErrors.join() || (await page.textContent('#app')), {
          timeout: 15_000,
        })
        .toBe('host:1.0.0 remote:1.5.0');
    },
    60_000
  );

  it('registers nested-prefix providers and selects the higher host version', async () => {
    const { app, open } = await createFederationTest();
    const auditLib = (version: string) =>
      pkg(
        'audit-lib',
        { version, type: 'module' },
        { 'features/button.js': `export const version = '${version}';` }
      );
    const shared = { 'audit-lib/features/': { singleton: true, requiredVersion: '*' } };

    const remote = await app({
      files: {
        ...auditLib('1.0.0'),
        'main.js': 'export { version as remoteVersion } from "audit-lib/features/button.js";',
      },
      federation: {
        name: 'a_prefix_remote',
        shareStrategy: 'version-first',
        shared,
        exposes: { './Module': './main.js' },
      },
    });
    const host = await app({
      files: {
        ...auditLib('2.0.0'),
        'main.js': `import { version } from 'audit-lib/features/button.js';
          import { remoteVersion } from 'a_prefix_remote/Module';
          window.__prefixVersions = { host: version, remote: remoteVersion };`,
      },
      remotes: { a_prefix_remote: remote },
      federation: { name: 'z_prefix_host', shareStrategy: 'version-first', shared },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => (window as any).__prefixVersions !== undefined);
    expect(await page.evaluate(() => (window as any).__prefixVersions)).toEqual({
      host: '2.0.0',
      remote: '2.0.0',
    });
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('binds a host singleton dependency before a remote evaluates its dependent (#1597)', async () => {
    const { app, open } = await createFederationTest();
    const uiPackages = (version: string) => ({
      ...pkg(
        'shared-core',
        { version: '1.0.0', type: 'module' },
        { 'index.js': 'export function createThing(name) { return { name }; }' }
      ),
      ...pkg(
        'shared-ui',
        { version, type: 'module', peerDependencies: { 'shared-core': '*' } },
        {
          // The top-level call throws when shared-core is still unbound.
          'index.js': `import { createThing } from 'shared-core';
            export const thing = createThing('ui');
            export const version = '${version}';`,
        }
      ),
    });

    // The remote shares the lower shared-ui and does not share shared-core.
    const remote = await app({
      files: {
        ...uiPackages('1.0.0'),
        'main.js': 'export { version as remoteVersion } from "shared-ui";',
      },
      federation: {
        name: 'ui_remote',
        shared: { 'shared-ui': { singleton: true } },
        exposes: { './Module': './main.js' },
      },
    });
    const host = await app({
      files: {
        ...uiPackages('2.0.0'),
        'main.js': `import { version } from 'shared-ui';
          import { remoteVersion } from 'ui_remote/Module';
          window.__uiVersions = { host: version, remote: remoteVersion };`,
      },
      remotes: { ui_remote: remote },
      federation: {
        name: 'ui_host',
        shared: { 'shared-ui': { singleton: true }, 'shared-core': { singleton: true } },
      },
    });

    const { page, pageErrors, consoleErrors, waitFor } = await open(host);
    await waitFor(() => (window as any).__uiVersions !== undefined);
    expect(await page.evaluate(() => (window as any).__uiVersions)).toEqual({
      host: '2.0.0',
      remote: '2.0.0',
    });
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, 60_000);

  it('resolves a higher remote version before host static import capture', async () => {
    // The remote's 1.5.0 provider is registered by entry injection before the
    // host's static import captures the singleton; this must remain an upgrade.
    // Only the selected copy may evaluate: the host's 1.0.0 has top-level side
    // effects that must not run alongside the remote's (#1527).
    expect(await readNegotiatedSharedVersions()).toEqual({
      hostSaw: '1.5.0',
      remoteSaw: '1.5.0',
      evaluated: ['1.5.0'],
      pageErrors: [],
      consoleErrors: [],
    });
  }, 60_000);

  it('preserves singleton negotiation when comments separate export tokens', async () => {
    const result = await readNegotiatedSharedVersions({
      host: path.resolve(FIXTURES, 'version-first-singleton-host/commented-shared.js'),
      remote: path.resolve(FIXTURES, 'version-first-singleton-remote/commented-shared.js'),
    });

    expect(result).toEqual({
      hostSaw: '1.5.0',
      remoteSaw: '1.5.0',
      pageErrors: [],
      consoleErrors: [],
    });
  }, 60_000);

  it('keeps eager React fallbacks coherent across patch versions', async () => {
    const { app, open } = await createFederationTest();
    const reactOptions = {
      shareStrategy: 'version-first',
      shared: {
        react: { singleton: true, requiredVersion: '^19.2.4' },
        'react-dom/client': { singleton: true, requiredVersion: '^19.2.4' },
      },
      hostInitInjectLocation: 'entry',
    } as const;

    const remote = await app({
      fixture: 'react-skew-remote',
      federation: {
        name: 'reactSkewRemote',
        exposes: { './Module': './exposed-module.js' },
        ...reactOptions,
      },
    });
    const host = await app({
      fixture: 'react-skew-host',
      remotes: { remote },
      federation: { name: 'reactSkewHost', ...reactOptions },
    });

    const { pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('#app')?.textContent === 'rendered');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('keeps the host React when a remote has a newer React', async () => {
    const { pageErrors, consoleErrors } = await renderRemoteInReactHost(
      pkg('react', { version: '19.2.9' }),
      await createReact19('19.2.8')
    );

    expect(pageErrors).toEqual([]);
    expect(consoleErrors.join()).toContain('Version 19.2.8 from reactSkewHost');
  }, 60_000);

  it('upgrades the host React when a remote has a newer React and renderer', async () => {
    const { pageErrors, consoleErrors } = await renderRemoteInReactHost(
      await createReact19('19.2.9'),
      await createReact19('19.2.8')
    );

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, 60_000);

  it('keeps the host React when the version of its renderer is unknown', async () => {
    const { pageErrors } = await renderRemoteInReactHost({
      ...pkg('react', { version: '19.2.9' }),
      ...pkg('react-dom', { version: '19.2.9' }),
    });

    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('keeps the host React provider when a nested same-version leaf sorts after it', async () => {
    // host 19.2.8 -> nested host remote_a 19.2.4 -> leaf remote_c 19.2.8.
    // The Runtime breaks the 19.2.8 tie by container name and "remote_c" sorts
    // after "host", so the leaf must not displace the host's already-seeded React.
    const { app, open } = await createFederationTest();
    const reactOptions = {
      shareStrategy: 'version-first',
      shared: {
        react: { singleton: true, requiredVersion: '^19.2.4' },
        'react-dom/client': { singleton: true, requiredVersion: '^19.2.4' },
      },
      hostInitInjectLocation: 'entry',
    } as const;

    const leaf = await app({
      fixture: 'react-skew-host',
      files: {
        'entry.js': '',
        'exposed-module.js': `import { useState } from 'react';
          import 'react-dom/client';
          export function RemoteComponent() {
            return useState('remote')[0];
          }`,
      },
      federation: {
        name: 'remote_c',
        exposes: { './Module': './exposed-module.js' },
        ...reactOptions,
      },
    });
    const nested = await app({
      fixture: 'react-skew-remote',
      files: {
        'exposed-module.js': `import { useState } from 'react';
          import 'react-dom/client';
          export async function loadRemoteComponent() {
            // Keep the namespace: Rollup would otherwise destructure the dynamic
            // import before the remote-pending wrapper resolves.
            const leaf = await import('remote_c/Module');
            return function RemoteComponent() {
              return useState('nested')[0] + ':' + leaf.RemoteComponent();
            };
          }`,
      },
      remotes: { remote_c: leaf },
      federation: {
        name: 'remote_a',
        exposes: { './Module': './exposed-module.js' },
        ...reactOptions,
      },
    });
    const host = await app({
      fixture: 'react-skew-host',
      files: {
        'entry.js': `import { createRoot } from 'react-dom/client';
          import('remote_a/Module')
            .then(({ loadRemoteComponent }) => loadRemoteComponent())
            .then((RemoteComponent) => {
              createRoot(document.querySelector('#app')).render(RemoteComponent);
            });`,
      },
      remotes: { remote_a: nested },
      federation: { name: 'host', ...reactOptions },
    });

    const { pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('#app')?.textContent === 'rendered');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('keeps nested and sibling React consumers on the captured singleton identity', async () => {
    // Production-shaped skew: host 19.2.8 -> remote_a 19.2.4 -> remote_c 19.2.8,
    // with sibling remote_b at 19.2.6. All providers satisfy ^19.2.4.
    const { app, open } = await createFederationTest();
    const shared = {
      react: { singleton: true, requiredVersion: '^19.2.4', strictVersion: false },
      'react/jsx-runtime': { singleton: true, requiredVersion: '^19.2.4', strictVersion: false },
      'react/jsx-dev-runtime': {
        singleton: true,
        requiredVersion: '^19.2.4',
        strictVersion: false,
      },
      'react/compiler-runtime': {
        singleton: true,
        requiredVersion: '^19.2.4',
        strictVersion: false,
      },
      'react-dom/client': {
        singleton: true,
        requiredVersion: '^19.2.4',
        strictVersion: false,
      },
    };
    const reactOptions = {
      shareStrategy: 'version-first',
      shared,
      hostInitInjectLocation: 'entry',
    } as const;
    const reactRuntimes = {
      'node_modules/react/jsx-runtime.js': `exports.Fragment = Symbol.for('react.fragment');
        exports.jsx = function jsx(type, props) { return { type, props }; };
        exports.jsxs = exports.jsx;`,
      'node_modules/react/jsx-dev-runtime.js': `exports.Fragment = Symbol.for('react.fragment');
        exports.jsxDEV = function jsxDEV(type, props) { return { type, props }; };`,
      'node_modules/react/compiler-runtime.js': 'exports.c = () => undefined;',
    };
    const remoteRenderer = (version: string) => ({
      'node_modules/react-dom/renderer-react.js': `const internals = { dispatcher: null };
        module.exports = { version: '${version}', __TEST_INTERNALS: internals };`,
      'node_modules/react-dom/client.js': `'use strict';
         const React = require('./renderer-react');
         const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
         if (hook) hook.inject({ currentDispatcherRef: React.__TEST_INTERNALS, version: '${version}' });
         exports.version = '${version}';
         exports.createRoot = function createRoot(container) {
           const owner = { currentDispatcherRef: React.__TEST_INTERNALS };
           const state = [];
           let component;
           let cursor = 0;
           const render = () => {
             cursor = 0;
             const previousDispatcher = React.__TEST_INTERNALS.dispatcher;
             React.__TEST_INTERNALS.dispatcher = {
               useState(initialValue) {
                 const slot = cursor++;
                 if (!(slot in state)) state[slot] = initialValue;
                 return [state[slot], (nextValue) => {
                   state[slot] = typeof nextValue === 'function' ? nextValue(state[slot]) : nextValue;
                   render();
                 }];
               },
             };
             globalThis.__mf_current_root_owner__ = owner;
             try { container.replaceChildren(component()); }
             finally {
               globalThis.__mf_current_root_owner__ = undefined;
               React.__TEST_INTERNALS.dispatcher = previousDispatcher;
             }
           };
           return {
             render(nextComponent) {
               component = nextComponent;
               render();
             },
           };
         };`,
    });
    const counterModule = (id: 'B' | 'C') => `import * as React from 'react';
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      export function RemoteComponent() {
        const [count, setCount] = useState(0);
        const button = document.createElement('button');
        button.id = 'remote-${id.toLowerCase()}-increment';
        button.textContent = 'Remote ${id} count: ' + count;
        button.onclick = () => setCount(count + 1);
        const owner = globalThis.__mf_current_root_owner__;
        (globalThis.__react_leaf_identity_probe__ ||= {}).remote${id} = {
          leafInternals: React.__TEST_INTERNALS,
          rootDispatcherRef: owner?.currentDispatcherRef,
        };
        return button;
      }
      export function mount(container) {
        createRoot(container).render(RemoteComponent);
      }`;
    const react1926: Record<string, string> = {};
    for (const file of [
      'node_modules/react/index.js',
      'node_modules/react/package.json',
      'node_modules/react-dom/package.json',
    ]) {
      const source = await readFile(path.join(FIXTURES, 'react-skew-remote', file), 'utf8');
      react1926[file] = source.replaceAll('19.2.4', '19.2.6');
    }

    const leaf = await app({
      fixture: 'react-skew-host',
      files: {
        ...reactRuntimes,
        ...remoteRenderer('19.2.8'),
        'entry.js': '',
        'exposed-module.js': counterModule('C'),
      },
      federation: {
        name: 'remote_c',
        exposes: { './Module': './exposed-module.js' },
        ...reactOptions,
      },
    });
    const nested = await app({
      fixture: 'react-skew-remote',
      files: {
        ...reactRuntimes,
        'exposed-module.js': `import { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          export async function loadRemoteComponent() {
            const leaf = await import('remote_c/Module');
            return leaf;
          }`,
      },
      remotes: { remote_c: leaf },
      federation: {
        name: 'remote_a',
        exposes: { './Module': './exposed-module.js' },
        ...reactOptions,
      },
    });
    const sibling = await app({
      fixture: 'react-skew-remote',
      files: {
        ...reactRuntimes,
        ...react1926,
        ...remoteRenderer('19.2.6'),
        'exposed-module.js': counterModule('B'),
      },
      federation: {
        name: 'remote_b',
        exposes: { './Module': './exposed-module.js' },
        ...reactOptions,
      },
    });
    const host = await app({
      fixture: 'react-skew-host',
      files: {
        ...reactRuntimes,
        'node_modules/react-dom/client.js': `'use strict';
         const React = require('react');
         const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
         const renderer = { currentDispatcherRef: React.__TEST_INTERNALS, version: '19.2.8' };
         if (hook) hook.inject(renderer);
         exports.createRoot = function createRoot(container) {
           const owner = { currentDispatcherRef: React.__TEST_INTERNALS, renderer };
           const state = [];
           let component;
           let cursor = 0;
           const render = () => {
             cursor = 0;
             const previousDispatcher = React.__TEST_INTERNALS.dispatcher;
             React.__TEST_INTERNALS.dispatcher = {
               useState(initialValue) {
                 const slot = cursor++;
                 if (!(slot in state)) state[slot] = initialValue;
                 return [state[slot], (nextValue) => {
                   if (globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__?.currentRenderer !== owner.renderer) return;
                   state[slot] = typeof nextValue === 'function' ? nextValue(state[slot]) : nextValue;
                   render();
                 }];
               },
             };
             globalThis.__mf_current_root_owner__ = owner;
             try {
               const value = component();
               container.replaceChildren(value);
             } finally {
               globalThis.__mf_current_root_owner__ = undefined;
               React.__TEST_INTERNALS.dispatcher = previousDispatcher;
             }
           };
           return {
             render(nextComponent) {
               component = nextComponent;
               render();
             },
           };
         };`,
        'index.html':
          '<!doctype html><html><body><div id="nested"></div><div id="sibling"></div><script>globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__={renderers:new Map(),inject(renderer){const id=this.renderers.size+1;this.renderers.set(id,renderer);this.currentRenderer=renderer;return id;}};</script><script type="module" src="./entry.js"></script></body></html>',
        'entry.js': `import * as React from 'react';
         const cacheBefore = globalThis.__mf_module_cache__.share['default:react'];
         const useStateBefore = React.useState;
         const internalsBefore = React.__TEST_INTERNALS;
         Promise.all([import('remote_a/Module'), import('remote_b/Module')])
           .then(async ([nested, sibling]) => {
             const leaf = await nested.loadRemoteComponent();
             leaf.mount(document.querySelector('#nested'));
             sibling.mount(document.querySelector('#sibling'));
             const cacheAfter = globalThis.__mf_module_cache__.share['default:react'];
          window.__react_identity_probe__ = {
              cacheSame: cacheAfter === cacheBefore,
              useStateSame: React.useState === useStateBefore,
              internalsSame: React.__TEST_INTERNALS === internalsBefore,
              rendererCount: globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__?.renderers?.size,
           };
           });`,
      },
      remotes: { remote_a: nested, remote_b: sibling },
      federation: { name: 'host', ...reactOptions },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(
      () =>
        document.querySelector('#remote-c-increment')?.textContent === 'Remote C count: 0' &&
        document.querySelector('#remote-b-increment')?.textContent === 'Remote B count: 0'
    );

    expect(pageErrors).toEqual([]);
    expect(
      await page.evaluate(() => {
        const probe = (window as any).__react_leaf_identity_probe__;
        return {
          remoteC: probe?.remoteC?.leafInternals === probe?.remoteC?.rootDispatcherRef,
          remoteB: probe?.remoteB?.leafInternals === probe?.remoteB?.rootDispatcherRef,
        };
      })
    ).toEqual({
      remoteC: true,
      remoteB: true,
    });
    await page.locator('#remote-c-increment').click();
    await page.waitForFunction(
      () => document.querySelector('#remote-c-increment')?.textContent === 'Remote C count: 1'
    );
    await page.locator('#remote-b-increment').click();
    await page.waitForFunction(
      () => document.querySelector('#remote-b-increment')?.textContent === 'Remote B count: 1'
    );
    expect(await page.evaluate(() => (window as any).__react_identity_probe__)).toEqual({
      cacheSame: true,
      useStateSame: true,
      internalsSame: true,
      rendererCount: 1,
    });
  }, 60_000);
});
