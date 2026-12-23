import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFixtureTo, createBrowser, serveDirectory } from './helpers/browser';

describe('shares init() leaves unseeded', () => {
  it.each(['loaded-first', 'version-first'] as const)(
    'binds a share that only a deep importer reaches before the entry reads it (%s)',
    async (shareStrategy) => {
      const outDir = await mkdtemp(path.join(tmpdir(), 'mf-pending-shares-'));
      const browser = await createBrowser();
      let server: Awaited<ReturnType<typeof serveDirectory>> | undefined;
      try {
        await buildFixtureTo('blocked-share-host', outDir, {
          name: 'blockedShareHost',
          filename: 'remoteEntry.js',
          shareStrategy,
          exposes: { './about': './about.js' },
          shared: {
            'host-only': { import: false, requiredVersion: false },
            kit: { requiredVersion: '^2.0.0' },
          },
          dts: false,
        });
        server = await serveDirectory(outDir);
        const page = await browser.newPage();
        await page.goto(server.origin);
        await page.waitForFunction(() => '__label' in window, null, { timeout: 15_000 });
        expect(await page.evaluate(() => (window as any).__label)).toBe('kit');
      } finally {
        await browser.close();
        await server?.close();
        await rm(outDir, { recursive: true, force: true });
      }
    },
    60_000
  );
});
