import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

// Federation never initializes inside a worker, so a share proxy would stay unbound there.
it('gives a worker the installed copy of a shared package in dev', async () => {
  const { devApp, open } = await createFederationTest();
  const app = await devApp({
    federation: {
      name: 'workerRemote',
      exposes: { './Module': './main.js' },
      shared: { kit: { singleton: true } },
    },
    files: {
      ...pkg(
        'kit',
        { version: '1.0.0', type: 'module', exports: './index.js' },
        { 'index.js': `export const name = 'kit';` }
      ),
      'worker.js': `import { name } from 'kit'; const atEvaluation = name; postMessage(atEvaluation);`,
      'main.js': `import { name } from 'kit';
        const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }) => { window.__names = [name, data ?? null]; };`,
    },
  });

  const { page, waitFor } = await open(app);
  await waitFor(() => '__names' in window);
  expect(await page.evaluate(() => (window as any).__names)).toEqual(['kit', 'kit']);
}, 60_000);
