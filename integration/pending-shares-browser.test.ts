import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

describe('shares init() leaves unseeded', () => {
  it.each(['loaded-first', 'version-first'] as const)(
    'binds a share that only a deep importer reaches before the entry reads it (%s)',
    async (shareStrategy) => {
      const { app, open } = await createFederationTest();
      const host = await app({
        fixture: 'blocked-share-host',
        federation: {
          name: 'blockedShareHost',
          shareStrategy,
          exposes: { './about': './about.js' },
          shared: {
            'host-only': { import: false, requiredVersion: false },
            kit: { requiredVersion: '^2.0.0' },
          },
        },
      });

      const { page, waitFor } = await open(host);
      await waitFor(() => '__label' in window);
      expect(await page.evaluate(() => (window as any).__label)).toBe('kit');
    },
    60_000
  );
});
