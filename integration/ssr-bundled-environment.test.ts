import { isRunnableDevEnvironment, version } from 'vite';
import { expect, it } from 'vitest';
import { getBundledDev } from '../src/plugins/pluginBundledDev';
import { createFederationTest } from './helpers/federation';
import { widget } from './helpers/recordPageLoad';

it.runIf(Number.parseInt(version) >= 8)(
  'loads a remote in a bundled SSR environment while the client is unbundled',
  async () => {
    const { devApp } = await createFederationTest();
    const remote = await devApp({
      ...widget,
      federation: { name: 'remote', ...widget.federation },
    });
    const { server } = await devApp({
      files: {
        'main.js': '',
        'server.js': `export const render = async () => (await import('remote/Widget')).value;`,
      },
      remotes: { remote },
      federation: { name: 'host' },
      viteConfig: {
        environments: {
          ssr: { isBundled: true, build: { rolldownOptions: { input: '/server.js' } } },
        },
      },
    });
    const { ssr } = server.environments;
    await getBundledDev(server, 'ssr').waitForInitialBuildFinish();

    if (!isRunnableDevEnvironment(ssr)) throw new Error('The SSR environment has no runner');
    const { render } = await ssr.runner.import('/server.js');
    expect(await render()).toBe('widget');
  },
  30_000
);
