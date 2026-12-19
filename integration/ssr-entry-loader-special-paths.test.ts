import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';

const loaderSource = fileURLToPath(new URL('../src/utils/ssrEntryLoader.ts', import.meta.url));

// `#`, `%` and `?` are valid in POSIX directory names but carry meaning in a URL.
// The temp-file strategy writes a remote's modules under
// `<cwd>/node_modules/.ssr-cache/<pid>` and imports them from file URLs, so those
// URLs must come from pathToFileURL. Vitest's module runner resolves `import()`
// itself, so the loader runs in a plain Node process here.
describe.skipIf(process.platform === 'win32')('ssrEntryLoader temp-file URLs', () => {
  const cleanup: string[] = [];
  afterAll(async () => {
    for (const dir of cleanup) await rm(dir, { recursive: true, force: true });
  });

  it('loads a remote graph when the app and shared paths contain URL metacharacters', async () => {
    // Inside the repository, so the built loader resolves its dependencies.
    const work = await realpath(await mkdtemp(path.join(import.meta.dirname, '.ssr-special-paths-')));
    cleanup.push(work);
    const outDir = path.join(work, 'loader');
    await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: loaderSource,
        outDir,
        emptyOutDir: true,
        minify: false,
        rollupOptions: { output: { format: 'es', entryFileNames: 'ssrEntryLoader.mjs' } },
      },
    });

    const app = await realpath(await mkdtemp(path.join(tmpdir(), 'mf-ssr-app#1%41?-')));
    cleanup.push(app);
    const sharedFile = path.join(app, 'shared#lib', 'shared.mjs');
    await mkdir(path.dirname(sharedFile), { recursive: true });
    await writeFile(sharedFile, 'export const marker = "pinned";');
    await writeFile(path.join(app, 'package.json'), '{"type":"module"}');

    const script = path.join(work, 'run.mjs');
    await writeFile(
      script,
      `import { createServer } from 'node:http';
      const { default: ssrEntryLoaderPlugin } = await import(${JSON.stringify(
        pathToFileURL(path.join(outDir, 'ssrEntryLoader.mjs')).href
      )});
      const sources = {
        '/remoteEntry.ssr.js': [
          'import { marker } from "mf-ssr-special-shared";',
          'import { chunk } from "./chunk.js";',
          'export const value = marker + ":" + chunk;',
          'export async function init() {}',
          'export async function get() {}',
        ].join('\\n'),
        '/chunk.js': 'export const chunk = "chunk";',
      };
      const server = createServer((request, response) => {
        const source = sources[request.url];
        response.statusCode = source === undefined ? 404 : 200;
        response.setHeader('content-type', 'application/javascript');
        response.end(source ?? '');
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const loaded = await ssrEntryLoaderPlugin({
          resolvedShared: { 'mf-ssr-special-shared': ${JSON.stringify(sharedFile)} },
        }).loadEntry({
          remoteInfo: {
            name: 'remote',
            entry: 'http://127.0.0.1:' + server.address().port + '/remoteEntry.ssr.js',
          },
        });
        process.stdout.write(JSON.stringify({ value: loaded?.value ?? null }));
      } finally {
        server.close();
      }`
    );

    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script], {
      cwd: app,
      env: { ...process.env, NODE_ENV: 'production' },
    });

    expect(stderr).not.toContain('failed to load');
    expect(JSON.parse(stdout)).toEqual({ value: 'pinned:chunk' });
  }, 60_000);
});
