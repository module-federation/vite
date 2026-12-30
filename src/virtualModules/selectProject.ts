/**
 * Points the package lookups at the project of a Vite config.
 *
 * The lookups share one root and one set of export conditions per process, and Vite awaits between
 * the `config` hooks of two plugins. Another project can take over in between, so every hook that
 * looks up packages selects its project first.
 */
import type { UserConfig } from 'vite';
import { getSharedExportConditions } from '../utils/sharedExportConditions';
import { setPackageDetectionCwd } from '../utils/packageUtils';
import { setWorkspaceEntryConditions } from '.';

export function selectProject(config: UserConfig, mode: string): string {
  const root = config.root || process.cwd();
  setPackageDetectionCwd(root);
  setWorkspaceEntryConditions(
    getSharedExportConditions({
      isProduction: mode === 'production',
      isSsr: false,
      rootConditions: config.resolve?.conditions,
    })
  );
  return root;
}
