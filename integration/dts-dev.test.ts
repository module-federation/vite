import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createFederationTest } from './helpers/federation';

const tsconfig = JSON.stringify({
  compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'esnext' },
});

const typedRemote = {
  files: {
    'main.js': '',
    'widget.ts': 'export const value = 1 as number;',
    'tsconfig.json': tsconfig,
  },
  federation: { name: 'remote', exposes: { './Widget': './widget.ts' }, dts: true },
};

const waitForTypes = ({ origin }: { origin: string }) =>
  vi.waitFor(async () => expect((await fetch(`${origin}/@mf-types.zip`)).ok).toBe(true), {
    timeout: 10_000,
  });

it('gives the host the types of a remote in dev', { timeout: 30_000 }, async () => {
  const { devApp } = await createFederationTest();
  const remote = await devApp(typedRemote);
  await waitForTypes(remote);

  const { server } = await devApp({
    files: { 'main.js': '', 'tsconfig.json': tsconfig },
    federation: { name: 'host', dts: { generateTypes: false } },
    remotes: { remote },
  });
  const types = path.join(server.config.root, '@mf-types/remote/compiled-types/widget.d.ts');
  await vi.waitFor(async () => expect(await readFile(types, 'utf8')).toContain('value: number'), {
    timeout: 10_000,
  });
});

it('generates types after a restart that interrupts it', { timeout: 30_000 }, async () => {
  const { devApp } = await createFederationTest();
  const remote = await devApp(typedRemote);

  await waitForTypes(await remote.restart());
});
