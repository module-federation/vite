import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

// WebKit downloads a module again when a preload for it is added after it was imported.
it('adds no preload for the static imports of a manifest remote entry', async () => {
  const { app, open } = await createFederationTest();
  const remote = await app({
    files: { 'index.html': '<!doctype html>', 'widget.js': `export default 'widget';` },
    federation: { name: 'remote', manifest: true, exposes: { './widget': './widget.js' } },
  });
  const host = await app({
    files: {
      'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
      'main.js': `import('remote/widget').then((widget) => {
        document.querySelector('#result').textContent = widget.default;
      });`,
    },
    remotes: { remote: { ...remote, entry: 'mf-manifest.json' } },
    federation: { name: 'host', shareStrategy: 'version-first' },
  });
  const entry = remote.output.find((file) => file.fileName === 'remoteEntry.js');
  if (entry?.type !== 'chunk') throw new Error('The remote has no entry chunk');
  expect(entry.imports.length).toBeGreaterThan(0);

  // Record the links as they are added: the runtime removes its own once they have loaded.
  const { page, waitFor } = await open(host, (page) =>
    page.addInitScript(() => {
      const preloads: string[] = [];
      Object.assign(window, { __preloads: preloads });
      new MutationObserver((records) => {
        for (const node of records.flatMap(({ addedNodes }) => [...addedNodes]))
          if (node instanceof HTMLLinkElement && node.rel === 'modulepreload')
            preloads.push(node.href);
      }).observe(document, { childList: true, subtree: true });
    })
  );
  await waitFor(() => document.querySelector('#result')?.textContent);

  const preloads = await page.evaluate<string[]>('window.__preloads');
  // The other files of the remote are still preloaded.
  expect(preloads.filter((href) => href.startsWith(remote.origin))).not.toEqual([]);
  for (const file of entry.imports) expect(preloads).not.toContain(`${remote.origin}/${file}`);
}, 45_000);
