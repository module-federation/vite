import { createTempProject, pkg, writeFiles } from './tempProject';
import type { HookContext } from '../viteTypes';
import { mkdirSync, rmSync, symlinkSync } from 'fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePathForImport } from '../buildPaths';
import { withNodePath } from './helpers';
import {
  encodedNameStartsWith,
  findPackageInDependents,
  getInstalledPackageEntry,
  getInstalledPackageJson,
  getPackageExportSpecifiersForFile,
  getPackageNameFromNodeModulePath,
  getSharedCacheDescriptor,
  isFile,
  isPackageExportAvailable,
  isPackageInstalled,
  packageNameDecode,
  packageNameEncode,
  resolveBundlerEntry,
  resolveImportPath,
  resolveModulePath,
  sharedCacheHelperCode,
  supportsCodeSplittingGroupDebugName,
} from '../packageUtils';

describe('packageNameEncode / packageNameDecode', () => {
  it('round-trips a short package name unchanged (no hashing)', () => {
    const encoded = packageNameEncode('@scope/xx-xx.xx');
    expect(encoded).toBe('_mf_0_scope_mf_1_xx_mf_2_xx_mf_3_xx');
    expect(packageNameDecode(encoded)).toBe('@scope/xx-xx.xx');
  });

  it('does not hash a name whose plain encoding lands exactly at the threshold', () => {
    const name = 'a'.repeat(90);
    const encoded = packageNameEncode(name);

    expect(encoded).toBe(name);
    expect(packageNameDecode(encoded)).toBe(name);
  });

  it('hashes a name whose plain encoding is one character past the threshold', () => {
    const name = 'a'.repeat(91);
    const encoded = packageNameEncode(name);

    expect(encoded).not.toBe(name);
    expect(encoded).toMatch(/^a{74}[0-9a-f]{16}$/);
    expect(packageNameDecode(encoded)).toBe(name);
  });

  it('falls back to a readable-prefix + hash id once the plain encoding is overlong', () => {
    const name = `@some-very-long-scope/${'x'.repeat(200)}`;
    const encoded = packageNameEncode(name);

    // Bounded length: prefix (74) + hash (16) = 90, same as the plain threshold.
    expect(encoded.length).toBe(90);
    expect(encoded).toMatch(/^.{74}[0-9a-f]{16}$/);
  });

  it('decodes a hashed id back to the exact original name', () => {
    const name = `@some-very-long-scope/${'y'.repeat(200)}`;
    const encoded = packageNameEncode(name);

    expect(packageNameDecode(encoded)).toBe(name);
  });

  it('produces a deterministic hash for the same overlong name', () => {
    const name = `@some-very-long-scope/${'z'.repeat(200)}`;

    expect(packageNameEncode(name)).toBe(packageNameEncode(name));
  });

  it('produces different hashed ids for different overlong names sharing a prefix', () => {
    const base = `@some-very-long-scope/${'a'.repeat(200)}`;
    const nameA = `${base}-a`;
    const nameB = `${base}-b`;

    expect(packageNameEncode(nameA)).not.toBe(packageNameEncode(nameB));
  });
});

describe('encodedNameStartsWith', () => {
  it('matches the encoding of a name followed by the separator', () => {
    expect(
      encodedNameStartsWith(packageNameEncode('@scope/pkg__sep__1'), '@scope/pkg', '__sep__')
    ).toBe(true);
    expect(
      encodedNameStartsWith(packageNameEncode('@scope/pkg-a__sep__1'), '@scope/pkg', '__sep__')
    ).toBe(false);
  });

  it('matches a hashed name whose readable prefix reaches past the name', () => {
    const name = `@scope/${'p'.repeat(50)}`;
    const encoded = packageNameEncode(`${name}__sep__${'x'.repeat(20)}`);

    expect(encoded).toMatch(/^.{74}[0-9a-f]{16}$/);
    expect(encodedNameStartsWith(encoded, name, '__sep__')).toBe(true);
    expect(encodedNameStartsWith(encoded, `@other/${'p'.repeat(50)}`, '__sep__')).toBe(false);
  });

  it('does not match a hashed name cut inside the name', () => {
    const name = `@scope/${'p'.repeat(80)}`;

    expect(encodedNameStartsWith(packageNameEncode(`${name}-b__sep__1`), name, '__sep__')).toBe(
      false
    );
    expect(encodedNameStartsWith(packageNameEncode(`${name}__sep__1`), name, '__sep__')).toBe(
      false
    );
  });
});

describe('isFile', () => {
  it('only accepts existing files', () => {
    expect(isFile(import.meta.filename)).toBe(true);
    expect(isFile(import.meta.dirname)).toBe(false);
    expect(isFile(path.join(import.meta.dirname, 'missing.ts'))).toBe(false);
    expect(isFile(path.join(import.meta.filename, 'child.ts'))).toBe(false);
    expect(isFile('invalid\0path')).toBe(false);
  });
});

describe('getInstalledPackageJson', () => {
  it('finds packages in pnpm store layout when direct resolution fails', () => {
    const packageName = 'mf-test-scheduler';
    const root = createTempProject({
      'apps/host/package.json': { name: 'host', type: 'module' },
      [`node_modules/.pnpm/${packageName}@0.27.0/node_modules/${packageName}/package.json`]: {
        name: packageName,
        version: '0.27.0',
      },
    });

    const installed = getInstalledPackageJson(packageName, { cwd: path.join(root, 'apps/host') });

    expect(installed?.packageJson.name).toBe(packageName);
    expect(normalizePathForImport(installed?.path || '')).toContain(
      `/node_modules/.pnpm/${packageName}@0.27.0/node_modules/${packageName}/package.json`
    );
  });

  it('reuses one pnpm store index for different package names', () => {
    const root = createTempProject({ 'package.json': { name: 'host' } });
    const writeStorePackage = (name: string, version: string) =>
      writeFiles(root, {
        [`node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}/package.json`]:
          { name, version },
      });
    writeStorePackage('mf-test-index-a', '1.0.0');
    writeStorePackage('@mf-test/index-b', '2.0.0');

    expect(getInstalledPackageJson('mf-test-index-a', { cwd: root })?.packageJson.version).toBe(
      '1.0.0'
    );
    expect(getInstalledPackageJson('@mf-test/index-b', { cwd: root })?.packageJson.version).toBe(
      '2.0.0'
    );

    // Added after the store was indexed, so the cached index does not list it.
    writeStorePackage('mf-test-index-c', '1.0.0');
    expect(getInstalledPackageJson('mf-test-index-c', { cwd: root })).toBeUndefined();
  });

  it('finds a package the pnpm store only links into a store entry', () => {
    const root = createTempProject({
      'package.json': { name: 'host' },
      'packages/linked/package.json': { name: 'mf-test-linked', version: '3.0.0' },
      'packages/scoped-linked/package.json': { name: '@mf-test/linked', version: '3.0.0' },
    });
    const linkTargets = {
      'mf-test-linked': path.join(root, 'packages/linked'),
      '@mf-test/linked': path.join(root, 'packages/scoped-linked'),
    };
    const storeModules = path.join(root, 'node_modules/.pnpm/consumer@1.0.0/node_modules');
    mkdirSync(path.join(storeModules, '@mf-test'), { recursive: true });
    for (const [name, dir] of Object.entries(linkTargets)) {
      symlinkSync(dir, path.join(storeModules, name), 'dir');
    }

    for (const name of Object.keys(linkTargets)) {
      expect(getInstalledPackageJson(name, { cwd: root })?.packageJson.version).toBe('3.0.0');
    }
  });

  it('returns undefined for a Node core module instead of walking up from its bare specifier', () => {
    const root = createTempProject({ 'package.json': { name: 'host' } });

    // `require.resolve('readline')` returns 'readline' itself, not a file path
    expect(getInstalledPackageJson('readline', { cwd: root })).toBeUndefined();
    expect(getInstalledPackageJson('node:readline', { cwd: root })).toBeUndefined();
  });

  it('finds an installed package that shares its name with a Node core module', () => {
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        'util',
        { version: '0.12.5', main: './util.js' },
        { 'util.js': 'module.exports = {};' }
      ),
    });

    // `require.resolve('util')` still prefers the core module, so the lookup must fall back to node_modules
    const installed = getInstalledPackageJson('util', { cwd: root });

    expect(installed?.packageJson.version).toBe('0.12.5');
    expect(normalizePathForImport(installed?.path || '')).toContain(
      `${normalizePathForImport(root)}/node_modules/util/package.json`
    );
  });

  it('caches lookups per (cwd, pkg) instead of re-reading the filesystem every call', () => {
    const packageName = 'mf-test-cache-pkg';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        { version: '1.0.0', main: './index.js' },
        { 'index.js': 'module.exports = {};' }
      ),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    const first = getInstalledPackageJson(packageName, { cwd: root });
    expect(first?.packageJson.name).toBe(packageName);

    // A fresh (uncached) lookup would now fail — the package is gone from
    // disk. If getInstalledPackageJson still returns the earlier result,
    // it served it from the cache instead of re-reading the filesystem.
    rmSync(packageDir, { recursive: true, force: true });

    const second = getInstalledPackageJson(packageName, { cwd: root });
    expect(second).toBe(first);
  });

  it('prefers browser conditional exports for installed package entries', () => {
    const packageName = 'mf-test-browser-conditional';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        {
          exports: {
            '.': {
              worker: {
                import: './dist/server.js',
              },
              browser: {
                import: './dist/browser.js',
              },
              import: './dist/browser.js',
            },
          },
        },
        {
          'dist/server.js': 'export const serverOnly = true;',
          'dist/browser.js': 'export const clientOnly = true;',
        }
      ),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    const entry = getInstalledPackageEntry(packageName, { cwd: root });

    expect(entry).toBe(path.join(packageDir, 'dist/browser.js'));
  });

  it('respects package export key order when multiple conditions are active', () => {
    const packageName = 'mf-test-conditional-key-order';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        {
          exports: {
            '.': {
              browser: './dist/browser.js',
              worker: './dist/worker.js',
              default: './dist/default.js',
            },
          },
        },
        {
          'dist/browser.js': 'export const browserOnly = true;',
          'dist/worker.js': 'export const workerOnly = true;',
          'dist/default.js': 'export const defaultOnly = true;',
        }
      ),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    const entry = getInstalledPackageEntry(packageName, {
      cwd: root,
      conditions: ['worker', 'browser', 'import', 'default'],
    });

    // Conditional exports are matched in package.json key order. Although both
    // worker and browser are active, browser appears first and must win.
    expect(entry).toBe(path.join(packageDir, 'dist/browser.js'));
  });

  it('uses the import entry for default ESM package resolution', () => {
    const packageName = 'mf-test-default-import-condition';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        {
          exports: {
            '.': {
              require: './dist/index.cjs',
              import: './dist/index.js',
              default: './dist/default.js',
            },
          },
        },
        {
          'dist/index.cjs': 'module.exports = {};',
          'dist/index.js': 'export const esmOnly = true;',
          'dist/default.js': 'export const defaultOnly = true;',
        }
      ),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    const entry = getInstalledPackageEntry(packageName, { cwd: root });

    expect(entry).toBe(path.join(packageDir, 'dist/index.js'));
  });

  it('ignores copied package metadata beside the resolved entry', () => {
    const packageName = 'mf-test-copied-package-json';
    const manifest = {
      name: packageName,
      exports: { import: './dist/index.js', require: './dist/index.cjs' },
    };
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, manifest, {
        'dist/package.json': manifest,
        'dist/index.js': 'export const esmOnly = true;',
        'dist/index.cjs': 'module.exports = {};',
      }),
    });

    expect(getInstalledPackageEntry(packageName, { cwd: root })).toBe(
      path.join(root, 'node_modules', packageName, 'dist/index.js')
    );
  });

  it('preserves legacy package subpaths when ESM condition resolution is requested', () => {
    const packageName = 'mf-test-legacy-subpath';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        { main: './index.js' },
        {
          'index.js': 'module.exports = { root: true };',
          'jsx-runtime.js':
            'module.exports = { Fragment: Symbol.for("fragment"), jsx() {}, jsxs() {} };',
        }
      ),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    const entry = getInstalledPackageEntry(`${packageName}/jsx-runtime`, {
      cwd: root,
      conditions: ['browser', 'import', 'module', 'default'],
      resolveSubpathWithRequire: false,
    });

    expect(entry).toBe(path.join(packageDir, 'jsx-runtime.js'));
  });

  it('resolves wildcard subpath exports (e.g. "./components/*")', () => {
    const packageName = 'mf-test-wildcard-ui';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        { exports: { './components/*': './components/*.tsx' } },
        { 'components/button.tsx': 'export const Button = () => null;' }
      ),
    });

    const entry = getInstalledPackageEntry(`${packageName}/components/button`, {
      cwd: root,
      resolveSubpathWithRequire: false,
    });

    expect(normalizePathForImport(entry || '')).toContain('/components/button.tsx');
  });

  it('does not invent an entry for a package root its exports field does not expose', () => {
    const packageName = 'mf-test-subpath-only';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        { exports: { './button': './button.js' } },
        { 'button.js': 'export const Button = () => null;' }
      ),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    expect(
      getInstalledPackageEntry(packageName, { cwd: root, resolveSubpathWithRequire: false })
    ).toBeUndefined();
    expect(
      getInstalledPackageEntry(`${packageName}/button`, {
        cwd: root,
        resolveSubpathWithRequire: false,
      })
    ).toBe(path.join(packageDir, 'button.js'));
  });

  it('falls back to index.js only for a package without an exports field', () => {
    const packageName = 'mf-test-no-exports-index';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, {}, { 'index.js': 'module.exports = {};' }),
    });
    const packageDir = path.join(root, 'node_modules', packageName);

    expect(getInstalledPackageEntry(packageName, { cwd: root })).toBe(
      path.join(packageDir, 'index.js')
    );
  });

  it('substitutes the wildcard into conditional exports targets', () => {
    const packageName = 'mf-test-wildcard-conditions';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        {
          exports: {
            './features/*': { import: './esm/*.js', require: './cjs/*.cjs' },
          },
        },
        { 'esm/button.js': 'export const Button = () => null;' }
      ),
    });

    const entry = getInstalledPackageEntry(`${packageName}/features/button`, {
      cwd: root,
      resolveSubpathWithRequire: false,
    });

    expect(normalizePathForImport(entry || '')).toContain('/esm/button.js');
  });

  it('substitutes the wildcard into fallback-array exports targets', () => {
    const packageName = 'mf-test-wildcard-array';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        { exports: { './features/*': ['./esm/*.js', './fallback/*.js'] } },
        { 'esm/button.js': 'export const Button = () => null;' }
      ),
    });

    const entry = getInstalledPackageEntry(`${packageName}/features/button`, {
      cwd: root,
      resolveSubpathWithRequire: false,
    });

    expect(normalizePathForImport(entry || '')).toContain('/esm/button.js');
  });

  describe('exports targets without a file extension (resolved the way Vite resolves them)', () => {
    const setup = (name: string) => {
      const root = createTempProject({
        'package.json': { name: 'host' },
        ...pkg(
          name,
          { exports: { './*': { source: './src/*', default: './dist/*.js' } } },
          {
            'src/a.ts': 'export const a = 1;',
            'src/ui/b.tsx': 'export const b = 1;',
            'src/dir/index.ts': 'export const d = 1;',
            'src/s.css': '.x {}',
          }
        ),
      });
      const packageDir = path.join(root, 'node_modules', name);
      return { hostDir: root, packageDir };
    };
    const resolve = (specifier: string, hostDir: string) =>
      getInstalledPackageEntry(specifier, {
        cwd: hostDir,
        conditions: ['source', 'browser', 'import', 'module', 'default'],
        resolveSubpathWithRequire: false,
      });

    it('adds a file extension to a wildcard target that names no file', () => {
      const name = 'mf-test-extensionless-ext';
      const { hostDir, packageDir } = setup(name);
      expect(resolve(`${name}/a`, hostDir)).toBe(path.join(packageDir, 'src/a.ts'));
      expect(resolve(`${name}/ui/b`, hostDir)).toBe(path.join(packageDir, 'src/ui/b.tsx'));
    });

    it('resolves a target that names a directory to its index file', () => {
      const name = 'mf-test-extensionless-index';
      const { hostDir, packageDir } = setup(name);
      expect(resolve(`${name}/dir`, hostDir)).toBe(path.join(packageDir, 'src/dir/index.ts'));
    });

    it('keeps a target that already names an existing file', () => {
      const name = 'mf-test-extensionless-exact';
      const { hostDir, packageDir } = setup(name);
      expect(resolve(`${name}/s.css`, hostDir)).toBe(path.join(packageDir, 'src/s.css'));
      expect(resolve(`${name}/a.ts`, hostDir)).toBe(path.join(packageDir, 'src/a.ts'));
    });

    it('tries the extensions it is given, in their order', () => {
      const name = 'mf-test-extensionless-custom';
      const { hostDir, packageDir } = setup(name);
      writeFiles(packageDir, { 'src/a.js': 'export const fromJs = 1;' });
      const resolveWith = (extensions?: string[]) =>
        getInstalledPackageEntry(`${name}/a`, {
          cwd: hostDir,
          conditions: ['source', 'default'],
          resolveExtensions: extensions,
          resolveSubpathWithRequire: false,
        });

      // Vite's default order has .js before .ts.
      expect(resolveWith(undefined)).toBe(path.join(packageDir, 'src/a.js'));
      expect(resolveWith(['.ts', '.js'])).toBe(path.join(packageDir, 'src/a.ts'));
      // A list without the file's extension finds nothing, as in Vite.
      expect(resolveWith(['.jsx'])).toBe(path.join(packageDir, 'src/a'));
    });

    it('returns the target unchanged when no file matches it', () => {
      const name = 'mf-test-extensionless-missing';
      const { hostDir, packageDir } = setup(name);
      expect(resolve(`${name}/missing`, hostDir)).toBe(path.join(packageDir, 'src/missing'));
    });
  });

  it('prefers the most specific (longest-prefix) wildcard pattern', () => {
    const packageName = 'mf-test-wildcard-specificity';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        {
          exports: {
            './*': './src/*.js',
            './components/*': './components/*.tsx',
          },
        },
        { 'components/card.tsx': 'export const Card = () => null;' }
      ),
    });

    const entry = getInstalledPackageEntry(`${packageName}/components/card`, {
      cwd: root,
      resolveSubpathWithRequire: false,
    });

    expect(normalizePathForImport(entry || '')).toContain('/components/card.tsx');
  });

  it('breaks ties between equal-length wildcard bases by longest key', () => {
    const packageName = 'mf-test-wildcard-tiebreak';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(
        packageName,
        {
          exports: {
            './*': './src/*.js',
            './*.js': './min/*.js',
          },
        },
        { 'min/button.js': 'export const Button = () => null;' }
      ),
    });

    const entry = getInstalledPackageEntry(`${packageName}/button.js`, {
      cwd: root,
      resolveSubpathWithRequire: false,
    });

    expect(normalizePathForImport(entry || '')).toContain('/min/button.js');
  });
});

describe('getInstalledPackageJson through dependents', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Nested installs keep `mf-test-shared` out of the project's own node_modules,
  // so only the dependents lookup can find it.
  function createProject(manifest: Record<string, unknown>) {
    const root = createTempProject({ 'package.json': { name: 'host', ...manifest } });
    const writePackage = (dir: string, packageJson: Record<string, unknown>) =>
      writeFiles(root, { [`${dir}/package.json`]: packageJson });
    const installShared = (parentDir: string, version: string) =>
      writePackage(`${parentDir}/node_modules/mf-test-shared`, { name: 'mf-test-shared', version });
    return { root, writePackage, installShared };
  }

  function createProjectWithTwoDependents(versionA: string, versionB: string) {
    const project = createProject({ dependencies: { 'mf-test-a': '1.0.0', 'mf-test-b': '1.0.0' } });
    for (const [parent, version] of [
      ['mf-test-a', versionA],
      ['mf-test-b', versionB],
    ]) {
      project.writePackage(`node_modules/${parent}`, {
        name: parent,
        dependencies: { 'mf-test-shared': version },
      });
      project.installShared(`node_modules/${parent}`, version);
    }
    return project.root;
  }

  it('finds the copy under a dependent it cannot require, instead of a stale store copy', () => {
    const { root, writePackage, installShared } = createProject({
      dependencies: { 'mf-test-esm-parent': '1.0.0' },
    });
    writePackage('node_modules/mf-test-esm-parent', {
      name: 'mf-test-esm-parent',
      exports: { '.': { import: './index.js' } },
      dependencies: { 'mf-test-shared': '2.0.0' },
    });
    installShared('node_modules/mf-test-esm-parent', '2.0.0');
    // The store scan that runs when the walk finds nothing lists this copy.
    installShared('node_modules/.pnpm/mf-test-shared@1.0.0', '1.0.0');

    expect(getInstalledPackageJson('mf-test-shared', { cwd: root })?.packageJson.version).toBe(
      '2.0.0'
    );
  });

  it('prefers a runtime dependency path over a closer devDependency', () => {
    const { root, writePackage, installShared } = createProject({
      dependencies: { 'mf-test-wrapper': '1.0.0' },
      devDependencies: { 'mf-test-tool': '1.0.0' },
    });
    writePackage('node_modules/mf-test-wrapper', {
      name: 'mf-test-wrapper',
      dependencies: { 'mf-test-parent': '1.0.0' },
    });
    writePackage('node_modules/mf-test-parent', {
      name: 'mf-test-parent',
      dependencies: { 'mf-test-shared': '2.0.0' },
    });
    installShared('node_modules/mf-test-parent', '2.0.0');
    writePackage('node_modules/mf-test-tool', {
      name: 'mf-test-tool',
      dependencies: { 'mf-test-shared': '1.0.0' },
    });
    installShared('node_modules/mf-test-tool', '1.0.0');

    expect(getInstalledPackageJson('mf-test-shared', { cwd: root })?.packageJson.version).toBe(
      '2.0.0'
    );
  });

  it('reports the dependency chain to the dependent that installs the copy', () => {
    const { root, writePackage, installShared } = createProject({
      dependencies: { 'mf-test-wrapper': '1.0.0' },
    });
    writePackage('node_modules/mf-test-wrapper', {
      name: 'mf-test-wrapper',
      dependencies: { 'mf-test-parent': '1.0.0' },
    });
    writePackage('node_modules/mf-test-parent', {
      name: 'mf-test-parent',
      dependencies: { 'mf-test-shared': '2.0.0' },
    });
    installShared('node_modules/mf-test-parent', '2.0.0');

    expect(findPackageInDependents('mf-test-shared', root)).toMatchObject({
      chain: ['mf-test-wrapper', 'mf-test-parent'],
      dependentDir: path.join(root, 'node_modules/mf-test-parent'),
    });
  });

  it('terminates on a dependency cycle', () => {
    const { root, writePackage } = createProject({ dependencies: { 'mf-test-a': '1.0.0' } });
    writePackage('node_modules/mf-test-a', {
      name: 'mf-test-a',
      dependencies: { 'mf-test-b': '1.0.0' },
    });
    writePackage('node_modules/mf-test-b', {
      name: 'mf-test-b',
      peerDependencies: { 'mf-test-a': '1.0.0' },
    });

    expect(getInstalledPackageJson('mf-test-shared', { cwd: root })).toBeUndefined();
  });

  it('warns once when the closest dependents install different versions', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = createProjectWithTwoDependents('1.0.0', '2.0.0');

    expect(getInstalledPackageJson('mf-test-shared', { cwd: root })?.packageJson.version).toBe(
      '1.0.0'
    );
    getInstalledPackageJson('mf-test-shared/subpath', { cwd: root });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0].join(' ')).toContain('1.0.0 (via mf-test-a), 2.0.0 (via mf-test-b)');
  });

  it('does not warn when the closest dependents install the same version', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = createProjectWithTwoDependents('1.0.0', '1.0.0');

    expect(getInstalledPackageJson('mf-test-shared', { cwd: root })?.packageJson.version).toBe(
      '1.0.0'
    );
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('resolveBundlerEntry', () => {
  const files = { 'es.js': '', 'src.js': '', 'cjs.js': '' };

  it.each([
    { name: 'an import condition', manifest: { exports: { import: './es.js' } }, entry: 'es.js' },
    { name: 'a module field', manifest: { module: 'es.js' }, entry: 'es.js' },
    { name: 'a module field without extension', manifest: { module: './es' }, entry: 'es.js' },
    { name: 'main next to module', manifest: { main: 'cjs.js', module: 'es.js' }, entry: 'cjs.js' },
    {
      name: 'a given condition',
      manifest: { exports: { source: './src.js', import: './es.js' } },
      conditions: ['source', 'import'],
      entry: 'src.js',
    },
    {
      name: 'a subpath with an import condition',
      specifier: 'kit/text',
      manifest: { exports: { './*': { import: './es.js' } } },
      entry: 'es.js',
    },
    {
      name: 'a subpath that is not exported',
      specifier: 'kit/text',
      manifest: { exports: { '.': { import: './es.js' } } },
    },
    {
      name: 'a missing subpath next to a module field',
      specifier: 'kit/text',
      manifest: { module: 'es.js' },
    },
    { name: 'a missing file', manifest: { exports: { import: './missing.js' } } },
  ])('resolves $name to $entry', ({ specifier = 'kit', manifest, conditions, entry }) => {
    const root = createTempProject(pkg('kit', manifest, files));

    expect(resolveBundlerEntry(specifier, root, conditions)).toBe(
      entry && path.join(root, 'node_modules/kit', entry)
    );
  });

  it('does not find a package that only a dependency installs', () => {
    const root = createTempProject({
      'package.json': { dependencies: { ui: '1.0.0' } },
      ...pkg(
        'ui',
        { dependencies: { kit: '1.0.0' } },
        pkg('kit', { exports: { import: './es.js' } }, files)
      ),
    });

    expect(resolveBundlerEntry('kit', root)).toBeUndefined();
  });
});

describe('isPackageExportAvailable', () => {
  it('accepts a bare import that has a "." export', () => {
    const packageName = 'mf-test-bare';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { exports: { '.': './dist/index.js' } }),
    });

    expect(isPackageExportAvailable(packageName, { cwd: root })).toBe(true);
  });

  it('accepts a subpath whose export is a wildcard', () => {
    const packageName = 'mf-test-subpath';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { exports: { './*': './dist/*.js' } }),
    });

    expect(isPackageExportAvailable(`${packageName}/some`, { cwd: root })).toBe(true);
    expect(isPackageExportAvailable(`${packageName}/some/other`, { cwd: root })).toBe(true);
  });

  it.each([
    [{ '.': { browser: null, default: './server.js' } }, ['browser', 'import', 'default'], false],
    [{ '.': { browser: null, default: './server.js' } }, ['node', 'import', 'default'], true],
    [
      { '.': { import: { browser: null }, default: './index.cjs' } },
      ['browser', 'import', 'default'],
      false,
    ],
    [{ '.': [null, './index.js'] }, ['browser', 'import', 'default'], true],
  ])(
    'lets a null target in %j decide for conditions %j, as Node does',
    (exportsField, conditions, available) => {
      const packageName = 'mf-test-null-target';
      const root = createTempProject({
        'package.json': { name: 'host' },
        ...pkg(packageName, { exports: exportsField }),
      });

      expect(isPackageExportAvailable(packageName, { cwd: root, conditions })).toBe(available);
    }
  );

  it('rejects a package root that only publishes subpaths (no "." export)', () => {
    const packageName = 'mf-test-no-root-export';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { exports: { './*': './dist/*.js' } }),
    });

    expect(isPackageExportAvailable(packageName, { cwd: root })).toBe(false);
    expect(isPackageExportAvailable(`${packageName}/button`, { cwd: root })).toBe(true);
  });

  it('rejects a two-segment subpath prefix whose export is wildcard-only (no bare match)', () => {
    // e.g. shared config key "@scope/pkg/provider/" with exports "./provider/*" but no "./provider".
    const packageName = 'mf-test-nested-prefix';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { exports: { './provider/*': './dist/provider/*.js' } }),
    });

    expect(isPackageExportAvailable(`${packageName}/provider`, { cwd: root })).toBe(false);
    expect(isPackageExportAvailable(`${packageName}/provider/index`, { cwd: root })).toBe(true);
  });

  it('accepts the root of a legacy package (no "exports" field)', () => {
    const packageName = 'mf-test-legacy-root';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { main: './index.js' }),
    });

    expect(isPackageExportAvailable(packageName, { cwd: root })).toBe(true);
  });

  it('accepts a subpath of a legacy package (no "exports" field to confirm it)', () => {
    const packageName = 'mf-test-legacy-subpath';
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { main: './index.js' }),
    });

    expect(isPackageExportAvailable(`${packageName}/components`, { cwd: root })).toBe(true);
  });

  it('stays lenient for a package that is not installed (Vite may still resolve it)', () => {
    const root = createTempProject({ 'package.json': { name: 'host' } });

    expect(isPackageExportAvailable('mf-test-does-not-exist', { cwd: root })).toBe(true);
  });
});

describe('getPackageExportSpecifiersForFile', () => {
  function installPackage(packageName: string, exports: unknown): string {
    const root = createTempProject({
      'package.json': { name: 'host' },
      ...pkg(packageName, { exports }),
    });

    return root;
  }

  it('reverses a directory-remapping wildcard to the specifiers the package publishes', () => {
    // The file lives at dist/button.js but is only importable as "pkg/button.js" or "pkg/button".
    // A specifier rebuilt from the path would be "pkg/dist/button.js", which resolves to
    // ./dist/dist/button.js — a file the package never exports.
    const packageName = 'mf-test-reverse-remap';
    const hostDir = installPackage(packageName, {
      './*.js': { import: './dist/*.js' },
      './*': { import: './dist/*.js' },
    });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/button.js', { cwd: hostDir })
    ).toEqual([`${packageName}/button.js`, `${packageName}/button`]);
  });

  it('orders aliases by the precedence used when resolving forwards', () => {
    // A caller taking the first match must pick the same specifier in every container, so the
    // longer pattern key wins the tie exactly as matchExportsSubpath breaks it.
    const packageName = 'mf-test-order';
    const hostDir = installPackage(packageName, {
      './*': './dist/*.js',
      './nested/*.js': './dist/nested/*.js',
      './nested/*': './dist/nested/*.js',
    });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/nested/thing.js', { cwd: hostDir })
    ).toEqual([`${packageName}/nested/thing.js`, `${packageName}/nested/thing`]);
  });

  it('prefers an exact key over a pattern that reaches the file under another name', () => {
    const packageName = 'mf-test-exact-first';
    const hostDir = installPackage(packageName, {
      './alias': './dist/button.js',
      './*.js': './dist/*.js',
    });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/button.js', { cwd: hostDir })
    ).toEqual([`${packageName}/alias`, `${packageName}/button.js`]);
  });

  it('collapses keys that publish the file under the same specifier', () => {
    const packageName = 'mf-test-dedupe';
    const hostDir = installPackage(packageName, {
      './button': './dist/button.js',
      './*': './dist/*.js',
    });

    // Substituting `./*` yields `./button` as well, so there is only one specifier here.
    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/button.js', { cwd: hostDir })
    ).toEqual([`${packageName}/button`]);
  });

  it('maps a file the package exports at its own path', () => {
    const packageName = 'mf-test-flat-reverse';
    const hostDir = installPackage(packageName, {
      './decorators.js': { import: './decorators.js' },
    });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'decorators.js', { cwd: hostDir })
    ).toEqual([`${packageName}/decorators.js`]);
  });

  it('maps the package root when an export points at the file', () => {
    const packageName = 'mf-test-root-reverse';
    const hostDir = installPackage(packageName, { '.': './dist/index.js' });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/index.js', { cwd: hostDir })
    ).toEqual([packageName]);
  });

  it('maps the root through exports that only carry conditions', () => {
    const packageName = 'mf-test-conditions-only';
    const hostDir = installPackage(packageName, {
      import: './dist/index.js',
      require: './dist/index.cjs',
    });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/index.js', { cwd: hostDir })
    ).toEqual([packageName]);
  });

  it('honours the requested conditions', () => {
    const packageName = 'mf-test-conditions';
    const hostDir = installPackage(packageName, {
      './*': { browser: './browser/*.js', import: './dist/*.js' },
    });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'browser/button.js', {
        cwd: hostDir,
        conditions: ['browser', 'import'],
      })
    ).toEqual([`${packageName}/button`]);
    // Without the browser condition the browser build is not what the specifier resolves to.
    expect(
      getPackageExportSpecifiersForFile(packageName, 'browser/button.js', {
        cwd: hostDir,
        conditions: ['import'],
      })
    ).toEqual([]);
  });

  it('takes the first usable target from an array', () => {
    const packageName = 'mf-test-array';
    const hostDir = installPackage(packageName, { './*': [{ import: './dist/*.js' }] });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/button.js', { cwd: hostDir })
    ).toEqual([`${packageName}/button`]);
  });

  it('publishes nothing for a subpath an explicit null blocks', () => {
    const packageName = 'mf-test-null-blocked';
    const hostDir = installPackage(packageName, {
      './*.styles.js': null,
      './*.styles': null,
      './*.js': './dist/*.js',
      './*': './dist/*.js',
    });

    // The broad patterns appear to reach it, but the narrower null keys win when resolving
    // forwards, so the package does not publish this file at all.
    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/menu.styles.js', { cwd: hostDir })
    ).toEqual([]);
    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/menu.js', { cwd: hostDir })
    ).toEqual([`${packageName}/menu.js`, `${packageName}/menu`]);
  });

  it('publishes nothing for a package internal that exports never name', () => {
    const packageName = 'mf-test-internal';
    const hostDir = installPackage(packageName, { '.': './dist/index.js' });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/chunk-RANDOM.js', { cwd: hostDir })
    ).toEqual([]);
  });

  it('treats the path as the specifier when the package has no exports', () => {
    const packageName = 'mf-test-no-exports';
    const hostDir = installPackage(packageName, undefined);

    expect(
      getPackageExportSpecifiersForFile(packageName, 'lib/thing.js', { cwd: hostDir })
    ).toEqual([`${packageName}/lib/thing.js`]);
  });

  it('maps a scoped package without losing the scope', () => {
    const packageName = '@mf-test/scoped';
    const hostDir = installPackage(packageName, { './*.js': './dist/*.js' });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/button.js', { cwd: hostDir })
    ).toEqual([`${packageName}/button.js`]);
  });

  it('ignores a pattern whose target has no wildcard to reverse', () => {
    const packageName = 'mf-test-static-target';
    const hostDir = installPackage(packageName, { './*': './dist/index.js' });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'dist/index.js', { cwd: hostDir })
    ).toEqual([]);
  });

  it('handles an identity wildcard', () => {
    const packageName = 'mf-test-identity-reverse';
    const hostDir = installPackage(packageName, { './*': './*' });

    expect(
      getPackageExportSpecifiersForFile(packageName, 'nested/thing.js', { cwd: hostDir })
    ).toEqual([`${packageName}/nested/thing.js`]);
  });
});

describe('isPackageInstalled', () => {
  it('reports an installed package and its subpaths', () => {
    const packageName = 'mf-test-installed';
    const root = createTempProject({ 'package.json': { name: 'host' }, ...pkg(packageName) });

    expect(isPackageInstalled(packageName, { cwd: root })).toBe(true);
    expect(isPackageInstalled(`${packageName}/button`, { cwd: root })).toBe(true);
  });

  it('rejects a package that is not installed', () => {
    const root = createTempProject({ 'package.json': { name: 'host' } });

    expect(isPackageInstalled('mf-test-does-not-exist', { cwd: root })).toBe(false);
  });
});

describe('resolveImportPath', () => {
  it('returns an existing package export path', () => {
    expect(resolveImportPath('@module-federation/runtime')).toContain('@module-federation');
  });

  it('throws for exported paths that do not exist on disk', () => {
    const missing = path.join(tmpdir(), `mf-vite-missing-${Date.now()}.js`);
    expect(() => resolveImportPath(pathToFileURL(missing).href)).toThrow(/Cannot find module/);
  });
});

describe('resolveModulePath', () => {
  function createProject() {
    const root = createTempProject();
    const writePackage = (dir: string, name: string) =>
      writeFiles(root, {
        [`${dir}/package.json`]: { name, exports: { '.': './index.js', './sub': './index.js' } },
        [`${dir}/index.js`]: '',
      });
    writePackage('apps/host', 'host');
    writePackage('node_modules/@mf-test/hoisted', '@mf-test/hoisted');
    writePackage('global/mf-test-global', 'mf-test-global');
    return { root, from: path.join(root, 'apps/host/package.json') };
  }

  it('resolves what the node_modules lookup reaches, plus relative paths and core modules', () => {
    const { root, from } = createProject();
    const hoistedEntry = path.join(root, 'node_modules/@mf-test/hoisted/index.js');

    expect(resolveModulePath('@mf-test/hoisted', from)).toBe(hoistedEntry);
    expect(resolveModulePath('@mf-test/hoisted/sub', from)).toBe(hoistedEntry);
    expect(resolveModulePath('./index.js', from)).toBe(path.join(root, 'apps/host/index.js'));
    expect(resolveModulePath('node:fs', from)).toBe('node:fs');
  });

  it('resolves a package importing itself through its exports (#1565)', () => {
    const { root, from } = createProject();

    expect(resolveModulePath('host/sub', from)).toBe(path.join(root, 'apps/host/index.js'));
  });

  it('rejects a package that only NODE_PATH reaches', async () => {
    const { root, from } = createProject();

    await withNodePath(path.join(root, 'global'), () => {
      // Node itself finds the package through NODE_PATH.
      expect(createRequire(from).resolve('mf-test-global')).toBe(
        path.join(root, 'global/mf-test-global/index.js')
      );
      expect(() => resolveModulePath('mf-test-global', from)).toThrow(
        expect.objectContaining({ code: 'MODULE_NOT_FOUND' })
      );
    });
  });
});

describe('getPackageNameFromNodeModulePath', () => {
  it('extracts unscoped and scoped package names', () => {
    expect(getPackageNameFromNodeModulePath('/repo/node_modules/vue/dist/vue.js')).toBe('vue');
    expect(getPackageNameFromNodeModulePath('/repo/node_modules/@scope/pkg/dist/index.js')).toBe(
      '@scope/pkg'
    );
  });

  it('returns undefined for non-node_modules paths', () => {
    expect(getPackageNameFromNodeModulePath('/repo/vendor/vue.js')).toBeUndefined();
  });
});

describe('getSharedCacheDescriptor', () => {
  it('prefixes singleton shared cache keys with share scope', () => {
    expect(
      getSharedCacheDescriptor('react', {
        scope: 'react-18',
        version: '18.3.1',
        shareConfig: { singleton: true },
      } as any).canonical
    ).toBe('react-18:react');
  });

  it('prefixes versioned shared cache keys with share scope', () => {
    expect(
      getSharedCacheDescriptor('react', {
        scope: 'react-19',
        version: '19.2.4',
        shareConfig: { singleton: false },
      } as any).canonical
    ).toBe('react-19:react@19.2.4');
  });

  it('falls back to default scope when scope is missing', () => {
    expect(
      getSharedCacheDescriptor('vue', {
        version: '3.5.0',
        shareConfig: { singleton: true },
      } as any).canonical
    ).toBe('default:vue');
  });

  it('exposes a compatibility alias for default-scope singleton keys', () => {
    expect(
      getSharedCacheDescriptor('react', {
        scope: 'default',
        version: '19.2.7',
        shareConfig: { singleton: true },
      } as any)
    ).toEqual({
      canonical: 'default:react',
      aliases: ['react'],
    });
  });

  it('uses shareKey for aliased shared cache descriptors', () => {
    expect(
      getSharedCacheDescriptor('my-alias', {
        name: 'my-alias',
        scope: 'default',
        version: '19.2.7',
        shareConfig: { singleton: true, shareKey: 'react' },
      } as any)
    ).toEqual({
      canonical: 'default:react',
      aliases: ['react'],
    });
  });

  it('keeps the configured property as the default runtime key when request is aliased', () => {
    expect(
      getSharedCacheDescriptor('react', {
        name: 'my-alias',
        scope: 'default',
        version: '19.2.7',
        shareConfig: { singleton: true, request: 'react' },
      } as any)
    ).toEqual({
      canonical: 'default:my-alias',
      aliases: ['my-alias'],
    });
  });

  it('applies a prefix shareKey to concrete subpath cache descriptors', () => {
    expect(
      getSharedCacheDescriptor('lodash/debounce', {
        name: 'my-lodash/',
        scope: 'default',
        version: '4.17.21',
        shareConfig: {
          singleton: false,
          request: 'lodash/',
          shareKey: 'shared/',
        },
      } as any)
    ).toEqual({
      canonical: 'default:shared/debounce@4.17.21',
      aliases: ['shared/debounce@4.17.21'],
    });
  });

  it('does not expose a compatibility alias for custom share scopes', () => {
    expect(
      getSharedCacheDescriptor('react', {
        scope: 'react-19',
        version: '19.2.7',
        shareConfig: { singleton: true },
      } as any)
    ).toEqual({
      canonical: 'react-19:react',
    });
  });

  it('promotes default-scope alias cache reads to the canonical key', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return { read: __mfReadSharedCache, write: __mfWriteSharedCache };`
    )() as {
      read: (
        cache: Record<string, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      write: (
        cache: Record<string, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown
      ) => void;
    };
    const cache = { react: { marker: 'aliased-react' } };

    expect(
      runtime.read(cache, {
        canonical: 'default:react',
        aliases: ['react'],
      })
    ).toBe(cache.react);
    expect(cache).toHaveProperty('default:react', cache.react);
  });

  it('writes default-scope cache values to the canonical and alias keys', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return { read: __mfReadSharedCache, write: __mfWriteSharedCache };`
    )() as {
      read: (
        cache: Record<string, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      write: (
        cache: Record<string, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown
      ) => void;
    };
    const cache: Record<string, unknown> = {};
    const react = { marker: 'host-react' };

    runtime.write(
      cache,
      {
        canonical: 'default:react',
        aliases: ['react'],
      },
      react
    );

    expect(cache['default:react']).toBe(react);
    expect(cache.react).toBe(react);
  });

  it('treats reserved aliases as own properties without reading or mutating prototypes', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return { read: __mfReadSharedCache, write: __mfWriteSharedCache };`
    )() as {
      read: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown
      ) => unknown;
    };
    const cache: Record<PropertyKey, unknown> = {};
    const originalPrototype = Object.getPrototypeOf(cache);

    expect(
      runtime.read(cache, {
        canonical: 'default:constructor',
        aliases: ['constructor'],
      })
    ).toBeUndefined();
    expect(
      runtime.read(cache, {
        canonical: 'default:__proto__',
        aliases: ['__proto__'],
      })
    ).toBeUndefined();

    const constructorValue = { marker: 'constructor-share' };
    runtime.write(
      cache,
      {
        canonical: 'default:constructor',
        aliases: ['constructor'],
      },
      constructorValue
    );
    expect(Object.hasOwn(cache, 'constructor')).toBe(true);
    expect(cache.constructor).toBe(constructorValue);
    expect(Object.getPrototypeOf(cache)).toBe(originalPrototype);

    const protoValue = { marker: 'proto-share' };
    runtime.write(
      cache,
      {
        canonical: 'default:__proto__',
        aliases: ['__proto__'],
      },
      protoValue
    );
    expect(Object.hasOwn(cache, '__proto__')).toBe(true);
    expect(cache.__proto__).toBe(protoValue);
    expect(Object.getPrototypeOf(cache)).toBe(originalPrototype);
  });

  it('synchronizes aliases and notifies canonical subscribers when cache values change', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        subscribe: __mfSubscribeSharedCache,
        write: __mfWriteSharedCache
      };`
    )() as {
      subscribe: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        listener: (value: unknown) => void
      ) => void;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown
      ) => unknown;
    };
    const localReact = { marker: 'local-react' };
    const hostReact = { marker: 'host-react' };
    const cache: Record<PropertyKey, unknown> = {
      'default:react': localReact,
      react: localReact,
    };
    const descriptor = {
      canonical: 'default:react',
      aliases: ['react'],
    };
    const listener = vi.fn();

    runtime.subscribe(cache, descriptor, listener);
    expect(runtime.write(cache, descriptor, hostReact)).toBe(hostReact);

    expect(cache['default:react']).toBe(hostReact);
    expect(cache.react).toBe(hostReact);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(hostReact);
  });

  it('compares shared module identity without undefined-field false positives', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return { isSame: __mfIsSameSharedModule };`
    )() as {
      isSame: (current: unknown, next: unknown) => boolean;
    };

    const sharedInternals = { dispatcher: null };
    const sharedHook = () => [];
    const otherHook = () => [];
    const sharedDispatcher = {};

    // Same module object
    const sameObject = { marker: 'react' };
    expect(runtime.isSame(sameObject, sameObject)).toBe(true);

    // Different wrappers around the same internals
    expect(
      runtime.isSame({ __TEST_INTERNALS: sharedInternals }, { __TEST_INTERNALS: sharedInternals })
    ).toBe(true);

    // Different internals, both dispatchers null/absent
    expect(
      runtime.isSame(
        { __TEST_INTERNALS: { dispatcher: null } },
        { __TEST_INTERNALS: { dispatcher: null } }
      )
    ).toBe(false);

    // Different internals sharing a dispatcher object must not count as same
    expect(
      runtime.isSame(
        { __TEST_INTERNALS: { dispatcher: sharedDispatcher } },
        { __TEST_INTERNALS: { dispatcher: sharedDispatcher } }
      )
    ).toBe(false);

    // Different hook functions, no internals
    expect(runtime.isSame({ useState: sharedHook }, { useState: otherHook })).toBe(false);

    // Same hook function, no internals
    expect(runtime.isSame({ useState: sharedHook }, { useState: sharedHook })).toBe(true);

    // Internals on one side, hook-only on the other
    expect(runtime.isSame({ __TEST_INTERNALS: sharedInternals }, { useState: sharedHook })).toBe(
      false
    );
  });

  it('does not notify or replace wrappers that share the same React internals', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        subscribe: __mfSubscribeSharedCache,
        readOwner: __mfReadSharedCacheOwner,
        write: __mfWriteSharedCache
      };`
    )() as {
      subscribe: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        listener: (value: unknown) => void
      ) => void;
      readOwner: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown,
        owner?: string
      ) => unknown;
    };
    const internals = { dispatcher: null };
    const useState = () => [];
    const currentReact = { __TEST_INTERNALS: internals, useState };
    const sameReact = { __TEST_INTERNALS: internals, useState };
    const descriptor = { canonical: 'default:react', aliases: ['react'] };
    const cache: Record<PropertyKey, unknown> = {};
    const listener = vi.fn();

    runtime.write(cache, descriptor, currentReact, 'host');
    runtime.subscribe(cache, descriptor, listener);
    runtime.write(cache, descriptor, sameReact, 'remote');

    expect(cache[descriptor.canonical]).toBe(currentReact);
    expect(runtime.readOwner(cache, descriptor)).toBe('host');
    expect(listener).not.toHaveBeenCalled();
  });

  it('notifies and replaces the cache when shared module identity differs', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        subscribe: __mfSubscribeSharedCache,
        readOwner: __mfReadSharedCacheOwner,
        write: __mfWriteSharedCache
      };`
    )() as {
      subscribe: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        listener: (value: unknown) => void
      ) => void;
      readOwner: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown,
        owner?: string
      ) => unknown;
    };
    const sharedDispatcher = {};
    const currentReact = {
      __TEST_INTERNALS: { dispatcher: sharedDispatcher },
      useState: () => [],
    };
    const nextReact = {
      __TEST_INTERNALS: { dispatcher: sharedDispatcher },
      useState: () => [],
    };
    const descriptor = { canonical: 'default:react', aliases: ['react'] };
    const cache: Record<PropertyKey, unknown> = {};
    const listener = vi.fn();

    runtime.write(cache, descriptor, currentReact, 'host');
    runtime.subscribe(cache, descriptor, listener);
    runtime.write(cache, descriptor, nextReact, 'remote');

    expect(cache[descriptor.canonical]).toBe(nextReact);
    expect(cache.react).toBe(nextReact);
    expect(runtime.readOwner(cache, descriptor)).toBe('remote');
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(nextReact);
  });

  it('sets, overwrites, and clears shared cache ownership', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        readOwner: __mfReadSharedCacheOwner,
        write: __mfWriteSharedCache
      };`
    )() as {
      readOwner: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown,
        owner?: string
      ) => unknown;
    };
    const cache: Record<PropertyKey, unknown> = {};
    const descriptor = {
      canonical: 'default:react',
      aliases: ['react'],
    };
    const provisionalReact = { marker: 'remote-react' };
    const hostReact = { marker: 'host-react' };
    const unownedReact = { marker: 'unowned-react' };

    runtime.write(cache, descriptor, provisionalReact, 'remote');
    expect(runtime.readOwner(cache, descriptor)).toBe('remote');

    runtime.write(cache, descriptor, hostReact, 'host');
    expect(runtime.readOwner(cache, descriptor)).toBe('host');
    expect(cache['default:react']).toBe(hostReact);
    expect(cache.react).toBe(hostReact);

    runtime.write(cache, descriptor, unownedReact);
    expect(runtime.readOwner(cache, descriptor)).toBeUndefined();
    expect(cache['default:react']).toBe(unownedReact);
    expect(cache.react).toBe(unownedReact);
  });

  it('keeps the first owner and stays silent when the same instance is rewritten', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        readOwner: __mfReadSharedCacheOwner,
        subscribe: __mfSubscribeSharedCache,
        write: __mfWriteSharedCache
      };`
    )() as {
      readOwner: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string }
      ) => unknown;
      subscribe: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string },
        listener: (value: unknown) => void
      ) => void;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown,
        owner?: string
      ) => unknown;
    };
    const cache: Record<PropertyKey, unknown> = {};
    const descriptor = { canonical: 'default:react', aliases: ['react'] };
    const internals = { H: null };
    const hostReact = {
      useState() {},
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: internals,
    };
    const sameReactRewrapped = {
      default: hostReact,
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: internals,
    };
    const notified: unknown[] = [];

    runtime.write(cache, descriptor, hostReact, 'host');
    runtime.subscribe(cache, descriptor, (value) => notified.push(value));

    runtime.write(cache, descriptor, sameReactRewrapped, 'leaf');

    // Same instance: the host keeps ownership and no subscriber is re-notified.
    expect(runtime.readOwner(cache, descriptor)).toBe('host');
    expect(cache['default:react']).toBe(hostReact);
    expect(notified).toEqual([]);
  });

  it('keeps partial modules coverage-aware without poisoning the full-module cache', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        readFull: __mfReadSharedCache,
        writeFull: __mfWriteSharedCache,
        readPartial: __mfReadTreeShakingSharedCache,
        writePartial: __mfWriteTreeShakingSharedCache
      };`
    )() as {
      readFull: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] }
      ) => unknown;
      writeFull: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown
      ) => unknown;
      readPartial: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        requiredExports?: string[]
      ) => unknown;
      writePartial: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        providedExports: string[],
        value: unknown
      ) => unknown;
    };
    const descriptor = {
      canonical: 'default:antd',
      aliases: ['antd'],
    };
    const cache: Record<PropertyKey, unknown> = {};
    const buttonModule = { Button: 'host-button' };

    runtime.writePartial(cache, descriptor, ['Button'], buttonModule);

    expect(runtime.readPartial(cache, descriptor, ['Button'])).toBe(buttonModule);
    expect(runtime.readPartial(cache, descriptor, ['Input'])).toBeUndefined();
    expect(runtime.readPartial(cache, descriptor, ['Button', 'Input'])).toBeUndefined();
    expect(runtime.readPartial(cache, descriptor)).toBeUndefined();
    expect(runtime.readFull(cache, descriptor)).toBeUndefined();
    expect(cache[descriptor.canonical]).toBeUndefined();
    expect(cache.antd).toBeUndefined();

    const inputModule = { Input: 'remote-input' };
    runtime.writePartial(cache, descriptor, ['Input'], inputModule);

    expect(runtime.readPartial(cache, descriptor, ['Button'])).toBe(buttonModule);
    expect(runtime.readPartial(cache, descriptor, ['Input'])).toBe(inputModule);
    expect(runtime.readPartial(cache, descriptor, ['Button', 'Input'])).toBeUndefined();
    expect(runtime.readFull(cache, descriptor)).toBeUndefined();

    const metadataSymbol = Object.getOwnPropertySymbols(cache).find(
      (symbol) => Symbol.keyFor(symbol) === 'module-federation.tree-shaking-shared-cache'
    );
    expect(metadataSymbol).toBeDefined();
    expect(Object.getOwnPropertyDescriptor(cache, metadataSymbol!)?.enumerable).toBe(false);

    const fullModule = { Button: 'full-button', Input: 'full-input' };
    runtime.writeFull(cache, descriptor, fullModule);

    expect(runtime.readFull(cache, descriptor)).toBe(fullModule);
    expect(runtime.readPartial(cache, descriptor, ['Button'])).toBe(fullModule);
    expect(runtime.readPartial(cache, descriptor, ['Input'])).toBe(fullModule);
    expect(runtime.readPartial(cache, descriptor, ['Button', 'Input'])).toBe(fullModule);
    expect(runtime.readPartial(cache, descriptor)).toBe(fullModule);
    expect(cache.antd).toBe(fullModule);
  });

  it('isolates the selected partial module per consuming container', () => {
    const runtime = new Function(
      `${sharedCacheHelperCode}
      return {
        read: __mfReadTreeShakingSharedSelection,
        write: __mfWriteTreeShakingSharedSelection,
        writeFull: __mfWriteSharedCache
      };`
    )() as {
      read: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        consumer: string
      ) => unknown;
      write: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        consumer: string,
        value: unknown
      ) => unknown;
      writeFull: (
        cache: Record<PropertyKey, unknown>,
        descriptor: { canonical: string; aliases?: string[] },
        value: unknown
      ) => unknown;
    };
    const cache: Record<PropertyKey, unknown> = {};
    const descriptor = { canonical: 'default:antd', aliases: ['antd'] };
    const hostSelection = { Button: 'host-button' };
    const remoteSelection = { Input: 'remote-input' };

    runtime.write(cache, descriptor, 'host', hostSelection);
    runtime.write(cache, descriptor, 'remote', remoteSelection);

    expect(runtime.read(cache, descriptor, 'host')).toBe(hostSelection);
    expect(runtime.read(cache, descriptor, 'remote')).toBe(remoteSelection);
    expect(runtime.read(cache, descriptor, 'other')).toBeUndefined();

    const full = { Button: 'full-button', Input: 'full-input' };
    runtime.writeFull(cache, descriptor, full);
    expect(runtime.read(cache, descriptor, 'host')).toBe(full);
    expect(runtime.read(cache, descriptor, 'remote')).toBe(full);
  });
});

describe('shared cache key parity', () => {
  // The emitted runtime helper is serialized from the same function; it must stay self-contained and agree on every input.
  const runtimeDescriptor = new Function(
    `${sharedCacheHelperCode}
    return __mfGetSharedCacheDescriptor;`
  )() as (pkg: string, singleton?: boolean, version?: string, scope?: string | string[]) => unknown;

  const cases = ['react', '@scope/pkg'].flatMap((pkg) =>
    [true, false, undefined].flatMap((singleton) =>
      [undefined, '', '18.3.1'].flatMap((version) =>
        [undefined, '', 'default', 'react-18', ['react-18', 'other'], ['default'], []].map(
          (scope) => ({ pkg, singleton, version, scope })
        )
      )
    )
  );

  it.each(cases)(
    'matches getSharedCacheDescriptor for %j',
    ({ pkg, singleton, version, scope }) => {
      expect(runtimeDescriptor(pkg, singleton, version, scope)).toEqual(
        getSharedCacheDescriptor(pkg, { scope, version, shareConfig: { singleton } } as any)
      );
    }
  );
});

describe('supportsCodeSplittingGroupDebugName', () => {
  const ctx = (rolldownVersion?: string): HookContext =>
    rolldownVersion
      ? { meta: { viteVersion: '8.0.0', rolldownVersion } }
      : { meta: { viteVersion: '7.0.0' } };

  it.each(['1.2.10', '1.2.11', '1.3.0', '2.0.0', '1.2.10-beta.1'])(
    'returns true for Rolldown %s',
    (version) => {
      expect(supportsCodeSplittingGroupDebugName(ctx(version))).toBe(true);
    }
  );

  it.each(['1.2.9', '1.2.0', '1.1.5', '1.0.0-rc.7', '0.15.0'])(
    'returns false for Rolldown %s',
    (version) => {
      expect(supportsCodeSplittingGroupDebugName(ctx(version))).toBe(false);
    }
  );

  it('returns false without Rolldown metadata', () => {
    expect(supportsCodeSplittingGroupDebugName(ctx())).toBe(false);
    expect(supportsCodeSplittingGroupDebugName({})).toBe(false);
    expect(supportsCodeSplittingGroupDebugName(undefined)).toBe(false);
  });
});
