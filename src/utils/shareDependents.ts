import type { NormalizedModuleFederationOptions } from './normalizeModuleFederationOptions';
import {
  getInstalledPackageJson,
  getPackageName,
  getPackageNameFromNodeModulePath,
} from './packageUtils';
import { getRequiredReactVersion } from './reactShares';

const bundledPackages = new WeakMap<NormalizedModuleFederationOptions, Map<string, string>>();

/** Records the installed package that `file` belongs to as part of this container's client code. */
export function addBundledPackage(
  file: string | undefined,
  options: NormalizedModuleFederationOptions
): void {
  const packageName = file && getPackageNameFromNodeModulePath(file);
  if (!packageName) return;

  let files = bundledPackages.get(options);
  if (!files) bundledPackages.set(options, (files = new Map()));
  files.set(packageName, file);
}

/**
 * The versions of `sharedPackage` that its bundled dependents accept. A dependent that is not shared
 * itself always runs against the selected version, e.g. `react-dom` when only `react` is shared.
 */
export function getDependentRanges(
  sharedPackage: string,
  options: NormalizedModuleFederationOptions
): string[] {
  const sharedPackages = new Set(Object.keys(options.shared).map(getPackageName));
  const ranges = new Set<string>();

  for (const [packageName, file] of bundledPackages.get(options) ?? []) {
    if (sharedPackages.has(packageName)) continue;

    const manifest = getInstalledPackageJson(packageName, { fromResolvedEntry: file })?.packageJson;
    const range = manifest?.peerDependencies?.[sharedPackage];
    if (range) ranges.add(getRequiredReactVersion(packageName, manifest.version) ?? range);
  }
  return [...ranges];
}

/**
 * Collects the packages whose local version the host keeps because a bundled dependent does not
 * accept the selected one. Expects the helpers of the host init code in scope.
 */
export function generateKeptPackagesCode(
  shareStrategy: NormalizedModuleFederationOptions['shareStrategy']
): string {
  return `
          const __mfKeptPackages = new Set();
          const __mfKeepsLocalShare = (pkg) =>
            [...__mfKeptPackages].some((name) => pkg === name || pkg.startsWith(name + '/'));
          const __mfGetShareVersions = (share) =>
            runtime.shareScopeMap?.[__mfGetShareScopeNames(share)[0]]?.[share.name];
          const __mfSelectShareVersion = (share) => {
            const versions = __mfGetShareVersions(share);
            const provider = __mfSelectSharedProvider(versions, share.name, share, '${shareStrategy}');
            return __mfFindSharedProviderEntry(versions, provider)?.version;
          };
          const __mfAcceptsVersion = (share, version, shareConfig, onReject) => {
            try {
              __mfSelectSharedProvider({ [version]: { ...share, version } }, share.name, { ...share, ...shareConfig }, '${shareStrategy}');
              return true;
            } catch (error) {
              onReject?.(error);
              return false;
            }
          };
          const __mfKeepLocalShare = (share) => {
            __mfKeptPackages.add(share.name);
            for (const { from, shareConfig } of Object.values(__mfGetShareVersions(share) || {})) {
              if (!shareConfig?.singleton) continue;
              __mfAcceptsVersion(share, share.version, { from, shareConfig }, (error) => console.error('[Module Federation]', error));
            }
          };
          for (const share of Object.values(usedShared)) {
            if (!share.dependentRanges || share.treeShaking) continue;
            const version = __mfSelectShareVersion(
              share.shareConfig?.singleton ? { ...share, shareConfig: { singleton: true, requiredVersion: '*' } } : share
            );
            if (!version || version === share.version) continue;
            const isRejected = share.dependentRanges.some((requiredVersion) => {
              const shareConfig = { singleton: true, strictVersion: true, requiredVersion };
              return __mfAcceptsVersion(share, share.version, { shareConfig }) && !__mfAcceptsVersion(share, version, { shareConfig });
            });
            if (isRejected) __mfKeepLocalShare(share);
          }`;
}
