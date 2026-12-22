import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type PluginOption, resolveConfig, version } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe.runIf(Number(version.split('.')[0]) >= 8)('native entry scan process', () => {
  let root: string;

  const startWithBuiltPlugin = async () => {
    const { federation } = (await import(path.resolve('lib/index.js'))) as {
      federation(options: object): PluginOption;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          federation({
            name: 'host',
            dts: false,
            shared: { react: {} },
            experiments: { rolldownNativeScan: true },
          }),
        ],
      },
      'serve'
    );

    return warn.mock.calls.flat().filter((message) => /rolldownNativeScan/.test(String(message)));
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mf-native-scan-process-'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(
      path.join(root, 'index.html'),
      '<script type="module" src="/src/main.ts"></script>'
    );
    writeFileSync(path.join(root, 'src/main.ts'), `import 'react';`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('scans in the process shipped with the package', async () => {
    expect(await startWithBuiltPlugin()).toEqual([]);
  });

  it('falls back to the JavaScript scan when the process fails', async () => {
    rmSync(root, { recursive: true, force: true });

    expect(await startWithBuiltPlugin()).toEqual([
      expect.stringContaining('the scan process exited with code 1'),
    ]);
  });
});
