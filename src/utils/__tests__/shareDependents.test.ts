import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedModuleFederationOptions } from '../normalizeModuleFederationOptions';
import { addBundledPackage, getDependentRanges } from '../shareDependents';

describe('getDependentRanges', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mf-share-dependents-'));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function bundle(
    options: NormalizedModuleFederationOptions,
    name: string,
    version: string,
    peerDependencies: Record<string, string>
  ) {
    const directory = path.join(root, 'node_modules', name);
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
    addBundledPackage(path.join(root, 'src/main.js'), options);

    expect(getDependentRanges('framework', options)).toEqual(['1.0.0']);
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
