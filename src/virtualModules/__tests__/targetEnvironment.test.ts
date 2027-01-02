import { describe, expect, it } from 'vitest';
import type { HookContext, ViteConfig } from '../../utils/viteTypes';
import { getClientEnvironment, getTargetEnvironment, isSsrBuild } from '../targetEnvironment';

const nodeConditions = ['node', 'import', 'module', 'default'];
const browserConditions = ['browser', 'import', 'module', 'default'];
const vite5Context = {} as HookContext;

const createConfig = (command: 'build' | 'serve', ssr = false) =>
  ({ command, isProduction: command === 'build', build: { ssr } }) as unknown as ViteConfig;

describe('getTargetEnvironment', () => {
  it('uses the conditions and extensions of the environment that runs the hook', () => {
    const context = {
      environment: {
        name: 'worker',
        config: { resolve: { conditions: ['workerd'], extensions: ['.worker.js'] } },
      },
    } as unknown as HookContext;

    expect(getTargetEnvironment(createConfig('serve'), context)).toEqual({
      isBundled: false,
      runsBeforeInit: false,
      exportConditions: ['workerd', 'import', 'default'],
      resolveExtensions: ['.worker.js'],
    });
  });

  it.each([
    { name: 'a client build', config: createConfig('build'), expected: browserConditions },
    { name: 'an SSR build', config: createConfig('build', true), expected: nodeConditions },
    {
      name: 'a client request in dev when build.ssr is set',
      config: createConfig('serve', true),
      expected: browserConditions,
    },
    {
      name: 'a server request in dev',
      config: createConfig('serve'),
      ssr: true,
      expected: nodeConditions,
    },
  ])('picks the conditions for $name in Vite 5', ({ config, ssr, expected }) => {
    expect(getTargetEnvironment(config, vite5Context, { ssr }).exportConditions).toEqual(expected);
  });
});

const keepsExports = { preserveEntrySignatures: 'strict' };

it.each([
  { config: { command: 'build', build: {} }, expected: false },
  { config: { command: 'build', build: { rollupOptions: keepsExports } }, expected: true },
  {
    config: { command: 'build', build: { ssr: true, rollupOptions: keepsExports } },
    expected: false,
  },
  { config: { command: 'serve', appType: 'spa' }, expected: false },
  { config: { command: 'serve', appType: 'custom' }, expected: true },
])('runs modules before init with $config: $expected', ({ config, expected }) => {
  const environment = getTargetEnvironment(config as unknown as ViteConfig, vite5Context);

  expect(environment.runsBeforeInit).toBe(expected);
});

describe('with experimental.bundledDev', () => {
  it('bundles the client in dev, but not the other environments', () => {
    const config = { experimental: { bundledDev: true } };
    const client = { environment: { name: 'client', config: { isBundled: true } } };
    const ssr = { environment: { name: 'ssr', config: { isBundled: false } } };

    expect(getClientEnvironment(config, 'serve').isBundled).toBe(true);
    expect(getTargetEnvironment(createConfig('serve'), client as HookContext).isBundled).toBe(true);
    expect(getTargetEnvironment(createConfig('serve'), ssr as HookContext).isBundled).toBe(false);
  });
});

describe('isSsrBuild', () => {
  it.each([
    { command: 'build', ssr: true, expected: true },
    { command: 'build', ssr: false, expected: false },
    { command: 'serve', ssr: true, expected: false },
  ] as const)('is $expected for $command with build.ssr=$ssr', ({ command, ssr, expected }) => {
    expect(isSsrBuild(createConfig(command, ssr))).toBe(expected);
  });
});
