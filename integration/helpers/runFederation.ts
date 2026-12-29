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
import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createFederationTest, type AppOptions } from './federation';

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

async function runInNode(outDir: string, entries: string): Promise<Run> {
  const file = pathToFileURL(path.join(outDir, 'run.js'));
  const script = `
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    const { default: run } = await import('${file}');
    const result = await run(${entries});
    process.stdout.write(JSON.stringify({ result, warnings }), () => process.exit());
  `;

  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '--eval', script],
    { cwd: path.dirname(outDir), timeout: 15_000 }
  );

  return JSON.parse(stdout);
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
  const entries = JSON.stringify(
    Object.fromEntries(late.map(([name, { origin }]) => [name, `${origin}/remoteEntry.js`]))
  );

  const servedHost = await app({
    ...host,
    files: {
      'main.js': `import run from './run.js'; run(${entries}).then((result) => (window.result = result));`,
      'run.js': run,
      ...host.files,
    },
    federation: { name: 'host', ...host.federation },
    remotes: await serve(remotes),
    ssr: ssr ? 'run.js' : undefined,
  });

  if (ssr) return runInNode(servedHost.outDir, entries);

  const warnings: string[] = [];
  const { page, waitFor } = await open(servedHost, (page) => {
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
  });
  await waitFor(() => 'result' in window);

  return { result: await page.evaluate('window.result'), warnings };
}
