import type { Alias } from 'vite';
import { NormalizedShared } from '../utils/normalizeModuleFederationOptions';
import { mfWarn } from '../utils/logger';
import { getPackageNameFromNodeModulePath } from '../utils/packageUtils';
import { getSharedRequest } from '../utils/sharedKeyMatcher';
import type { VitePlugin } from '../utils/viteTypes';

/**
 * Check if user-defined alias conflicts with shared modules
 * This should run after aliasToArrayPlugin to ensure alias is an array
 */
export function checkAliasConflicts(options: { shared?: NormalizedShared }): VitePlugin {
  const { shared = {} } = options;
  const sharedKeys = Object.keys(shared);

  return {
    name: 'check-alias-conflicts',
    configResolved(config) {
      if (sharedKeys.length === 0) return;

      const userAliases: Alias[] = config.resolve?.alias || [];
      const conflicts: Array<{ sharedModule: string; alias: string; target: string }> = [];

      const matchesSharedKey = (aliasEntry: Alias, sharedKey: string) => {
        const findPattern = aliasEntry.find;

        if (typeof findPattern === 'string') {
          return findPattern === sharedKey || sharedKey.startsWith(findPattern + '/');
        }
        if (findPattern instanceof RegExp) {
          // Global/sticky regexes advance lastIndex on .test; reset so later
          // shared keys (e.g. `react-dom` after `react`) are not skipped.
          findPattern.lastIndex = 0;
          const matched = findPattern.test(sharedKey);
          findPattern.lastIndex = 0;
          return matched;
        }

        return false;
      };

      for (const sharedKey of sharedKeys) {
        // An aliased share intercepts its `request`, not its property name.
        const request = getSharedRequest(sharedKey, shared[sharedKey]);
        for (const aliasEntry of userAliases) {
          const replacement = aliasEntry.replacement;
          if (!matchesSharedKey(aliasEntry, request)) continue;

          // Module Federation aliases are prepended. Once one matches, later
          // user aliases for the same package no longer bypass sharing.
          if (replacement === '$1') break;

          if (typeof replacement === 'string') {
            const packageName = getPackageNameFromNodeModulePath(replacement);
            const sharedPackageName = request.endsWith('/') ? request.slice(0, -1) : request;
            if (packageName === sharedPackageName) continue;

            conflicts.push({
              sharedModule: sharedKey,
              alias: String(aliasEntry.find),
              target: replacement,
            });
          }
        }
      }

      if (conflicts.length > 0) {
        mfWarn('Detected alias conflicts with shared modules:');
        conflicts.forEach(({ sharedModule, alias, target }) => {
          mfWarn(`Shared module "${sharedModule}" is aliased by "${alias}" to "${target}"`);
        });
        mfWarn(
          "This may cause runtime errors as the shared module will bypass Module Federation's sharing mechanism."
        );
      }
    },
  };
}
