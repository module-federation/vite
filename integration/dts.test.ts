import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createFederationTest } from './helpers/federation';

const tsconfig = JSON.stringify({
  compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'esnext' },
});

it.each(['remoteEntry.js', 'mf-manifest.json'])(
  'gives the host the types of a remote loaded through %s',
  async (entry) => {
    const { app } = await createFederationTest();
    const remote = await app({
      files: {
        'main.js': '',
        'widget.ts': 'export const value = 1 as number;',
        'tsconfig.json': tsconfig,
      },
      federation: {
        name: 'remote',
        exposes: { './Widget': './widget.ts' },
        manifest: true,
        dts: true,
      },
    });
    await vi.waitFor(
      async () => expect((await fetch(`${remote.origin}/@mf-types.zip`)).ok).toBe(true),
      { timeout: 10_000 }
    );

    const host = await app({
      files: { 'main.js': '', 'tsconfig.json': tsconfig },
      federation: {
        name: 'host',
        dts: { generateTypes: false, consumeTypes: { typesOnBuild: true } },
      },
      remotes: { remote: { ...remote, entry } },
    });
    const types = path.join(host.outDir, '../@mf-types/remote/compiled-types/widget.d.ts');
    await vi.waitFor(async () => expect(await readFile(types, 'utf8')).toContain('value: number'), {
      timeout: 10_000,
    });
  },
  30_000
);
