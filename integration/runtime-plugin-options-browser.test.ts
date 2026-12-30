import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const runtimePlugin = `export default ({ message, renderFallback }) => ({
  name: 'offline-fallback',
  errorLoadRemote: ({ id }) => ({ value: renderFallback(id) + message }),
});`;

describe('a runtime plugin with options', { timeout: 30_000 }, () => {
  it('shows a fallback for a remote that is offline', async () => {
    const { app, open } = await createFederationTest();
    const host = await app({
      files: {
        ...pkg('offline-fallback', {}, { 'index.js': runtimePlugin }),
        'main.js': `import('remote/Widget').then(({ value }) => document.body.textContent = value);`,
      },
      federation: {
        name: 'host',
        remotes: {
          remote: { name: 'remote', type: 'module', entry: 'http://127.0.0.1:9/remoteEntry.js' },
        },
        runtimePlugins: [
          [
            'offline-fallback',
            { message: ' is offline', renderFallback: (id: string) => id.split('/').pop() },
          ],
        ],
      },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('Widget is offline');
  });
});
