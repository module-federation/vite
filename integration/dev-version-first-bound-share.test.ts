import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

function probeFiles(copyId: string) {
  return {
    'index.html': '<div id="app"></div>\n<script type="module" src="/src/main.js"></script>\n',
    ...pkg(
      '@probe/ui',
      { version: '1.0.0', type: 'module' },
      {
        'index.js': `export const copyId = ${JSON.stringify(copyId)};
export class ProbeButton extends HTMLElement {
  constructor() {
    super();
    this.dataset.copy = copyId;
  }
}
ProbeButton.copyId = copyId;
const tag = 'probe-button';
globalThis.__probeEvaluated = globalThis.__probeEvaluated || [];
globalThis.__probeEvaluated.push(copyId);
if (typeof customElements !== 'undefined' && !customElements.get(tag)) {
  customElements.define(tag, ProbeButton);
}
`,
      }
    ),
    ...pkg(
      '@probe/adapter',
      {
        version: '1.0.0',
        type: 'module',
        dependencies: { '@probe/ui': '1.0.0', '@module-federation/runtime': '2.9.7' },
      },
      {
        'index.js': `import { ProbeButton, copyId } from '@probe/ui';
import { loadShare } from '@module-federation/runtime';

export function boundProbe() {
  return { ProbeButton, copyId, loadShare };
}
`,
      }
    ),
  };
}

const react = pkg(
  'react',
  { version: '19.2.8', type: 'module' },
  {
    'index.js':
      "export const version = '19.2.8';\nexport function createElement() { return null; }\nexport function useState(value) { return [value, () => {}]; }\n",
  }
);

const viteConfig = {
  optimizeDeps: { exclude: ['@probe/ui', '@probe/adapter', '@module-federation/runtime'] },
};

const federationOptions = {
  shareStrategy: 'version-first',
  hostInitInjectLocation: 'html',
  manifest: false,
} as const;

type ShareProvider = {
  lib?: () => { ProbeButton?: unknown; default?: { ProbeButton?: unknown } };
  loaded?: boolean;
  from?: string;
  shareConfig?: { import?: boolean };
};

const sharedProbe = {
  '@probe/ui': { singleton: true, requiredVersion: '^1.0.0' },
  '@probe/adapter': { singleton: true, requiredVersion: '^1.0.0' },
} as const;

describe('dev version-first bound singleton publication', () => {
  it('publishes the bound @probe/ui singleton into every runtime share scope', async () => {
    const { devApp, open } = await createFederationTest();
    const leaf = await devApp({
      files: {
        ...probeFiles('leaf'),
        ...pkg(
          'vue',
          { version: '3.5.45', type: 'module' },
          {
            'index.js':
              "export const version = '3.5.45';\nexport function createApp() { return { mount() {} }; }\n",
          }
        ),
        'src/widget.js': `import { version, createApp } from 'vue';
import { boundProbe } from '@probe/adapter';
export function loadWidget() {
  createApp({});
  return { ...boundProbe(), vue: version };
}
`,
        'src/main.js': `import { loadWidget } from './widget.js';
loadWidget();
document.querySelector('#app').textContent = 'leaf';
`,
      },
      viteConfig,
      federation: {
        name: 'probeLeaf',
        exposes: { './Widget': './src/widget.js' },
        shared: { ...sharedProbe, vue: { singleton: true, requiredVersion: '^3.5.0' } },
        ...federationOptions,
      },
    });
    const remote = await devApp({
      files: {
        ...probeFiles('remote'),
        ...react,
        'src/button.js': `import { version } from 'react';
import { boundProbe } from '@probe/adapter';
import { loadWidget } from 'probeLeaf/Widget';
export function loadButton() {
  return { ...boundProbe(), react: version, leaf: loadWidget() };
}
`,
        'src/main.js': `import { loadButton } from './button.js';
loadButton();
document.querySelector('#app').textContent = 'remote';
`,
      },
      viteConfig,
      remotes: { probeLeaf: leaf },
      federation: {
        name: 'probeRemote',
        exposes: { './Button': './src/button.js' },
        shared: { ...sharedProbe, react: { singleton: true, requiredVersion: '^19.0.0' } },
        ...federationOptions,
      },
    });
    const host = await devApp({
      files: {
        ...probeFiles('host'),
        ...react,
        'src/main.js': `import { version } from 'react';
import { boundProbe } from '@probe/adapter';
import { loadButton } from 'probeRemote/Button';
const remote = loadButton();
window.__probeReady = {
  react: version,
  host: boundProbe().copyId,
  remote: remote.copyId,
  leaf: remote.leaf.copyId,
};
document.querySelector('#app').textContent = 'host';
`,
      },
      viteConfig,
      remotes: { probeRemote: remote },
      federation: {
        name: 'probeHost',
        shared: { ...sharedProbe, react: { singleton: true, requiredVersion: '^19.0.0' } },
        ...federationOptions,
      },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => (window as { __probeReady?: unknown }).__probeReady);

    const report = await page.evaluate(() => {
      const registered = customElements.get('probe-button') as { copyId?: string } | undefined;
      const seen = new Set<object>();
      const scopes: Array<{
        instance: string | undefined;
        scope: string;
        providers: Array<{
          version: string;
          from: string | undefined;
          loaded: boolean;
          hasLib: boolean;
          importFalse: boolean;
          factoryMatchesRegistered: boolean;
        }>;
      }> = [];
      const federation = (
        globalThis as {
          __FEDERATION__?: {
            __INSTANCES__?: Array<{
              options?: { name?: string };
              shareScopeMap?: Record<string, Record<string, Record<string, ShareProvider>>>;
            }>;
          };
        }
      ).__FEDERATION__;
      const instances = federation?.__INSTANCES__ || [];
      for (const instance of instances) {
        for (const [scopeName, scope] of Object.entries(instance.shareScopeMap || {})) {
          const versions = scope?.['@probe/ui'];
          if (!versions || seen.has(versions)) continue;
          seen.add(versions);
          scopes.push({
            instance: instance.options?.name,
            scope: scopeName,
            providers: Object.entries(versions).map(([version, provider]) => {
              let factoryMatchesRegistered = false;
              if (typeof provider?.lib === 'function') {
                const loadedModule = provider.lib() as {
                  ProbeButton?: unknown;
                  default?: { ProbeButton?: unknown };
                };
                const ctor = loadedModule?.ProbeButton || loadedModule?.default?.ProbeButton;
                factoryMatchesRegistered = ctor === registered;
              }
              return {
                version,
                from: provider?.from,
                loaded: provider?.loaded === true,
                hasLib: typeof provider?.lib === 'function',
                importFalse: provider?.shareConfig?.import === false,
                factoryMatchesRegistered,
              };
            }),
          });
        }
      }
      return {
        registeredCopy: registered?.copyId,
        evaluated: (globalThis as { __probeEvaluated?: string[] }).__probeEvaluated || [],
        ready: (window as { __probeReady?: unknown }).__probeReady,
        scopes,
      };
    });

    expect(pageErrors, JSON.stringify({ pageErrors, report }, null, 2)).toEqual([]);
    expect(report.registeredCopy, JSON.stringify(report, null, 2)).toBeTruthy();
    expect(report.scopes.length, JSON.stringify(report, null, 2)).toBeGreaterThan(0);
    for (const scope of report.scopes) {
      const providers = scope.providers.filter((provider) => !provider.importFalse);
      const represented = providers.some(
        (provider) => provider.hasLib && provider.loaded && provider.factoryMatchesRegistered
      );
      expect(represented, JSON.stringify({ scope, report }, null, 2)).toBe(true);
    }
  }, 90_000);
});
