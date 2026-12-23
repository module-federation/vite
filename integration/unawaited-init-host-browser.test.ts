import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { federation } from '../src';
import {
  buildFixtureTo,
  createBrowser,
  serveDirectory,
  type StaticServer,
} from './helpers/browser';
import { FIXTURES } from './helpers/build';

// The remote ships no copy of the shared package: the host must provide it.
const remoteOptions = {
  name: 'sharedRemote',
  filename: 'remoteEntry.js',
  exposes: {
    './Module': path.resolve(FIXTURES, 'shared-remote', 'exposed-module.js'),
  },
  shared: {
    'mock-shared-dep': { import: false, requiredVersion: false },
  },
  dts: false,
} satisfies Parameters<typeof federation>[0];

// A host that hands the container a share scope whose providers resolve
// asynchronously, calls init() twice without awaiting it, then immediately calls get().
function hostPage(remoteEntry: string, awaitInit: boolean, providesShare = true) {
  return `<!doctype html>
<script type="module">
  try {
  const container = await import(${JSON.stringify(remoteEntry)});
  const provided = { init: 'from-host', value1: 'h1', value2: 'h2', value3: 'h3' };
  const scope = ${providesShare} ? {
    'mock-shared-dep': {
      '1.0.0': {
        from: 'host',
        get: () => new Promise((resolve) => setTimeout(() => resolve(() => provided), 50)),
      },
    },
  } : {};
  ${awaitInit ? 'await container.init(scope);' : 'container.init(scope);\n  container.init(scope);'}
  const factory = await container.get('./Module');
  window.__result = factory().parserReady;
  } catch (error) {
    window.__error = String((error && error.message) || error);
  }
</script>`;
}

async function loadFromHost(awaitInit: boolean, providesShare = true) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'mf-unawaited-init-'));
  let remoteServer: StaticServer | undefined;
  let hostServer: StaticServer | undefined;
  let browser: Awaited<ReturnType<typeof createBrowser>> | undefined;

  try {
    const remoteOutDir = path.join(workspace, 'remote');
    const hostDir = path.join(workspace, 'host');
    await buildFixtureTo('shared-remote', remoteOutDir, remoteOptions);
    remoteServer = await serveDirectory(remoteOutDir);
    await mkdir(hostDir, { recursive: true });
    await writeFile(
      path.join(hostDir, 'index.html'),
      hostPage(`${remoteServer.origin}/remoteEntry.js`, awaitInit, providesShare)
    );
    hostServer = await serveDirectory(hostDir);

    browser = await createBrowser();
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    const warnings: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });

    await page.goto(hostServer.origin);
    await page.waitForFunction(() => '__result' in window || '__error' in window, null, {
      timeout: 15_000,
    });
    const { error, result } = await page.evaluate(() => ({
      error: (window as any).__error,
      result: (window as any).__result,
    }));
    return { error, result, pageErrors, warnings };
  } finally {
    await browser?.close();
    await hostServer?.close();
    await remoteServer?.close();
    await rm(workspace, { recursive: true, force: true });
  }
}

describe('container get() with a host that does not await init()', () => {
  it.each([
    ['does not await init()', false],
    ['awaits init()', true],
  ])(
    'evaluates the expose with the host share when the host %s',
    async (_label, awaitInit) => {
      const { error, result, pageErrors, warnings } = await loadFromHost(awaitInit);

      expect(error).toBeUndefined();
      expect(pageErrors).toEqual([]);
      expect(result).toBe('from-host');
      expect(warnings).toEqual([]);
    },
    60_000
  );
});

describe('container get() with a host that does not provide an import: false share', () => {
  it('warns once with the name of the missing share', async () => {
    const { warnings } = await loadFromHost(true, false);

    expect(warnings).toEqual([
      '[Module Federation] Shared module "mock-shared-dep" has "import: false", but no provider was available. Add it to the host\'s shared config.',
    ]);
  }, 60_000);
});
