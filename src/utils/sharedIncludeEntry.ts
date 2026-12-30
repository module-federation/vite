/**
 * Decides whether Vite's dependency optimizer can bundle a share, and under which name.
 */
import { existsSync } from 'fs';
import * as path from 'node:path';
import {
  findPackageInDependents,
  getInstalledPackageJson,
  getPackageName,
  resolveModulePath,
} from './packageUtils';
import { isViteOptimizableEntry } from './pathNormalization';

// Returns false for subpaths that either aren't exported by the installed
// package (e.g. react/compiler-runtime on React 18) or resolve to a file
// Vite's optimizer refuses to bundle (e.g. raw .tsx source), so callers can
// exclude them from Vite's dep optimizer instead of letting Vite silently
// drop them with a "Cannot optimize dependency" warning every dev start.
function canResolveSharedSubpath(subpath: string, projectRoot: string): boolean {
  try {
    return isViteOptimizableEntry(
      resolveModulePath(subpath, path.join(projectRoot, 'package.json'))
    );
  } catch (error) {
    // An ESM-only package (an `exports` map with no CommonJS `require`/`default`
    // condition) makes Node's require.resolve throw ERR_PACKAGE_PATH_NOT_EXPORTED even
    // though Vite's own resolver can resolve it. Excluding such a package from dependency
    // optimization serves its raw CommonJS sub-dependencies to the browser in dev, which
    // blanks the app. Resolve its import target and let Vite pre-bundle it (and its
    // transitive CJS deps) with interop when the target is optimizable.
    //
    // Only apply this to a package's main entry (a bare specifier). A *subpath* can throw
    // the same code simply because it isn't exported at all (e.g. react/compiler-runtime
    // on React versions that predate it), which genuinely cannot be optimized and must
    // stay excluded. https://github.com/module-federation/vite/issues/974
    if (
      (error as NodeJS.ErrnoException)?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' &&
      !isBarePackageSubpath(subpath)
    ) {
      const entry = resolveViteImportPackageEntry(subpath, projectRoot);
      return entry !== undefined && existsSync(entry) && isViteOptimizableEntry(entry);
    }
    return false;
  }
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

const VITE_DEV_IMPORT_CONDITIONS = new Set([
  'browser',
  'development',
  'import',
  'module',
  'default',
]);

function resolveConditionalExportTarget(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const candidate of target) {
      const resolved = resolveConditionalExportTarget(candidate);
      if (resolved) return resolved;
    }
    return undefined;
  }
  if (!target || typeof target !== 'object') return undefined;

  for (const [condition, candidate] of Object.entries(target)) {
    if (!VITE_DEV_IMPORT_CONDITIONS.has(condition)) continue;
    const resolved = resolveConditionalExportTarget(candidate);
    if (resolved) return resolved;
  }
  return undefined;
}

function resolveViteImportPackageEntry(
  packageName: string,
  projectRoot: string
): string | undefined {
  const installed = getInstalledPackageJson(packageName, { cwd: projectRoot });
  if (!installed) return undefined;

  const exportsField = installed.packageJson.exports;
  let rootExport: unknown = exportsField;
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const exportsRecord = exportsField as Record<string, unknown>;
    if (Object.keys(exportsRecord).some((key) => key.startsWith('.'))) {
      rootExport = exportsRecord['.'];
    }
  }

  const target = resolveConditionalExportTarget(rootExport);
  if (!target?.startsWith('./')) return undefined;
  const resolved = path.resolve(installed.dir, target);
  const relative = path.relative(installed.dir, resolved);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return resolved;
}

// True when `specifier` addresses a subpath of a package (e.g. `react/compiler-runtime`)
// rather than its main entry (e.g. `react` or `@scope/pkg`).
function isBarePackageSubpath(specifier: string): boolean {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.length > 2 : segments.length > 1;
}
