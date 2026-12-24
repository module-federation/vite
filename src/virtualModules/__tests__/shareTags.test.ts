import { describe, expect, it } from 'vitest';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import {
  getReactIslandClientImportId,
  getReactIslandServerImportId,
} from '../../utils/reactIsland';
import { FEDERATION_ID_RE, LOAD_SHARE_TAG, PREBUILD_TAG } from '../shareTags';
import { getVirtualExposesId } from '../virtualExposes';
import { getVirtualExposesSSRId } from '../virtualExposesSSR';
import {
  getHostAutoInitPath,
  getPendingSharesPath,
  getRemoteEntryId,
  getResolvedLocalSharedImportMapId,
} from '../virtualRemoteEntry';
import { getRemoteEntrySSRId, getSsrHostInitId } from '../virtualRemoteEntrySSR';
import { LOAD_REMOTE_TAG } from '../virtualRemotes';
import { getRuntimeInitStatusImportId } from '../virtualRuntimeInitStatus';

describe('FEDERATION_ID_RE', () => {
  const options = getDefaultMockOptions();

  it.each([
    LOAD_REMOTE_TAG,
    LOAD_SHARE_TAG,
    PREBUILD_TAG,
    getHostAutoInitPath(options),
    getPendingSharesPath(options),
    getReactIslandClientImportId('remote/Button'),
    getReactIslandServerImportId('remote/Button'),
    getRemoteEntryId(options),
    getRemoteEntrySSRId(options),
    getResolvedLocalSharedImportMapId(options),
    getRuntimeInitStatusImportId(options),
    getSsrHostInitId(options),
    getVirtualExposesId(options),
    getVirtualExposesSSRId(options),
  ])('matches generated id %s', (id) => {
    expect(FEDERATION_ID_RE.test(id)).toBe(true);
  });

  it.each(['react', '/src/virtual.ts', '/node_modules/react/index.js'])(
    'does not match %s',
    (id) => {
      expect(FEDERATION_ID_RE.test(id)).toBe(false);
    }
  );
});
