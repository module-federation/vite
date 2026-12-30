/**
 * Tells which generated modules the parse barrier must not wait for.
 *
 * They either wait for the barrier themselves or are imported by a module that does.
 */
import { findSharedKey } from '../utils/sharedKeyMatcher';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import {
  getHostAutoInitPath,
  PENDING_SHARES_TAG,
  LOAD_SHARE_TAG,
  LOCAL_SHARED_IMPORT_MAP_ID,
  REMOTE_ENTRY_ID,
  TREE_SHAKING_GRAPH_QUERY,
  TREE_SHAKING_PROVIDER_TAG,
} from './index';
import { getVirtualExposesId } from './virtualExposes';
import { getOwnedCachedLoadSharePkg } from './virtualShared_preBuild';

export function createParseBarrierFilter(options: NormalizedModuleFederationOptions) {
  const { shared } = options;
  const virtualExposesId = getVirtualExposesId(options);

  // These lead to the share's package. The wrappers of import: false shares wait for the
  // barrier themselves, and those of another instance can wait for a barrier that waits for this one.
  const isLocalShareWrapper = (id: string) => {
    const pkg = getOwnedCachedLoadSharePkg(id, options);
    const key = pkg && findSharedKey(pkg, shared);
    return !!key && shared[key].shareConfig.import !== false;
  };

  return (id: string) => {
    return (
      id.includes(getHostAutoInitPath(options)) ||
      id.includes(PENDING_SHARES_TAG) ||
      id.includes(REMOTE_ENTRY_ID) ||
      id.includes(virtualExposesId) ||
      id.includes(LOCAL_SHARED_IMPORT_MAP_ID) ||
      (id.includes(LOAD_SHARE_TAG) && !isLocalShareWrapper(id)) ||
      id.includes(TREE_SHAKING_PROVIDER_TAG) ||
      id.includes(TREE_SHAKING_GRAPH_QUERY)
    );
  };
}
