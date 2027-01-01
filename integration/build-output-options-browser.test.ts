import { expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it('a host and a remote start with their own runtime, file names and URLs', async ({ skip }) => {
  // Bundled dev does not write its files to disk, and ignores options such as `renderBuiltUrl`.
  skip(bundledDev);
  const { app, open } = await createFederationTest();
  const files = pkg(
    'kit',
    { version: '1.0.0', type: 'module', sideEffects: false },
    { 'index.js': `export const used = 'shared'; export const unused = 'unused';` }
  );
  const options = {
    implementation: '@module-federation/runtime',
    shared: { kit: { treeShaking: { mode: 'runtime-infer' } } },
    treeShakingDir: './providers/',
  } as const;
  const viteConfig = { experimental: { renderBuiltUrl: () => ({ relative: true }) } };
  const remote = await app({
    files: {
      ...files,
      'main.js': '',
      'widget.js': `import { used } from 'kit'; export const text = used + ' widget';`,
    },
    federation: { name: 'remote', exposes: { './widget': './widget.js' }, ...options },
    viteConfig,
  });
  const host = await app({
    files: {
      ...files,
      'main.js': `import { used } from 'kit';
        import('remote/widget').then(({ text }) => { document.body.innerText = [used, text]; });`,
    },
    federation: { name: 'host', filename: 'remoteEntry-[hash].js', ...options },
    remotes: { remote },
    viteConfig,
  });

  const { page, waitFor } = await open(host);
  await waitFor(() => document.body.innerText);

  expect(await page.innerText('body')).toBe('shared,shared widget');
  const names = host.output.map(({ fileName }) => fileName);
  expect(names).toContainEqual(expect.stringMatching(/^(assets\/)?remoteEntry-[\w-]{8}\.js$/));
  expect(names).toContainEqual(expect.stringMatching(/^providers\/[^/]+\.js$/));
});
