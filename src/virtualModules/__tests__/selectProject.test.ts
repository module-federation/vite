import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from 'vite';
import { afterAll, expect, it } from 'vitest';
import { federation } from '../../index';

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
