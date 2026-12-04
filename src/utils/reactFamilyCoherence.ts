import { createModuleFederationError, mfWarn } from './logger';
import type { NormalizedShared, ShareItem } from './normalizeModuleFederationOptions';
import { getCommonSharedSubpaths, removeTrailingSlash } from './pathNormalization';
import { REACT_DOM_CLIENT_SHARE } from './reactShares';
import { findSharedKey, getSharedRequest } from './sharedKeyMatcher';

/**
 * Shares that must come from one React build. A bare `react` or `react-dom`
 * entry covers its common subpaths on its own, unless it is `import: false`
 * or has a custom request/shareKey. In that case the subpath needs its own key.
 */
const REQUIRED_REACT_FAMILY_SHARES = [
  'react',
  ...getCommonSharedSubpaths('react'),
  'react-dom',
  REACT_DOM_CLIENT_SHARE,
];

export interface ReactFamilyCoherenceReport {
  problems: string[];
  /** True when any family member sets `strictVersion`. */
  strict: boolean;
}

/**
 * Entries are classified by what they request, not by their property name, so an
 * alias such as `{ import: 'react', request: 'react/' }` counts and a `react` key
 * that requests another package does not. Only the members above are checked.
 */
function collectFamilyKeys(shared: NormalizedShared): string[] {
  return Object.keys(shared).filter((key) =>
    REQUIRED_REACT_FAMILY_SHARES.includes(removeTrailingSlash(getSharedRequest(key, shared[key])))
  );
}

function describeDifference(field: string, entries: Array<[string, unknown]>): string | undefined {
  // An unknown value (for example a version that could not be read) is not a difference.
  const known = entries.filter(([, value]) => value !== undefined);
  if (new Set(known.map(([, value]) => value)).size <= 1) return undefined;
  return `${field} differs: ${known.map(([key, value]) => `${key}=${String(value)}`).join(', ')}.`;
}

/**
 * Checks that the React family in `shared` can only resolve to one build:
 * every required member is shared, and `singleton`, `version`, `shareScope`,
 * `strictVersion` and the import mode are the same for all members. A family
 * where no member is a singleton is consistent and passes.
 * `requiredVersion` ranges are not compared: the runtime checks them per package.
 */
export function checkReactFamilyCoherence(shared: NormalizedShared): ReactFamilyCoherenceReport {
  const familyKeys = collectFamilyKeys(shared);
  if (familyKeys.length === 0) return { problems: [], strict: false };

  const problems: string[] = [];
  const items: Array<[string, ShareItem]> = familyKeys.map((key) => [key, shared[key]]);

  const missing = REQUIRED_REACT_FAMILY_SHARES.filter((name) => !findSharedKey(name, shared));
  if (missing.length > 0) {
    problems.push(`Not shared: ${missing.join(', ')}.`);
  }

  const differences = [
    describeDifference(
      'singleton',
      items.map(([key, item]) => [key, !!item.shareConfig.singleton])
    ),
    describeDifference(
      'version',
      items.map(([key, item]) => [key, item.version])
    ),
    describeDifference(
      'shareScope',
      items.map(([key, item]) => [key, item.scope])
    ),
    describeDifference(
      'strictVersion',
      items.map(([key, item]) => [key, !!item.shareConfig.strictVersion])
    ),
    describeDifference(
      'import',
      items.map(([key, item]) => [key, item.shareConfig.import === false ? 'false' : 'local'])
    ),
  ];
  for (const difference of differences) {
    if (difference) problems.push(difference);
  }

  return { problems, strict: items.some(([, item]) => item.shareConfig.strictVersion === true) };
}

/**
 * Warns when the React shared entries are not coherent. Throws when a family
 * member sets `strictVersion`. Call it once versions are resolved against the
 * Vite root, so the compared versions are the ones the build uses.
 */
export function assertReactFamilyCoherence(shared: NormalizedShared): void {
  const { problems, strict } = checkReactFamilyCoherence(shared);
  if (problems.length === 0) return;
  const message =
    `The React shared entries are not coherent. ${problems.join(' ')} ` +
    'react, react-dom and their subpaths must come from the same build. ' +
    'Mixed providers can fail at runtime with "Invalid hook call" or React error #527.';
  if (strict) throw createModuleFederationError(`${message} Failing because strictVersion is set.`);
  mfWarn(message);
}
