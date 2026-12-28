import { resolve } from 'path';
import { build, mergeConfig, type InlineConfig, type Rollup } from 'vite';
import { federation } from '../../src/index';

export const FIXTURES = resolve(__dirname, '../fixtures');

export type FederationOptions = Parameters<typeof federation>[0];

export interface BuildFixtureOptions {
  /**
   * @default 'basic-remote'
   */
  fixture?: string;
  mfOptions?: Partial<FederationOptions> | Partial<FederationOptions>[];
  viteConfig?: InlineConfig;
}

export function getBuildOutput(result: Awaited<ReturnType<typeof build>>): Rollup.RollupOutput {
  if (Array.isArray(result) || !('output' in result)) throw new Error('Expected a single output');
  return result;
}

export async function buildFixture(opts?: BuildFixtureOptions): Promise<Rollup.RollupOutput> {
  const { fixture = 'basic-remote', mfOptions, viteConfig } = opts ?? {};

  const defaultMfOptions = {
    name: 'basicRemote',
    filename: 'remoteEntry.js',
    exposes: {},
    shared: {},
    dts: false,
  } satisfies FederationOptions;

  const plugins = (Array.isArray(mfOptions) ? mfOptions : [mfOptions]).map((options) =>
    federation({ ...defaultMfOptions, ...options })
  );

  const defaultViteConfig: InlineConfig = {
    root: resolve(FIXTURES, fixture),
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      target: 'chrome89',
    },
  };

  return getBuildOutput(
    await build({ ...mergeConfig(defaultViteConfig, viteConfig ?? {}), plugins })
  );
}
