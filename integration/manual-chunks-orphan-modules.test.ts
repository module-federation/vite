import { resolve } from 'node:path';
import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { isRollupChunk } from './helpers/assertions';
import { buildFixture, FIXTURES } from './helpers/build';

// Rolldown (Vite 8+) ignores `output.manualChunks`, so only Rollup builds run the user's function.
const runsUserManualChunks = Number(viteVersion.split('.')[0]) < 8;

describe('user manualChunks', () => {
  // A shared entry lookup that meets a package file other than the entry (react/cjs/*) resolves the
  // package's subpaths too, including ones the app never imports (react/jsx-runtime here), and the
  // CommonJS plugin loads each one into the graph without an importer. Rollup crashes rendering
  // such a module if a manual chunk claims it.
  it('builds a vendor chunk next to modules that only shared entry lookups loaded', async () => {
    const output = await buildFixture({
      fixture: 'react-vendor-chunks',
      mfOptions: {
        name: 'reactVendorChunks',
        exposes: { './App': resolve(FIXTURES, 'react-vendor-chunks', 'App.js') },
        shared: { react: { singleton: true }, 'react-dom': { singleton: true } },
      },
      viteConfig: {
        build: {
          rollupOptions: {
            output: {
              manualChunks: (id: string) => (id.includes('node_modules') ? 'vendor' : undefined),
            },
          },
        },
      },
    });

    const chunks = output.output.filter(isRollupChunk);
    expect(chunks.some((chunk) => chunk.isEntry)).toBe(true);
    if (runsUserManualChunks) {
      expect(chunks.map((chunk) => chunk.name)).toContain('vendor');
    }
  });
});
