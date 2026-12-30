import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { getOrigin } from './helpers/browser';
import { createFederationTest } from './helpers/federation';

async function getFreePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = new URL(getOrigin(server));
  await new Promise((resolve) => server.close(resolve));
  return Number(port);
}

it.each([true, 'full-reload'] as const)(
  'reloads the host after an edit in a remote with remoteHmr: %s',
  async (remoteHmr) => {
    const { devApp } = await createFederationTest();
    const dev = { remoteHmr };
    const remote = await devApp({
      files: { 'main.js': '', 'widget.js': '' },
      federation: { name: 'remote', exposes: { './Widget': './widget.js' }, dev },
      viteConfig: { server: { port: await getFreePort() } },
    });
    const host = await devApp({
      files: { 'main.js': '' },
      federation: { name: 'host', dev },
      remotes: { remote },
    });
    const send = vi.spyOn(host.server.ws, 'send');

    await vi.waitFor(
      async () => {
        await remote.writeFiles({ 'widget.js': `export const value = ${Date.now()};` });
        expect(send).toHaveBeenCalledWith({ type: 'full-reload' });
      },
      { timeout: 3000, interval: 100 }
    );
  }
);
