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

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mf-share-dependents-'));
  });

  afterEach(() => {
    setPackageDetectionCwd(previousCwd);
    rmSync(root, { recursive: true, force: true });
  });

  function bundle(
    options: NormalizedModuleFederationOptions,
    name: string,
    version: string,
    peerDependencies: Record<string, string>,
    parent = 'node_modules'
  ) {
    const directory = path.join(root, parent, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, version, peerDependencies })
    );
    addBundledPackage(path.join(directory, 'index.js'), options);
  }

  it('collects the peer ranges of bundled packages that are not shared', () => {
    const options = {
      shared: { framework: {}, 'shared-renderer/client': {} },
    } as unknown as NormalizedModuleFederationOptions;

    bundle(options, 'renderer', '1.0.0', { framework: '1.0.0' });
    bundle(options, 'shared-renderer', '1.0.0', { framework: '1.0.0 - 1.1.0' });
    bundle(options, 'unrelated', '1.0.0', { other: '^1.0.0' });
    bundle(options, 'renderer', '2.0.0', { framework: '2.0.0' }, 'node_modules/ui/node_modules');
    bundle(options, 'workspace-renderer', '1.0.0', { framework: '1.1.0' }, 'packages');
    setPackageDetectionCwd(path.join(root, 'apps/host'));
    bundle(options, 'host', '1.0.0', { framework: '3.0.0' }, 'apps');

    for (const request of ['framework', 'framework/', 'framework/client']) {
      expect(getDependentRanges(request, options)).toEqual(['1.0.0', '2.0.0', '1.1.0']);
    }
  });

  it('requires the exact React version for React DOM 19', () => {
    const react18 = { shared: { react: {} } } as unknown as NormalizedModuleFederationOptions;
    const react19 = { shared: { react: {} } } as unknown as NormalizedModuleFederationOptions;

    bundle(react18, 'react-dom', '18.2.0', { react: '^18.2.0' });
    expect(getDependentRanges('react', react18)).toEqual(['^18.2.0']);

    rmSync(root, { recursive: true });
    root = mkdtempSync(path.join(tmpdir(), 'mf-share-dependents-'));
    bundle(react19, 'react-dom', '19.1.0', { react: '^19.1.0' });
    expect(getDependentRanges('react', react19)).toEqual(['19.1.0']);
  });
});
