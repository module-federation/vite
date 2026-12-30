import { describe, expect, it, vi } from 'vitest';
import { shareItem } from '../../utils/__tests__/helpers';
import VirtualModule, { MF_OWNER_INFIX } from '../../utils/VirtualModule';
import { findSharedKey } from '../../plugins/pluginProxySharedModule_preBuild';
import { packageNameEncode } from '../../utils/packageUtils';
import {
  normalizeModuleFederationOptions,
  type NormalizedShared,
  type ShareItem,
} from '../../utils/normalizeModuleFederationOptions';
import {
  findCurrentLoadShareForStaleOwnerId,
  getLoadShareModulePath,
  getOwnedCachedLoadSharePkg,
  getPreBuildLibImportId,
  getTreeShakingSharedProviderImportId,
  isCoalescableLoadShareWrapper,
  writeLoadShareModule,
  writePreBuildLibPath,
} from '../virtualShared_preBuild';
import {
  addUsedShares,
  generatePendingSharesCode,
  generateRemoteEntry,
  getHostAutoInitPath,
  getPendingSharesPath,
  isOwnedHostAutoInitId,
  isOwnedPendingSharesId,
} from '../virtualRemoteEntry';
import {
  addUsedRemote,
  ensureUsedRemote,
  generateRemotes,
  getUsedRemotesMap,
} from '../virtualRemotes';
import { initVirtualModules } from '../index';
import {
  getRuntimeInitStatusImportId,
  getRuntimeRemote,
  writeRuntimeInitStatus,
} from '../virtualRuntimeInitStatus';
import {
  getTreeShakingExportUsage,
  recordTreeShakingExports,
  setTreeShakingBuildMode,
} from '../../utils/treeShaking';
import { getFederationScopeKey } from '../virtualModuleScope';

function makeOptions(name = 'same-name-host', filename?: string) {
  return normalizeModuleFederationOptions({
    name,
    filename,
    shared: {},
  });
}

function makeShareItem(importValue: false | string): ShareItem {
  return shareItem('react', {
    version: '19.1.0',
    from: 'same-name-host',
    import: importValue,
    singleton: true,
    requiredVersion: '^19.0.0',
  });
}

describe('shared virtual module instance isolation', () => {
  it('keeps same-package generated modules owned by same-name federation instances', () => {
    const optionsA = makeOptions();
    const optionsB = makeOptions('same-name-host', 'secondaryRemoteEntry.js');
    const shareA = makeShareItem(false);
    const shareB = makeShareItem('react');

    writeLoadShareModule('react', shareA, optionsA, { isBundled: true });
    writePreBuildLibPath('react', shareA, optionsA);
    const loadShareA = getLoadShareModulePath('react', optionsA);
    const preBuildA = getPreBuildLibImportId('react', optionsA);
    const loadShareCodeA = VirtualModule.findById(loadShareA)?.code;

    writeLoadShareModule('react', shareB, optionsB, { isBundled: true });
    writePreBuildLibPath('react', shareB, optionsB);
    const loadShareB = getLoadShareModulePath('react', optionsB);
    const preBuildB = getPreBuildLibImportId('react', optionsB);

    expect(loadShareA).not.toBe(loadShareB);
    expect(preBuildA).not.toBe(preBuildB);
    expect(VirtualModule.findById(loadShareA)?.code).toBe(loadShareCodeA);
    expect(loadShareCodeA).toContain('was imported before federation bootstrap finished');
    expect(VirtualModule.findById(loadShareB)?.code).toContain('import * as __mfLocalShare');
  });

  it('keeps wrapper chunking of a build when an equivalent dev instance is created later', () => {
    const makeContainer = () =>
      normalizeModuleFederationOptions({
        name: 'config-loaded-twice',
        exposes: { './Module': './module.js' },
        shared: {},
      });
    const buildOptions = makeContainer();
    const devOptions = makeContainer();
    const share = shareItem('vue', { singleton: true });

    writeLoadShareModule('vue', share, buildOptions, { isBundled: true });
    const id = getLoadShareModulePath('vue', buildOptions);
    expect(isCoalescableLoadShareWrapper('vue', buildOptions, id)).toBe(true);

    writeLoadShareModule('vue', share, devOptions, { isBundled: false });
    expect(getLoadShareModulePath('vue', devOptions)).toBe(id);
    expect(isCoalescableLoadShareWrapper('vue', buildOptions, id)).toBe(true);
  });

  it('uses a distinct build init barrier for each federation instance', () => {
    const optionsA = makeOptions();
    const optionsB = makeOptions('same-name-host', 'secondaryRemoteEntry.js');
    const share = makeShareItem(false);

    writeLoadShareModule('react', share, optionsA, { isBundled: true });
    writeLoadShareModule('react', share, optionsB, { isBundled: true });

    const runtimeInitA = getRuntimeInitStatusImportId(optionsA);
    const runtimeInitB = getRuntimeInitStatusImportId(optionsB);
    const codeA = VirtualModule.findById(getLoadShareModulePath('react', optionsA))?.code;
    const codeB = VirtualModule.findById(getLoadShareModulePath('react', optionsB))?.code;

    expect(runtimeInitA).not.toBe(runtimeInitB);
    expect(codeA).toContain(`__mf_init__${runtimeInitA}__`);
    expect(codeA).not.toContain(`__mf_init__${runtimeInitB}__`);
    expect(codeB).toContain(`__mf_init__${runtimeInitB}__`);
    expect(codeB).not.toContain(`__mf_init__${runtimeInitA}__`);
  });

  it('keeps runtime init ids stable for equivalent configs', () => {
    const optionsA = makeOptions('stable-host');
    const share = makeShareItem(false);
    writeLoadShareModule('react', share, optionsA, { isBundled: false });
    getRuntimeInitStatusImportId(makeOptions('unrelated-host'));
    const optionsB = makeOptions('stable-host');
    writeLoadShareModule('react', share, optionsB, { isBundled: false });

    expect(getRuntimeInitStatusImportId(optionsA)).toBe(getRuntimeInitStatusImportId(optionsB));
    expect(getLoadShareModulePath('react', optionsA)).toBe(
      getLoadShareModulePath('react', optionsB)
    );
  });

  it('normalizes non-JSON config values deterministically', () => {
    const makeTypedOptions = (reverse: boolean) => ({
      internalName: 'typed-host',
      runtime: {
        date: new Date('2026-01-02T03:04:05.000Z'),
        pattern: /remote-entry/gi,
        map: new Map(
          reverse
            ? [
                ['b', 2],
                ['a', 1],
              ]
            : [
                ['a', 1],
                ['b', 2],
              ]
        ),
        set: new Set(reverse ? ['b', 'a'] : ['a', 'b']),
      },
    });

    expect(getFederationScopeKey(makeTypedOptions(false))).toBe(
      getFederationScopeKey(makeTypedOptions(true))
    );
    expect(getFederationScopeKey(makeTypedOptions(false))).not.toBe(
      getFederationScopeKey({
        ...makeTypedOptions(false),
        runtime: { ...makeTypedOptions(false).runtime, pattern: /remote-entry/g },
      })
    );
  });

  it('keeps the scope key when only filename changes between builds', async () => {
    // A fresh module stands in for a fresh build process.
    const loadGetScopeKey = async () => {
      vi.resetModules();
      return (await import('../virtualModuleScope')).getFederationScopeKey;
    };
    const first = makeOptions('per-build-host', 'remoteEntry.aaaaaaaa.js');
    const second = makeOptions('per-build-host', 'remoteEntry.bbbbbbbb.js');

    const key = (await loadGetScopeKey())(first);
    expect((await loadGetScopeKey())(second)).toBe(key);

    // Two instances in one build that differ only in filename stay apart.
    const getScopeKey = await loadGetScopeKey();
    expect(getScopeKey(first)).toBe(key);
    expect(getScopeKey(second)).not.toBe(key);
    expect(getScopeKey(first)).toBe(key);
  });

  it('changes the scope key when config other than filename changes', () => {
    const base = {
      internalName: 'config-host',
      name: 'config-host',
      filename: 'remoteEntry.js',
      shared: {},
    };
    const key = getFederationScopeKey(base);

    expect(getFederationScopeKey({ ...base, name: 'other-host' })).not.toBe(key);
    expect(
      getFederationScopeKey({ ...base, shared: makeShared('react') as typeof base.shared })
    ).not.toBe(key);
  });

  it('uses the same scoped init barrier in serve loadShare and remoteEntry modules', () => {
    const options = makeOptions();
    const share = makeShareItem(false);
    writeLoadShareModule('react', share, options, { isBundled: false });

    const runtimeInit = getRuntimeInitStatusImportId(options);
    const loadShareCode = VirtualModule.findById(getLoadShareModulePath('react', options))?.code;
    const remoteEntryCode = generateRemoteEntry(options, { isBundled: false }, 'virtual:exposes');

    expect(loadShareCode).toContain(`__mf_init__${runtimeInit}__`);
    expect(remoteEntryCode).toContain(`__mf_init__${runtimeInit}__`);
  });

  it('keeps scoped SSR remotes separate from the host-init import identity', () => {
    const optionsA = makeOptions();
    const optionsB = makeOptions('same-name-host', 'secondaryRemoteEntry.js');
    const remotesA = [
      {
        alias: 'remote-a',
        name: 'remote-a',
        entry: 'https://a.invalid/ssr.js',
        type: 'module',
        entryGlobalName: 'remote-a',
        shareScope: 'default',
      },
    ];
    const remotesB = [
      {
        alias: 'remote-b',
        name: 'remote-b',
        entry: 'https://b.invalid/ssr.js',
        type: 'module',
        entryGlobalName: 'remote-b',
        shareScope: 'default',
      },
    ];

    writeRuntimeInitStatus(false, true, 'virtual:host-init-a', optionsA, remotesA);
    writeRuntimeInitStatus(false, true, 'virtual:host-init-b', optionsB, remotesB);
    const runtimeInitA = getRuntimeInitStatusImportId(optionsA);
    const runtimeInitB = getRuntimeInitStatusImportId(optionsB);
    const codeA = VirtualModule.findById(runtimeInitA)?.code;
    const codeB = VirtualModule.findById(runtimeInitB)?.code;

    expect(codeA).toContain('import("virtual:host-init-a")');
    expect(codeA).not.toContain(`import(${JSON.stringify(runtimeInitA)})`);
    expect(codeA).toContain('https://a.invalid/ssr.js');
    expect(codeA).not.toContain('https://b.invalid/ssr.js');
    expect(codeB).toContain('import("virtual:host-init-b")');
    expect(codeB).not.toContain(`import(${JSON.stringify(runtimeInitB)})`);
    expect(codeB).toContain('https://b.invalid/ssr.js');
    expect(codeB).not.toContain('https://a.invalid/ssr.js');
  });

  it('registers SSR remotes under the same scoped names generateRemotes loadRemote uses', () => {
    const options = normalizeModuleFederationOptions({
      name: 'ssr-host',
      remotes: {
        remote: {
          type: 'module',
          name: 'remote',
          entry: 'http://localhost:4174/remoteEntry.js',
          entryGlobalName: 'remote',
          shareScope: 'default',
        },
      },
    });

    initVirtualModules(options, { isBundled: false }, 'virtual:remoteEntry', true);
    const initCode = VirtualModule.findById(getRuntimeInitStatusImportId(options))?.code ?? '';
    const remoteCode = generateRemotes('remote/App', options, { isBundled: false }, true, 'server');
    const aliased = getRuntimeRemote('remote', options).id;

    expect(remoteCode).toContain(`runtime.loadRemote(${JSON.stringify(`${aliased}/App`)})`);
    expect(remoteCode).toContain(`"name":${JSON.stringify(aliased)}`);
    expect(initCode).toContain(`"name":${JSON.stringify(aliased)}`);
    expect(initCode).not.toMatch(/"name":"remote"/);
    expect(remoteCode).not.toMatch(/"name":"remote"/);
  });

  it('does not combine tree-shaking providers across federation instances', () => {
    const optionsA = makeOptions();
    const optionsB = makeOptions('same-name-host', 'secondaryRemoteEntry.js');
    const shareA = makeShareItem('react');
    const shareB = makeShareItem('react');
    shareA.shareConfig.treeShaking = { mode: 'server-calc' };
    shareB.shareConfig.treeShaking = { mode: 'server-calc' };

    setTreeShakingBuildMode(true, optionsA);
    setTreeShakingBuildMode(true, optionsB);
    recordTreeShakingExports('react', ['createElement'], 'react', optionsA);
    recordTreeShakingExports('react', ['useState'], 'react', optionsB);
    writePreBuildLibPath('react', shareA, optionsA);
    writePreBuildLibPath('react', shareB, optionsB);

    const providerA = VirtualModule.findById(
      getTreeShakingSharedProviderImportId('react', optionsA)
    )?.code;
    const providerB = VirtualModule.findById(
      getTreeShakingSharedProviderImportId('react', optionsB)
    )?.code;

    expect(providerA).toContain('createElement as __mfTreeShaken_0');
    expect(providerA).not.toContain('useState as __mfTreeShaken_0');
    expect(providerB).toContain('useState as __mfTreeShaken_0');
    expect(providerB).not.toContain('createElement as __mfTreeShaken_0');
  });

  it('keeps tree-shaking build mode and inferred usage per federation instance', () => {
    const optionsA = makeOptions('tree-shaking-a');
    const optionsB = makeOptions('tree-shaking-b');
    const share = makeShareItem('react');
    share.shareConfig.treeShaking = { mode: 'runtime-infer' };

    setTreeShakingBuildMode(true, optionsA);
    recordTreeShakingExports('react', ['useState'], 'react', optionsA);

    expect(getTreeShakingExportUsage('react', share, 'react', optionsA)).toEqual({
      kind: 'exports',
      usedExports: ['useState'],
    });
    // B never entered build mode and never recorded usage, so A's state must not leak into it.
    expect(getTreeShakingExportUsage('react', share, 'react', optionsB)).toBeUndefined();
    setTreeShakingBuildMode(true, optionsB);
    expect(getTreeShakingExportUsage('react', share, 'react', optionsB)).toEqual({
      kind: 'unknown',
    });
  });

  it('keeps used remotes per federation instance', () => {
    const optionsA = makeOptions('used-remotes-a');
    const optionsB = makeOptions('used-remotes-b');

    ensureUsedRemote('remoteA', optionsA);
    addUsedRemote('remoteA', 'remoteA/Button', optionsA);
    addUsedRemote('remoteB', 'remoteB/Card', optionsB);

    expect(getUsedRemotesMap(optionsA)).toEqual({ remoteA: new Set(['remoteA/Button']) });
    expect(getUsedRemotesMap(optionsB)).toEqual({ remoteB: new Set(['remoteB/Card']) });
  });

  it('gives each same-name federation instance its own host-init and pending-shares module', () => {
    const optionsA = makeOptions();
    const optionsB = makeOptions();

    const hostInitA = getHostAutoInitPath(optionsA);
    const pendingSharesA = getPendingSharesPath(optionsA);

    expect(getHostAutoInitPath(optionsB)).not.toBe(hostInitA);
    expect(getPendingSharesPath(optionsB)).not.toBe(pendingSharesA);
    expect(isOwnedHostAutoInitId(hostInitA, optionsA)).toBe(true);
    expect(isOwnedHostAutoInitId(hostInitA, optionsB)).toBe(false);
    expect(isOwnedPendingSharesId(pendingSharesA, optionsA)).toBe(true);
    expect(isOwnedPendingSharesId(pendingSharesA, optionsB)).toBe(false);
  });

  it('does not preload shares that only another federation instance used', () => {
    const makeReactHost = () =>
      normalizeModuleFederationOptions({
        name: 'same-name-host',
        shared: { react: { singleton: true } },
      });
    const optionsA = makeReactHost();
    const optionsB = makeReactHost();

    addUsedShares('react', optionsA);

    expect(generatePendingSharesCode(optionsA)).toContain(
      getLoadShareModulePath('react', optionsA)
    );
    expect(generatePendingSharesCode(optionsB)).not.toContain(
      getLoadShareModulePath('react', optionsB)
    );
  });
});

function makePkgShareItem(pkg: string): ShareItem {
  return shareItem(pkg, {
    version: '19.1.0',
    from: 'stale-owner-host',
    import: pkg,
    singleton: true,
    requiredVersion: '^19.0.0',
  });
}

function makeShared(pkg: string): NormalizedShared {
  return { [pkg]: makePkgShareItem(pkg) } as NormalizedShared;
}

function toLegacyOwnerId(id: string, options: ReturnType<typeof makeOptions>) {
  return id.replace(
    `virtual:mf:${packageNameEncode(getFederationScopeKey(options))}`,
    `virtual:mf:${packageNameEncode(`${options.internalName}${MF_OWNER_INFIX}99`)}`
  );
}

// Numeric owner keys from older caches must resolve to the deterministic owner
// for the same instance, while other instances' ids stay isolated.
describe('stale owner loadShare resolution', () => {
  it('redirects loadShare ids minted by a previous generation of the same instance', () => {
    const currentGen = makeOptions('stale-owner-host');
    const shared = makeShared('react');

    writeLoadShareModule('react', shared['react'], currentGen, { isBundled: false });
    const currentId = getLoadShareModulePath('react', currentGen);
    const staleId = toLegacyOwnerId(currentId, currentGen);
    expect(staleId).not.toBe(currentId);

    const healed = findCurrentLoadShareForStaleOwnerId(staleId, shared, findSharedKey, currentGen);
    expect(healed?.getImportId()).toBe(currentId);
  });

  it('redirects stale ids for encoded package subpaths', () => {
    const currentGen = makeOptions('stale-owner-host');
    const shared = makeShared('react-dom/client');

    writeLoadShareModule('react-dom/client', shared['react-dom/client'], currentGen, {
      isBundled: false,
    });
    const staleId = toLegacyOwnerId(
      getLoadShareModulePath('react-dom/client', currentGen),
      currentGen
    );

    const healed = findCurrentLoadShareForStaleOwnerId(staleId, shared, findSharedKey, currentGen);
    expect(healed?.getImportId()).toBe(getLoadShareModulePath('react-dom/client', currentGen));
  });

  it('does not reclaim ids minted by a different federation instance', () => {
    const otherInstance = makeOptions('other-host');
    const currentGen = makeOptions('stale-owner-host');
    const shared = makeShared('react');

    writeLoadShareModule('react', shared['react'], otherInstance, { isBundled: false });
    writeLoadShareModule('react', shared['react'], currentGen, { isBundled: false });
    const foreignId = getLoadShareModulePath('react', otherInstance);

    expect(findCurrentLoadShareForStaleOwnerId(foreignId, shared, findSharedKey, currentGen)).toBe(
      undefined
    );
  });

  it('does not reclaim ids of instances whose name is a prefix of another', () => {
    // "host" is a prefix of "hostSecondary": slicing at __mf_owner__ must
    // compare the full instance name, not a startsWith match.
    const secondary = makeOptions('hostSecondary');
    const primary = makeOptions('host');
    const shared = makeShared('react');

    writeLoadShareModule('react', shared['react'], secondary, { isBundled: false });
    writeLoadShareModule('react', shared['react'], primary, { isBundled: false });
    const secondaryId = getLoadShareModulePath('react', secondary);

    expect(findCurrentLoadShareForStaleOwnerId(secondaryId, shared, findSharedKey, primary)).toBe(
      undefined
    );
  });

  it('does not resolve packages that are no longer shared', () => {
    const previousGen = makeOptions('stale-owner-host');
    const currentGen = makeOptions('stale-owner-host');

    writeLoadShareModule('react', makePkgShareItem('react'), previousGen, { isBundled: false });
    const staleId = getLoadShareModulePath('react', previousGen);

    expect(
      findCurrentLoadShareForStaleOwnerId(staleId, makeShared('vue'), findSharedKey, currentGen)
    ).toBe(undefined);
  });

  it('recognizes ids whose long owner key was hashed down', () => {
    const currentGen = makeOptions('@acme/checkout-micro-frontend');
    const shared = makeShared('react-dom/client');

    writeLoadShareModule('react-dom/client', shared['react-dom/client'], currentGen, {
      isBundled: false,
    });
    const currentId = getLoadShareModulePath('react-dom/client', currentGen);
    // The hashed key keeps a readable prefix that cuts through the owner infix.
    expect(currentId).not.toContain(MF_OWNER_INFIX);
    expect(getOwnedCachedLoadSharePkg(currentId, currentGen)).toBe('react-dom/client');

    const staleId = currentId.replace(
      `virtual:mf:${packageNameEncode(getFederationScopeKey(currentGen))}`,
      `virtual:mf:${packageNameEncode(`${currentGen.internalName}${MF_OWNER_INFIX}${'9'.repeat(15)}`)}`
    );
    expect(staleId).not.toBe(currentId);
    const healed = findCurrentLoadShareForStaleOwnerId(staleId, shared, findSharedKey, currentGen);
    expect(healed?.getImportId()).toBe(currentId);
  });

  it('does not reclaim hashed ids of another long-named instance', () => {
    const otherInstance = makeOptions('@acme/checkout-micro-frontend-b');
    const currentGen = makeOptions('@acme/checkout-micro-frontend');
    const shared = makeShared('react');

    writeLoadShareModule('react', shared['react'], otherInstance, { isBundled: false });
    const foreignId = getLoadShareModulePath('react', otherInstance);

    expect(getOwnedCachedLoadSharePkg(foreignId, currentGen)).toBe(undefined);
  });

  it('tells apart long sibling names that hash to the same readable prefix', () => {
    const otherInstance = makeOptions('@acme/checkout-micro-frontend-app-b');
    const currentGen = makeOptions('@acme/checkout-micro-frontend-app-a');
    const shared = makeShared('react');

    writeLoadShareModule('react', shared['react'], otherInstance, { isBundled: false });
    writeLoadShareModule('react', shared['react'], currentGen, { isBundled: false });

    expect(
      getOwnedCachedLoadSharePkg(getLoadShareModulePath('react', otherInstance), currentGen)
    ).toBe(undefined);
    expect(
      getOwnedCachedLoadSharePkg(getLoadShareModulePath('react', currentGen), currentGen)
    ).toBe('react');
  });

  it('ignores ids that are not loadShare virtual modules', () => {
    const currentGen = makeOptions('stale-owner-host');
    expect(
      findCurrentLoadShareForStaleOwnerId('react', makeShared('react'), findSharedKey, currentGen)
    ).toBe(undefined);
  });
});
