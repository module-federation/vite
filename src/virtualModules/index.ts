import {
  getHostAutoInitPath,
  writeHostAutoInit,
  writeLocalSharedImportMap,
} from './virtualRemoteEntry';
import { getSsrRuntimeRemotes, writeRuntimeInitStatus } from './virtualRuntimeInitStatus';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import type { TargetEnvironment } from './targetEnvironment';

export {
  addConfiguredShare,
  addUsedShares,
  generateLocalSharedImportMap,
  generateRemoteEntry,
  getHostAutoInitPath,
  getLocalSharedImportMapPath,
  getResolvedLocalSharedImportMapId,
  getRemoteEntryId,
  getUsedShares,
  LOCAL_SHARED_IMPORT_MAP_ID,
  REMOTE_ENTRY_ID,
  refreshHostAutoInit,
  refreshPendingShares,
  isOwnedPendingSharesId,
  PENDING_SHARES_TAG,
  setLocalSharedImportMapInvalidator,
  writeLocalSharedImportMap,
} from './virtualRemoteEntry';

export {
  addUsedRemote,
  getRemoteImportCode,
  getRemoteVirtualModule,
  getUsedRemotesMap,
  markDynamicRemote,
  markStaticRemote,
  refreshRemoteModuleForEnvironment,
  LOAD_REMOTE_TAG,
} from './virtualRemotes';

export {
  getConcreteSharedImportSource,
  getLoadShareModulePath,
  getPreBuildLibImportId,
  getPreBuildShareItem,
  setWorkspaceEntryConditions,
  addTreeShakingGraphQuery,
  getTreeShakingGraphToken,
  getTreeShakingSharedProviderImportId,
  getTreeShakingSharedProviderName,
  hasTreeShakingSharedProvider,
  LOAD_SHARE_TAG,
  PREBUILD_TAG,
  TREE_SHAKING_PROVIDER_TAG,
  TREE_SHAKING_GRAPH_QUERY,
  stripTreeShakingGraphQuery,
  writeLoadShareModule,
  writePreBuildLibPath,
  refreshTreeShakingModules,
} from './virtualShared_preBuild';

export { generateExposes, getExposesCssMapPlaceholder } from './virtualExposes';

export function initVirtualModules(
  options: NormalizedModuleFederationOptions,
  environment: TargetEnvironment,
  remoteEntryId: string,
  enableSsrInit: boolean
) {
  writeLocalSharedImportMap(options);
  writeHostAutoInit(remoteEntryId, options, environment);
  writeRuntimeInitStatus(
    environment.isBundled,
    enableSsrInit,
    getHostAutoInitPath(options),
    options,
    getSsrRuntimeRemotes(options)
  );
}
