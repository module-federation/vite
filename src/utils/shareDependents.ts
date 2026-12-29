import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { NormalizedModuleFederationOptions } from './normalizeModuleFederationOptions';
import {
  getInstalledPackageJson,
  getPackageDetectionCwd,
  getPackageName,
  getPackageNameFromNodeModulePath,
} from './packageUtils';
import { isNodeModulePath } from './pathNormalization';
import { getRequiredReactVersion } from './reactShares';

export const workspacePackageNameCache = new Map<string, string | undefined>();

/** Name from the nearest `package.json` above `file`, for files outside `node_modules`. */
export function getWorkspacePackageNameFromFile(file: string): string | undefined {
  const filePath = file.split('?')[0];
  if (!path.isAbsolute(filePath) || isNodeModulePath(filePath)) return;
  const visited: string[] = [];
  let dir = path.dirname(filePath);
  let name: string | undefined;
  while (true) {
    if (workspacePackageNameCache.has(dir)) {
      name = workspacePackageNameCache.get(dir);
      break;
    }
    visited.push(dir);
    const manifestPath = path.join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const manifestName = (JSON.parse(readFileSync(manifestPath, 'utf-8')) as { name?: unknown })
          .name;
        if (typeof manifestName !== 'string') {
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
          continue;
        }
        name = manifestName;
      } catch {
        name = undefined;
      }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const visitedDir of visited) workspacePackageNameCache.set(visitedDir, name);
  return name;
}

/** One file of every bundled package, by the `node_modules` it is in and its name. */
const bundledPackages = new WeakMap<
  NormalizedModuleFederationOptions,
  Map<string, { packageName: string; file: string }>
>();

/** Records the package that `file` belongs to as part of this container's client code. */
export function addBundledPackage(
  file: string | undefined,
  options: NormalizedModuleFederationOptions
): void {
  const packageName =
    file && (getPackageNameFromNodeModulePath(file) ?? getWorkspacePackageNameFromFile(file));
  if (!packageName) return;

  let files = bundledPackages.get(options);
  if (!files) bundledPackages.set(options, (files = new Map()));
  const nodeModules = file.slice(0, file.lastIndexOf('node_modules') + 1);
  files.set(nodeModules + packageName, { packageName, file });
}

/**
 * The versions of `sharedPackage` that its bundled dependents accept. A dependent that is not shared
 * itself always runs against the selected version, e.g. `react-dom` when only `react` is shared.
 * The app itself is not a dependent: its share config states what it accepts.
 */
export function getDependentRanges(
  sharedPackage: string,
  options: NormalizedModuleFederationOptions
): string[] {
  const ignoredPackages = new Set([
    ...Object.keys(options.shared).map(getPackageName),
    getWorkspacePackageNameFromFile(path.resolve(getPackageDetectionCwd(), 'package.json')),
  ]);
  const ranges = new Set<string>();

  for (const { packageName, file } of bundledPackages.get(options)?.values() ?? []) {
    if (ignoredPackages.has(packageName)) continue;

    const manifest = getInstalledPackageJson(packageName, { fromResolvedEntry: file })?.packageJson;
    const range = manifest?.peerDependencies?.[getPackageName(sharedPackage)];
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
