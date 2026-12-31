import { resolve } from 'node:path';
import { version as viteVersion, type BuildOptions, type UserConfig } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { isRollupChunk } from './helpers/assertions';
import { buildFixture, FIXTURES } from './helpers/build';

// Rolldown (Vite 8+) ignores `output.manualChunks`, so only Rollup builds run the user's function.
const viteMajor = Number(viteVersion.split('.')[0]);
const runsUserManualChunks = viteMajor < 8;

const locations: [string, (build: BuildOptions) => UserConfig][] = [
  ['the app', (build) => ({ build })],
  ['the client environment', (build) => ({ environments: { client: { build } } })],
];

describe.each(locations.slice(0, viteMajor < 6 ? 1 : 2))('manualChunks of %s', (_, configure) => {
  // A shared entry lookup that meets a package file other than the entry (react/cjs/*) resolves the
  // package's subpaths too, including ones the app never imports (react/jsx-runtime here), and the
  // CommonJS plugin loads each one into the graph without an importer. Rollup crashes rendering
  // such a module if a manual chunk claims it.
  it('builds a vendor chunk next to modules that only shared entry lookups loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const output = await buildFixture({
      fixture: 'react-vendor-chunks',
      mfOptions: {
        name: 'reactVendorChunks',
        exposes: { './App': resolve(FIXTURES, 'react-vendor-chunks', 'App.js') },
        shared: { react: { singleton: true }, 'react-dom': { singleton: true } },
      },
      viteConfig: configure({
        rollupOptions: {
          output: {
            manualChunks: (id: string) => (id.includes('node_modules') ? 'vendor' : undefined),
          },
        },
      }),
    });

    const chunks = output.output.filter(isRollupChunk);
    expect(chunks.some((chunk) => chunk.isEntry)).toBe(true);
    const names = chunks.map((chunk) => chunk.name);
    const warnings = warn.mock.calls.flat().join('\n');
    if (runsUserManualChunks) expect(names).toContain('vendor');
    else expect(warnings).toContain('Ignoring `output.manualChunks`');
    warn.mockRestore();
  });
});
