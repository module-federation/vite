/**
 * Runs a host that loads remotes, and returns what the code of the host gets.
 *
 * `runFederation()` takes apps with the options of `app()` (see federation.ts). `run` is the module
 * that the host runs. Its default export returns the result, which must be serializable. `warnings`
 * are the messages that the apps log with `console.warn()`.
 *
 * Everything runs where it runs for a user, depending on `target`:
 *
 * - `browser` builds the apps and opens the page of the host.
 * - `ssr` also builds the apps for SSR, like `vite build --ssr`. It runs the host in a new Node
 *   process, in the directory of the host.
 *
 * The host is configured with `remotes`. `lateRemotes` are only served: `run` gets their entries by
 * name, to register them while the host runs.
 */
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { createFederationTest, type AppOptions } from './federation';
import { startServer } from './ssr';

export type FederatedApp = Omit<AppOptions, 'federation' | 'remotes' | 'ssr'> & {
  federation?: Partial<AppOptions['federation']>;
};

interface Scenario {
  target: 'browser' | 'ssr';
  remotes?: Record<string, FederatedApp>;
  lateRemotes?: Record<string, FederatedApp>;
  host: FederatedApp & { run: string };
}

interface Run {
  result: unknown;
  warnings: string[];
}

export async function runFederation({
  target,
  remotes = {},
  lateRemotes = {},
  host: { run, ...host },
}: Scenario): Promise<Run> {
  const { app, open } = await createFederationTest();
  const ssr = target === 'ssr';

  async function serve(apps: Record<string, FederatedApp>) {
    const served: NonNullable<AppOptions['remotes']> = {};

    for (const [name, remote] of Object.entries(apps))
      served[name] = await app({
        ...remote,
        files: { 'main.js': '', ...remote.files },
        federation: { name, ...remote.federation },
        ssr: ssr ? 'main.js' : undefined,
      });

    return served;
  }

  const late = Object.entries(await serve(lateRemotes));
  const entries = Object.fromEntries(
    late.map(([name, { origin }]) => [name, `${origin}/remoteEntry.js`])
  );

  const servedHost = await app({
    ...host,
    files: {
      'main.js': `import run from './run.js'; run(${JSON.stringify(entries)}).then((result) => (window.result = result));`,
      'run.js': run,
      ...host.files,
    },
    federation: { name: 'host', ...host.federation },
    remotes: await serve(remotes),
    ssr: ssr ? 'run.js' : undefined,
  });

  const warnings: string[] = [];

  if (ssr) {
    const { outDir } = servedHost;
    const server = startServer(path.join(outDir, 'run.js'), path.dirname(outDir), warnings);
    onTestFinished(() => server.stop());
    return { result: await server.call('default', entries), warnings };
  }

  const { page, waitFor } = await open(servedHost, (page) => {
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
  });
  await waitFor(() => 'result' in window);

  return { result: await page.evaluate('window.result'), warnings };
}
