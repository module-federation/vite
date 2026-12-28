import { resolve } from 'path';
import { build, type BuildOptions } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';
import { federation } from '../src/index';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { FIXTURES } from './helpers/build';

const fixtureFile = (file: string) => resolve(FIXTURES, 'css-remote', file);
const widget = { import: fixtureFile('exposed-module.js') };
const noSplit = { cssCodeSplit: false };

afterEach(() => vi.restoreAllMocks());

it.each<{
  name: string;
  warnings: number;
  buildOptions?: BuildOptions;
  mfOptions?: Partial<ModuleFederationOptions>;
}>([
  { name: 'cssCodeSplit: false', buildOptions: noSplit, warnings: 1 },
  {
    name: 'lib mode',
    buildOptions: { lib: { entry: fixtureFile('entry.js'), formats: ['es'], fileName: 'lib' } },
    warnings: 1,
  },
  { name: 'the default cssCodeSplit', warnings: 0 },
  { name: 'bundleAllCSS', buildOptions: noSplit, mfOptions: { bundleAllCSS: true }, warnings: 0 },
  {
    name: 'a manual expose that gets its CSS URL',
    buildOptions: noSplit,
    mfOptions: { exposes: { './widget': { ...widget, cssInjection: 'manual' } } },
    warnings: 0,
  },
  {
    name: 'exposes without CSS',
    buildOptions: noSplit,
    mfOptions: { exposes: { './widget': fixtureFile('entry.js') } },
    warnings: 0,
  },
  {
    name: 'an SSR build',
    buildOptions: { ...noSplit, ssr: widget.import, ssrEmitAssets: true },
    warnings: 0,
  },
])(
  'warns $warnings time(s) about lost expose CSS with $name',
  async ({ warnings, buildOptions, mfOptions }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await build({
      root: resolve(FIXTURES, 'css-remote'),
      logLevel: 'silent',
      build: { write: false, target: 'chrome89', ...buildOptions },
      plugins: [
        federation({
          name: 'cssRemote',
          filename: 'remoteEntry.js',
          dts: false,
          exposes: { './widget': widget },
          ...mfOptions,
        }),
      ],
    });

    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages.filter((message) => message.includes('bundleAllCSS: true'))).toHaveLength(
      warnings
    );
  }
);
