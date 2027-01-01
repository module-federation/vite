import { stripVTControlCharacters } from 'node:util';
import { createLogger, version as viteVersion, type Logger, type ServerOptions } from 'vite';
import { describe, expect, it } from 'vitest';
import { bundledDev, createFederationTest, type AppOptions } from './helpers/federation';
import type { Files } from './helpers/workspace';

type ForwardConsole = ServerOptions['forwardConsole'];

const REMOTES = ['catalog', 'cart'];
// The types move the code to other lines than in the source.
const createRemoteApp = (name: string) => `interface Props {
  name: string;
}
export const log = () => {
  console.error('error of ${name}');
  console.info('info of ${name}');
};
export const fail = (props?: Props) => {
  throw new Error('thrown by ${name}');
};
`;

const configured = (name: string) => ({
  [name]: { name, type: 'module', entry: 'http://127.0.0.1:9/remoteEntry.js' },
});

/** Collects the forwarded messages that servers with these configs print, without code frames. */
function createTerminal() {
  const output: string[] = [];
  const print: Logger['info'] = (message) => {
    const lines = stripVTControlCharacters(message).split('\n');
    if (/^\[(console|Unhandled)/.test(lines[0])) {
      output.push(lines.filter((line, index) => !index || line.startsWith(' > ')).join('\n'));
    }
  };
  const customLogger = { ...createLogger(), info: print, warn: print, error: print };
  const createViteConfig = (forwardConsole: ForwardConsole): AppOptions['viteConfig'] => ({
    customLogger,
    server: { forwardConsole },
  });
  return { output, createViteConfig };
}

/** Runs `script` in a host with two local remotes and returns what their terminal prints. */
async function getOutput({
  host: hostForwardConsole,
  remotes: remoteForwardConsole,
  script = '',
  remoteFiles,
  hostFiles,
}: {
  host: ForwardConsole;
  remotes: ForwardConsole;
  script?: string;
  remoteFiles?: Files;
  hostFiles?: Files;
}) {
  const { devApp, localRemote, open } = await createFederationTest();
  const { output, createViteConfig } = createTerminal();

  for (const name of REMOTES) {
    await localRemote({
      files: { 'src/App.ts': createRemoteApp(name), ...remoteFiles },
      viteConfig: createViteConfig(remoteForwardConsole),
      federation: { name, exposes: { './App': './src/App.ts' } },
    });
  }
  const host = await devApp({
    files: {
      'index.html': '<script type="module" src="/src/main.js"></script>\n',
      'src/main.js': `
        const catalog = await import('catalog/App');
        const cart = await import('cart/App');
        catalog.log();
        cart.log();
        console.error('error of host');
        ${script}
        setTimeout(() => {
          window.isDone = true;
          import.meta.hot.send('test:done');
        });
      `,
      ...hostFiles,
    },
    viteConfig: createViteConfig(hostForwardConsole),
    federation: {
      name: 'host',
      remotes: Object.assign({}, ...REMOTES.map(configured)),
      experiments: {
        localRemotes: Object.fromEntries(REMOTES.map((name) => [name, `../${name}`])),
      },
    },
  });

  // Arrives after the messages, which use the same socket.
  const done = new Promise((resolve) => host.server.ws.on('test:done', resolve));
  const { page, waitFor } = await open(host);
  await waitFor(() => Reflect.get(window, 'isDone'));
  await done;
  // The remotes would get theirs on other sockets.
  await page.waitForTimeout(200);
  return output;
}

// Vite 5-7 have no `server.forwardConsole`. Local remotes are not supported in bundled dev.
describe.skipIf(parseInt(viteVersion, 10) < 8 || bundledDev)(
  `server.forwardConsole with experiments.localRemotes (Vite ${viteVersion})`,
  () => {
    it('prints each message once, with the original positions in local remotes', async () => {
      const output = await getOutput({
        host: true,
        remotes: true,
        script: `
          setTimeout(() => catalog.fail());
          setTimeout(() => Promise.resolve().then(() => cart.fail()));
        `,
      });

      expect(output).toEqual([
        '[console.error] error of catalog',
        '[console.error] error of cart',
        '[console.error] error of host',
        expect.stringMatching(
          /^\[Unhandled error\] Error: thrown by catalog\n > \S*fail \.\.\/catalog\/src\/App\.ts\?remote:9:9\n > src\/main\.js:/
        ),
        expect.stringMatching(
          /^\[Unhandled rejection\] Error: thrown by cart\n > \S*fail \.\.\/cart\/src\/App\.ts\?remote:9:9\n > src\/main\.js:/
        ),
      ]);
    }, 60_000);

    it('resolves errors of a source file in a remote, and then in the host', async () => {
      const output = await getOutput({
        host: true,
        remotes: true,
        remoteFiles: {
          '../ui/ui.ts': createRemoteApp('ui'),
          'src/App.ts': `export * from '../../ui/ui.ts';\n`,
        },
        hostFiles: { 'src/page.js': `export * from '../../ui/ui.ts';\n` },
        script: `
          setTimeout(() => catalog.fail());
          // Vite remembers the source map that it finds for the first error.
          await new Promise((resolve) => setTimeout(resolve, 100));
          const page = await import('./page.js');
          setTimeout(() => page.fail());
        `,
      });

      expect(output.slice(-2)).toEqual([
        expect.stringMatching(/ > \S*fail \.\.\/ui\/ui\.ts\?remote:9:9\n/),
        expect.stringMatching(/ > \S*fail \.\.\/ui\/ui\.ts:9:\d+\n/),
      ]);
    }, 60_000);

    it('prints errors of a page that has not loaded the client of the host', async () => {
      const { devApp, localRemote, open } = await createFederationTest();
      const { output, createViteConfig } = createTerminal();
      await localRemote({
        files: {
          'src/App.ts': `import './app.css';\n${createRemoteApp('catalog')}`,
          // Loads the client of the remote.
          'src/app.css': 'p { color: red; }\n',
        },
        viteConfig: createViteConfig(true),
        federation: { name: 'catalog', exposes: { './App': './src/App.ts' } },
      });
      const host = await devApp({
        files: {
          'src/start.js': `
            import { fail } from 'catalog/App';
            export const start = () => setTimeout(() => fail());
          `,
        },
        viteConfig: createViteConfig(true),
        federation: {
          name: 'host',
          exposes: { './start': './src/start.js' },
          remotes: configured('catalog'),
          experiments: { localRemotes: { catalog: '../catalog' }, externalRuntime: true },
        },
      });
      const shell = await devApp({
        files: {
          'index.html': '<script type="module" src="/src/main.js"></script>\n',
          'src/main.js': `import('host/start').then(({ start }) => start());\n`,
        },
        remotes: { host },
        federation: { name: 'shell', experiments: { provideExternalRuntime: true } },
      });

      await open(shell);
      await expect
        .poll(() => output, { timeout: 15_000 })
        .toEqual([expect.stringMatching(/ > \S*fail \.\.\/catalog\/src\/App\.ts\?remote:10:9\n/)]);
    }, 60_000);

    it.each<{ host: ForwardConsole; remotes: ForwardConsole; expected: string[] }>([
      { host: false, remotes: true, expected: [] },
      {
        host: { unhandledErrors: false, logLevels: ['info'] },
        remotes: { logLevels: ['error', 'info'] },
        expected: ['[console.info] info of catalog', '[console.info] info of cart'],
      },
    ])(
      'uses the setting of the host: $host',
      async ({ expected, ...forwardConsole }) => {
        const script = 'setTimeout(() => catalog.fail());';
        expect(await getOutput({ ...forwardConsole, script })).toEqual(expected);
      },
      60_000
    );
  }
);
