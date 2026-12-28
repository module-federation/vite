import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const kit = (version: string) =>
  pkg(
    'kit',
    { version, type: 'module', exports: './index.js' },
    { 'index.js': `export const version = '${version}';` }
  );

async function versionsSeen(
  shareStrategy: 'loaded-first' | 'version-first',
  requiredVersion: string,
  serve: 'app' | 'devApp'
) {
  const test = await createFederationTest();
  const remote = await test[serve]({
    federation: {
      name: 'kitRemote',
      shareStrategy,
      exposes: { './Module': './exposed.js' },
      shared: { kit: { requiredVersion } },
    },
    files: { ...kit('1.0.0'), 'main.js': '', 'exposed.js': `export { version } from 'kit';` },
  });
  const host = await test[serve]({
    remotes: { remote },
    federation: {
      name: 'kitHost',
      shareStrategy,
      shared: { kit: { singleton: true, requiredVersion: '^2.0.0' } },
    },
    files: {
      ...kit('2.0.0'),
      'main.js': `import { version } from 'kit';
        import('remote/Module').then((remote) => { window.__versions = [version, remote.version]; });`,
    },
  });
  const { page, waitFor } = await test.open(host);
  await waitFor(() => '__versions' in window);
  return page.evaluate(() => (window as any).__versions);
}

describe.each(['app', 'devApp'] as const)(
  'non-singleton share next to a host singleton (%s)',
  (serve) => {
    it.each(['loaded-first', 'version-first'] as const)(
      'keeps its own copy when the singleton does not satisfy it (%s)',
      async (shareStrategy) => {
        expect(await versionsSeen(shareStrategy, '^1.0.0', serve)).toEqual(['2.0.0', '1.0.0']);
      },
      60_000
    );

    it('reuses the singleton when it satisfies the required version', async () => {
      expect(await versionsSeen('loaded-first', '>=1.0.0', serve)).toEqual(['2.0.0', '2.0.0']);
    }, 60_000);
  }
);
