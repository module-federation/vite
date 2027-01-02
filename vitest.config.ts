import { readdirSync, readFileSync } from 'node:fs';
import type { version as ViteVersion } from 'vite';
import type { ProvidedContext } from 'vitest';
import { defineConfig, type ProjectConfig } from 'vitest/config';

const vitePackage = process.env.MFE_VITE_PACKAGE;
const { version } = (await import(vitePackage ?? 'vite')) as { version: typeof ViteVersion };
const viteMajor = Number.parseInt(version, 10);
const supportsBundledDev = viteMajor >= 8;

// See integration/helpers/ssr.ts. Older versions do not load remotes on the server in dev.
const ssrModes = [
  'build',
  ...(viteMajor >= 7 ? ['app-build'] : []),
  ...(viteMajor >= 8 ? ['dev', 'dev-bundled'] : []),
] as const;

const testsWithApps = readdirSync('integration')
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => `integration/${name}`)
  .filter((file) => /helpers\/(?:federation|recordPageLoad)'/.test(readFileSync(file, 'utf8')));

const createProject = (name: string, provide: Partial<ProvidedContext>, test: ProjectConfig) => ({
  extends: true as const,
  test: { ...test, name, provide },
});

export default defineConfig({
  resolve: vitePackage
    ? {
        alias: [{ find: /^vite(?=\/|$)/, replacement: vitePackage }],
      }
    : undefined,
  test: {
    globals: true,
    testTimeout: 30_000,
    env: {
      MFE_VITE_NO_TEST_ENV_CHECK: 'true',
    },
    // vm.SourceTextModule (used by the ssrEntryLoader 'vm' strategy) is gated
    // behind this flag; the vm strategy tests skip themselves when it's absent.
    execArgv: ['--experimental-vm-modules'],
    // Counts the code that runs in the servers of the test apps too: see integration/helpers/coverage.ts.
    coverage: {
      provider: 'istanbul',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'html', 'json'],
      reportsDirectory: 'reports/coverage',
    },
    projects: [
      createProject('unit', { bundledDev: false }, { include: ['src/**/*.test.ts'] }),
      createProject(
        'integration',
        { bundledDev: false },
        {
          include: ['integration/*.test.ts'],
          exclude: ['integration/bundled-dev*'],
        }
      ),
      ...(supportsBundledDev
        ? [createProject('bundled-dev', { bundledDev: true }, { include: testsWithApps })]
        : []),
      ...ssrModes.map((ssrMode) =>
        createProject(
          `ssr-${ssrMode}`,
          { bundledDev: false, ssrMode },
          {
            pool: 'threads',
            expect: { poll: { timeout: 10_000 } },
            // Vite keeps the value of Vitest otherwise, and builds React code for development.
            env: { NODE_ENV: ssrMode.startsWith('dev') ? 'development' : 'production' },
            include: [
              'integration/ssr/!(*.build|*.dev).test.ts',
              ...(ssrMode === 'build' || ssrMode === 'dev'
                ? [`integration/ssr/*.${ssrMode}.test.ts`]
                : []),
            ],
          }
        )
      ),
    ],
  },
});
