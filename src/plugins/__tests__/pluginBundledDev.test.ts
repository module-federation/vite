import { resolveConfig, type InlineConfig } from 'vite';
import { expect, it, vi } from 'vitest';
import { mfWarn } from '../../utils/logger';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import pluginBundledDev from '../pluginBundledDev';

vi.mock(import('../../utils/logger'), async (importOriginal) => ({
  ...(await importOriginal()),
  mfWarn: vi.fn(),
}));

const options = normalizeModuleFederationOptions({
  name: 'app',
  shared: { lodash: { treeShaking: { mode: 'runtime-infer' } }, react: {} },
});

async function getDevModes(config: InlineConfig, command: 'serve' | 'build' = 'serve') {
  const { environments } = await resolveConfig(
    { configFile: false, plugins: [pluginBundledDev(options)], ...config },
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

it('warns about options that only apply to builds', async () => {
  vi.mocked(mfWarn).mockClear();
  const build = { chunkImportMap: true };
  await getDevModes({ build });
  await getDevModes({ build, experimental: { bundledDev: true } }, 'build');
  expect(mfWarn).not.toHaveBeenCalled();

  await getDevModes({ build, experimental: { bundledDev: true } });
  expect(vi.mocked(mfWarn).mock.calls).toEqual([
    [expect.stringContaining('`build.chunkImportMap` has no effect')],
    [expect.stringMatching(/`treeShaking` has no effect.*all their exports: lodash\./)],
  ]);
});
