/**
 * Points the package lookups at the project of a Vite config.
 *
 * A `config` hook of another plugin can still change the root and the export conditions, so every
 * `config` hook that looks up packages selects its project first.
 */
import * as path from 'node:path';
import type { UserConfig } from 'vite';
import { getSharedExportConditions } from '../utils/sharedExportConditions';
import { setPackageDetectionCwd } from '../utils/packageUtils';
import { setWorkspaceEntryConditions } from '.';

export function selectProject(config: UserConfig, mode: string): string {
  const root = path.resolve(config.root ?? '');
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
