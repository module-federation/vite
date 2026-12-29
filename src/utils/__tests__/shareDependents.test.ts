import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedModuleFederationOptions } from '../normalizeModuleFederationOptions';
import { getPackageDetectionCwd, setPackageDetectionCwd } from '../packageUtils';
import { addBundledPackage, getDependentRanges } from '../shareDependents';

describe('getDependentRanges', () => {
  const previousCwd = getPackageDetectionCwd();
  let root: string;
  let options: NormalizedModuleFederationOptions;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mf-share-dependents-'));
    setPackageDetectionCwd(path.join(root, 'apps/host'));
    options = {
      shared: { framework: {}, react: {}, 'shared-renderer/client': {} },
    } as unknown as NormalizedModuleFederationOptions;
  });

  afterEach(() => {
    setPackageDetectionCwd(previousCwd);
    rmSync(root, { recursive: true, force: true });
  });

  function bundle(
    packagePath: string,
    peerDependencies: Record<string, string>,
    version = '1.0.0'
  ) {
    const directory = path.join(root, packagePath);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: path.basename(packagePath), version, peerDependencies })
    );
    addBundledPackage(path.join(directory, 'index.js'), options);
  }

  it('collects the peer range of an installed package', () => {
    bundle('node_modules/renderer', { framework: '1.0.0' });

    expect(getDependentRanges('framework', options)).toEqual(['1.0.0']);
  });

  it('collects the peer range of a linked workspace package', () => {
    bundle('packages/renderer', { framework: '1.0.0' });

    expect(getDependentRanges('framework', options)).toEqual(['1.0.0']);
  });

  it('collects the peer ranges of all copies of a package', () => {
    bundle('node_modules/renderer', { framework: '1.0.0' });
    bundle('node_modules/ui/node_modules/renderer', { framework: '2.0.0' });

    expect(getDependentRanges('framework', options)).toEqual(['1.0.0', '2.0.0']);
  });

  it.each(['framework/', 'framework/client'])(
    'uses the peer range of the package for %s',
    (key) => {
      bundle('node_modules/renderer', { framework: '1.0.0' });

      expect(getDependentRanges(key, options)).toEqual(['1.0.0']);
    }
  );

  it('ignores packages without a peer dependency on the shared package', () => {
    bundle('node_modules/unrelated', { other: '1.0.0' });

    expect(getDependentRanges('framework', options)).toEqual([]);
  });

  it('ignores packages that are shared themselves', () => {
    bundle('node_modules/shared-renderer', { framework: '1.0.0' });

    expect(getDependentRanges('framework', options)).toEqual([]);
  });

  it('ignores the app itself', () => {
    bundle('apps/host', { framework: '1.0.0' });

    expect(getDependentRanges('framework', options)).toEqual([]);
  });

  it.each([
    { version: '18.2.0', accepts: '^18.2.0', required: '^18.2.0' },
    { version: '19.1.0', accepts: '^19.1.0', required: '19.1.0' },
  ])('requires React $required for React DOM $version', ({ version, accepts, required }) => {
    bundle('node_modules/react-dom', { react: accepts }, version);

    expect(getDependentRanges('react', options)).toEqual([required]);
  });
});
