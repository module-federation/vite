import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTempProject, writeFiles } from '../../utils/__tests__/tempProject';
import { getPackageDetectionCwd, setPackageDetectionCwd } from '../../utils/packageUtils';
import { isSharedPackageRuntimeDependency } from '../pluginProxySharedModule_preBuild';

describe('isSharedPackageRuntimeDependency', () => {
  let root: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = getPackageDetectionCwd();
    // Only subpath exports: the package root cannot be resolved, so it is found
    // through pnpm's node_modules link rather than at its real path.
    root = createTempProject({
      'package.json': { name: 'app', dependencies: { ui: 'workspace:*' } },
      'packages/ui/package.json': {
        name: 'ui',
        exports: { './button': './button.js', './card': './card.js' },
        dependencies: { bridge: 'workspace:*' },
      },
      'packages/ui/button.js': 'export const button = 1;',
      'packages/ui/card.js': "export { bridge } from 'bridge';",
    });
    mkdirSync(path.join(root, 'node_modules'));
    symlinkSync('../packages/ui', path.join(root, 'node_modules/ui'), 'dir');
    setPackageDetectionCwd(root);
  });

  afterEach(() => {
    setPackageDetectionCwd(previousCwd);
  });

  it('scans the entry of a symlinked workspace package instead of its whole manifest (#1565)', () => {
    // `bridge` is declared by the package but imported only by the card entry.
    expect(isSharedPackageRuntimeDependency('ui/button', 'bridge')).toBe(false);
    expect(isSharedPackageRuntimeDependency('ui/card', 'bridge')).toBe(true);
  });

  it('does not scan an installed package that does not declare the dependency', () => {
    writeFiles(root, {
      'node_modules/lib/package.json': { name: 'lib', main: 'index.js' },
      'node_modules/lib/index.js': "import 'app';",
    });
    expect(isSharedPackageRuntimeDependency('lib', 'app')).toBe(false);
  });
});
