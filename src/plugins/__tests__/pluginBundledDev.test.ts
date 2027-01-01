import { resolveConfig, type InlineConfig } from 'vite';
import { expect, it } from 'vitest';
import pluginBundledDev from '../pluginBundledDev';

async function getDevModes(config: InlineConfig, command: 'serve' | 'build' = 'serve') {
  const { environments } = await resolveConfig(
    { configFile: false, plugins: [pluginBundledDev()], ...config },
    command
  );
  return [environments.client, environments.ssr].map(
    (environment) => environment?.build.rolldownOptions.experimental?.devMode
  );
}

it('disables Rolldown lazy compilation for the client under experimental.bundledDev', async () => {
  const experimental = { bundledDev: true };
  expect(await getDevModes({ experimental })).toEqual([{ lazy: false }, undefined]);
  expect(await getDevModes({})).toEqual([undefined, undefined]);
  expect(await getDevModes({ experimental }, 'build')).toEqual([undefined, undefined]);
});

it('keeps lazy compilation if the user enables it', async () => {
  const devMode = { lazy: true };
  const [client] = await getDevModes({
    experimental: { bundledDev: true },
    build: { rolldownOptions: { experimental: { devMode } } },
  });
  expect(client).toEqual(devMode);
});
