import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

describe('Vue version-first production hydration', () => {
  it.each(['html', 'entry'] as const)(
    'hydrates shared Vue and vue-router with a configured remote (%s injection)',
    async (hostInitInjectLocation) => {
      const { app, open } = await createFederationTest();
      const remote = await app({
        fixture: 'vue-hydration-remote',
        federation: { name: 'demoRemote', exposes: { './Module': './exposed-module.js' } },
      });
      const host = await app({
        fixture: 'vue-hydration-host',
        nodeModules: 'examples/vite-vite/vite-host/node_modules',
        remotes: { remote },
        federation: {
          name: 'demoHost',
          shareStrategy: 'version-first',
          hostInitInjectLocation,
          shared: {
            vue: { singleton: true, requiredVersion: '^3.5.0' },
            'vue-router': { singleton: true, requiredVersion: '^4.0.0' },
          },
        },
      });

      const { page, pageErrors, consoleErrors, waitFor } = await open(host);
      await waitFor(() => (window as any).__hydrationProbe);
      expect(await page.evaluate(() => (window as any).__hydrationProbe)).toEqual({
        reused: true,
      });
      await page.locator('button').click();
      await expect.poll(() => page.locator('button').textContent()).toBe('count: 1');
      await page.locator('a').click();
      await expect.poll(() => page.locator('p').textContent()).toBe('about page');
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    },
    60_000
  );
});
