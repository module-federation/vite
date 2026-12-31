import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from 'vite';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { federation } from '../../index';
import { createTempProject, pkg } from '../../utils/__tests__/tempProject';
import { buildApp } from '../../utils/__tests__/viteHarness';

const workspace = mkdtempSync(path.join(os.tmpdir(), 'mf-select-project-'));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

function resolveProject(name: string, dependencies: Record<string, string>) {
  const root = path.join(workspace, name);
  mkdirSync(root);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, dependencies }));

  return resolveConfig(
    {
      configFile: false,
      root,
      plugins: [federation({ name, dts: false, shared: { react: {} } })],
    },
    'serve'
  );
}

// Vinext provides React itself, so its projects do not configure it for the optimizer.
it('keeps projects apart whose configs resolve at the same time', async () => {
  const [app, vinextApp] = await Promise.all([
    resolveProject('app', {}),
    resolveProject('vinext-app', { vinext: '1.0.0' }),
  ]);

  expect(app.optimizeDeps.exclude).toContain('react');
  expect(vinextApp.optimizeDeps.exclude ?? []).not.toContain('react');
});

it('builds the same output with a relative and an absolute root', async () => {
  const workspace = createTempProject({
    'app/src/index.html': `<script type="module">import 'kit';</script>`,
    ...pkg(
      'kit',
      { version: '1.0.0', type: 'module', exports: { import: './index.js' } },
      { 'index.js': 'export const answer = 42;' }
    ),
  });
  const cwd = process.cwd();
  onTestFinished(() => process.chdir(cwd));
  process.chdir(path.join(workspace, 'app'));

  // Generated names contain the number of the build, so compare sizes.
  const getChunkSizes = async (root: string) => {
    const output = await buildApp({ federation: { shared: ['kit'] }, vite: { root } });
    return output.flatMap((file) => (file.type === 'chunk' ? file.code.length : []));
  };
  expect(await getChunkSizes('src')).toEqual(await getChunkSizes(path.resolve('src')));
});
