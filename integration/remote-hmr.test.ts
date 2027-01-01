import { createServer } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getFreePort } from './helpers/browser';
import { createFederationTest } from './helpers/federation';

it.each([true, 'full-reload'] as const)(
  'reloads the host after an edit in a remote whose port was taken, with remoteHmr: %s',
  async (remoteHmr) => {
    const port = await getFreePort();
    const otherServer = createServer().listen(port, '127.0.0.1');
    onTestFinished(() => void otherServer.close());
    const { devApp } = await createFederationTest();
    const dev = { remoteHmr };
    const remote = await devApp({
      files: { 'main.js': '', 'widget.js': '' },
      federation: { name: 'remote', exposes: { './Widget': './widget.js' }, dev },
      viteConfig: { server: { port } },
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
