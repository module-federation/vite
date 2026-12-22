import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { version } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runEntryScan } from '../src/utils/nativeEntryScan';

describe.runIf(Number(version.split('.')[0]) >= 8)('native entry scan process', () => {
  let root: string;

  const scan = (aliases: Parameters<typeof runEntryScan>[0]['aliases']) =>
    runEntryScan({
      root,
      entryFiles: [],
      exposes: [],
      aliases,
      remotes: ['remote'],
      shared: { react: {} },
    });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mf-native-scan-process-'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(
      path.join(root, 'index.html'),
      '<script type="module" src="/src/main.ts"></script>'
    );
    writeFileSync(path.join(root, 'src/main.ts'), `import 'react'; import '~/app';`);
    writeFileSync(path.join(root, 'src/app.ts'), `import 'remote/App';`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('returns the federated imports from the child process', async () => {
    const aliases = [{ find: /^~\//, replacement: './src/' }];

    expect(await scan(aliases)).toEqual({
      hasJsxSource: false,
      imports: [
        { source: 'react', isPreloaded: true },
        { source: 'remote/App', isPreloaded: true },
      ],
    });
  });

  it('rejects when the scan fails', async () => {
    rmSync(root, { recursive: true, force: true });

    await expect(scan([])).rejects.toThrow('exited with code 1');
  });
});
