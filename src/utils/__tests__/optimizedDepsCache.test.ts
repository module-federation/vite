import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { hasClientDepsOptimizer, readOptimizedDepVirtualIds } from '../optimizedDepsCache';

const MOUNT_ID =
  'virtual:mf:__mfe_internal__app__mf_owner__1__loadShare__react_mf_2_dom_mf_1_client__loadShare__.js';
const REACT_ID = 'virtual:mf:__mfe_internal__app__mf_owner__1__loadShare__react__loadShare__.js';

let cacheDir: string;

afterEach(async () => {
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function writeDeps(files: Record<string, string>) {
  cacheDir = await mkdtemp(path.join(tmpdir(), 'mf-optimized-deps-'));
  await mkdir(path.join(cacheDir, 'deps'));
  await Promise.all(
    Object.entries(files).map(([file, code]) => writeFile(path.join(cacheDir, 'deps', file), code))
  );
}

describe('readOptimizedDepVirtualIds', () => {
  it('collects the virtual ids imported by optimized entries and their chunks', async () => {
    await writeDeps({
      '_metadata.json': JSON.stringify({
        optimized: {
          'mount-lib': { src: '../../mount-lib/index.js', file: 'mount-lib.js' },
          lodash: { src: '../../lodash/index.js', file: 'lodash.js' },
        },
        chunks: { 'chunk-abc': { file: 'chunk-abc.js' } },
      }),
      'mount-lib.js': `import { createRoot } from "${MOUNT_ID}";\nexport { createRoot };\n`,
      'chunk-abc.js': `import * as __mfShared from '${REACT_ID}';\nimport '${REACT_ID}';\n`,
      'lodash.js': 'export const chunk = () => [];\n',
      // Not listed in the metadata, so not part of the committed cache.
      'stale.js': `import "virtual:mf:__mfe_internal__app__mf_owner__1__loadShare__vue__loadShare__.js";\n`,
    });

    expect((await readOptimizedDepVirtualIds(cacheDir)).sort()).toEqual(
      [MOUNT_ID, REACT_ID].sort()
    );
  });

  it('returns no ids without committed metadata', async () => {
    await writeDeps({ 'mount-lib.js': `import "${MOUNT_ID}";\n` });

    expect(await readOptimizedDepVirtualIds(cacheDir)).toEqual([]);
  });

  it('skips listed files that are missing', async () => {
    await writeDeps({
      '_metadata.json': JSON.stringify({ optimized: { gone: { file: 'gone.js' } } }),
    });

    expect(await readOptimizedDepVirtualIds(cacheDir)).toEqual([]);
  });
});

describe('hasClientDepsOptimizer', () => {
  it('reads the client environment optimizer on Vite 6+', () => {
    const config = {};
    expect(
      hasClientDepsOptimizer({ config, environments: { client: { depsOptimizer: {} } } })
    ).toBe(true);
    // Disabled optimizer or Vite 8 bundled dev.
    expect(hasClientDepsOptimizer({ config, environments: { client: {} } })).toBe(false);
  });

  it('follows the optimizeDeps config on Vite 5', () => {
    expect(hasClientDepsOptimizer({ config: { optimizeDeps: {} } })).toBe(true);
    expect(hasClientDepsOptimizer({ config: { optimizeDeps: { noDiscovery: true } } })).toBe(false);
    expect(
      hasClientDepsOptimizer({
        config: { optimizeDeps: { noDiscovery: true, include: ['react'] } },
      })
    ).toBe(true);
  });
});
