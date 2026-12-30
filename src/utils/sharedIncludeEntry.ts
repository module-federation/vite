/**
 * Decides whether Vite's dependency optimizer can bundle a share, and under which name.
 */
import { findPackageInDependents, getPackageName, resolveBundlerEntry } from './packageUtils';
import { isViteOptimizableEntry } from './pathNormalization';

const VITE_DEV_IMPORT_CONDITIONS = ['browser', 'development', 'import', 'module', 'default'];

// Returns false for subpaths that either aren't exported by the installed
// package (e.g. react/compiler-runtime on React 18) or resolve to a file
// Vite's optimizer refuses to bundle (e.g. raw .tsx source), so callers can
// exclude them from Vite's dep optimizer instead of letting Vite silently
// drop them with a "Cannot optimize dependency" warning every dev start.
function canResolveSharedSubpath(subpath: string, projectRoot: string): boolean {
  const entry = resolveBundlerEntry(subpath, projectRoot, VITE_DEV_IMPORT_CONDITIONS);
  return entry !== undefined && isViteOptimizableEntry(entry);
}

// A share only a dependency installs is pre-bundled through it, e.g. `ui > react-i18next`.
export function getSharedIncludeEntry(subpath: string, projectRoot: string): string | undefined {
  if (canResolveSharedSubpath(subpath, projectRoot)) return subpath;
  const dependent = findPackageInDependents(getPackageName(subpath), projectRoot);
  if (dependent && canResolveSharedSubpath(subpath, dependent.dependentDir)) {
    return [...dependent.chain, subpath].join(' > ');
  }
  return undefined;
}
