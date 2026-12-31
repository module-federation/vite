import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const runtimePlugin = `export default ({ Reporter, messages, optional, pattern, renderFallback, since }) => ({
  name: 'offline-fallback',
  async errorLoadRemote({ id }) {
    const name = pattern.exec(id)?.[1];
    if (!optional.has(name)) return;
    const { text } = messages.get(name);
    return { value: await new Reporter(since.getFullYear()).report(renderFallback(id) + text) };
  },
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
            {
              Reporter: class {
                constructor(private year: number) {}
                async report(message: string) {
                  return `${message} since ${this.year}`;
                }
              },
              messages: new Map([['Widget', { text: ' is offline' }]]),
              optional: new Set(['Widget']),
              pattern: /\/([a-z]+)$/i,
              renderFallback: (id: string) => id.split('/').pop(),
              since: new Date('2026-06-15'),
            },
          ],
        ],
      },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('Widget is offline since 2026');
  });
});
