import { mfWarn } from './logger';
import type {
  NormalizedModuleFederationOptions,
  NormalizedShared,
} from './normalizeModuleFederationOptions';
import { getCommonSharedSubpaths, removeTrailingSlash } from './pathNormalization';
import { REACT_DOM_CLIENT_SHARE, REACT_FAMILY_SHARE_RE } from './reactShares';
import { getSharedRequest } from './sharedKeyMatcher';

const REACT_FAMILY_REQUESTS = new Set([
  'react',
  ...getCommonSharedSubpaths('react'),
  'react-dom',
  REACT_DOM_CLIENT_SHARE,
]);

/**
 * Compare only configured React family shares. A warning does not imply these
 * packages must all be shared or change the runtime's per-package version checks.
 */
export function warnIfReactFamilySharesDiffer(shared: NormalizedShared): void {
  const members = Object.entries(shared).filter(([key, item]) =>
    REACT_FAMILY_REQUESTS.has(removeTrailingSlash(getSharedRequest(key, item)))
  );
  if (members.length < 2) return;

  const fields = [
    ['singleton', members.map(([key, item]) => [key, String(!!item.shareConfig.singleton)])],
    ['shareScope', members.map(([key, item]) => [key, item.scope])],
    [
      'import',
      members.map(([key, item]) => [key, item.shareConfig.import === false ? 'false' : 'local']),
    ],
  ] as const;
  const differences = fields.flatMap(([field, entries]) => {
    if (new Set(entries.map(([, value]) => value)).size <= 1) return [];
    return [`${field} differs: ${entries.map(([key, value]) => `${key}=${value}`).join(', ')}.`];
  });
  if (differences.length === 0) return;

  mfWarn(
    `The React shared entries are not coherent. ${differences.join(' ')} ` +
      'These settings can cause React family entries to use different providers.'
  );
}

/**
 * A renderer captures the internals of the React it evaluates with, so a host may only upgrade
 * React together with its renderer. Expects the helpers of the host init code in scope.
 */
export function generateReactFamilyCoherenceCode({
  shared,
  shareStrategy,
}: Pick<NormalizedModuleFederationOptions, 'shared' | 'shareStrategy'>): string {
  if (!shared.react) return '';

  return `
          const __mfKeepsReactFamily = (() => {
            const family = ['react', '${REACT_DOM_CLIENT_SHARE}', 'react-dom']
              .map((pkg) => usedShared[pkg])
              .filter((share) => share && share.materialize !== false && share.shareConfig?.import !== false && !share.treeShaking);
            const [react, renderer] = family;

            if (react?.name !== 'react' || renderer?.name !== '${REACT_DOM_CLIENT_SHARE}') return false;
            if (!family.some((share) => __mfHasAlternativeSharedVersion(share.name, share))) return false;

            const getVersions = (share) => runtime.shareScopeMap?.[__mfGetShareScopeNames(share)[0]]?.[share.name];
            const [version, ...others] = family.map((share) => {
              const versions = getVersions(share);
              const provider = __mfSelectSharedProvider(versions, share.name, share, '${shareStrategy}');
              return __mfFindSharedProviderEntry(versions, provider)?.version;
            });
            const cachedRenderer = __mfReadSharedCache(
              __mfModuleCache.share,
              __mfGetSharedCacheDescriptor(renderer.name, renderer.shareConfig?.singleton, renderer.version, renderer.scope)
            );

            if (version === react.version) return false;
            if (others.every((other) => other === version) && (!cachedRenderer || cachedRenderer.version)) return false;

            for (const provider of Object.values(getVersions(react))) {
              if (!provider.shareConfig?.singleton) continue;
              try {
                __mfSelectSharedProvider({ [react.version]: react }, react.name, provider, '${shareStrategy}');
              } catch (error) {
                console.error('[Module Federation]', error);
              }
            }
            return true;
          })();
          const __mfKeepsLocalShare = (pkg) => __mfKeepsReactFamily && ${REACT_FAMILY_SHARE_RE}.test(pkg);`;
}
