import { resolve } from 'path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { buildFixture, FIXTURES, getBuildOutput } from './helpers/build';
import { createViteConfig } from './helpers/federation';
import { getAllChunkCode } from './helpers/matchers';
import { createWorkspace, writeFiles } from './helpers/workspace';

const CSS_REMOTE_ENTRY_OPTIONS = {
  name: 'cssRemote',
  filename: 'remoteEntry.js',
  exposes: {
    './widget': resolve(FIXTURES, 'css-remote', 'exposed-module.js'),
  },
  bundleAllCSS: true,
  dts: false,
} satisfies Partial<ModuleFederationOptions>;

describe('css remote entry', () => {
  it('embeds CSS injection metadata into the direct remote-entry path', async () => {
    const output = await buildFixture({
      fixture: 'css-remote',
      mfOptions: CSS_REMOTE_ENTRY_OPTIONS,
    });

    const allCode = getAllChunkCode(output);
    expect(allCode).toContain('injectCssAssets');
    expect(allCode).toContain('.css');
    expect(allCode).toContain('./widget');
    // The files that every expose loads are listed once.
    expect(allCode).toMatch(/"\*":\s*\["[^"]+\.css"/);
  });

  it.each([true, false])(
    'gets a new name when only the CSS changes (cssCodeSplit: %s)',
    async (cssCodeSplit) => {
      const { createProject } = await createWorkspace();
      const root = await createProject('remote', {
        files: {
          'main.js': `import './style.css';`,
          'style.css': 'body { color: red }',
          'widget.js': `export const widget = 'widget';`,
        },
      });
      const config = createViteConfig({
        root,
        federation: {
          name: 'remote',
          filename: 'remoteEntry-[hash].js',
          exposes: { './widget': './widget.js' },
          bundleAllCSS: true,
        },
        viteConfig: { build: { cssCodeSplit } },
      });
      const buildRemoteEntry = async () =>
        getBuildOutput(await build(config)).output.find(({ name }) => name === 'remoteEntry')!;

      const before = await buildRemoteEntry();
      const unchanged = await buildRemoteEntry();
      await writeFiles(root, { 'style.css': 'body { color: blue }' });
      const after = await buildRemoteEntry();

      expect(unchanged.fileName).toBe(before.fileName);
      expect(after.fileName).not.toBe(before.fileName);
    }
  );
});
