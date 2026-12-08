import { mfWarn } from './logger';
import type { NormalizedShared } from './normalizeModuleFederationOptions';
import { getCommonSharedSubpaths, removeTrailingSlash } from './pathNormalization';
import { REACT_DOM_CLIENT_SHARE } from './reactShares';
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
