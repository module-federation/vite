import { describe, expect, it } from 'vitest';
import { bindContainerScope, runInContainerScope } from '../containerScope';
import { getPackageDetectionCwd, setPackageDetectionCwd } from '../packageUtils';

describe('containerScope', () => {
  it('keeps the settings of parallel containers apart from the process', async () => {
    const processCwd = getPackageDetectionCwd();
    const start = (cwd: string) =>
      runInContainerScope({}, async () => {
        await Promise.resolve();
        setPackageDetectionCwd(cwd);
        await Promise.resolve();
        return getPackageDetectionCwd();
      });

    expect(await Promise.all([start('/catalog'), start('/cart')])).toEqual(['/catalog', '/cart']);
    expect(getPackageDetectionCwd()).toBe(processCwd);
  });

  it('runs a bound callback in the scope it was bound in', () => {
    const getCwd = runInContainerScope({ packageDetectionCwd: '/catalog' }, () =>
      bindContainerScope(getPackageDetectionCwd)
    );

    expect(runInContainerScope({ packageDetectionCwd: '/cart' }, getCwd)).toBe('/catalog');
  });
});
