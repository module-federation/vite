import { readdirSync, readFileSync } from 'node:fs';
import type { version as ViteVersion } from 'vite';
import { defineConfig, type ProjectConfig } from 'vitest/config';

const vitePackage = process.env.MFE_VITE_PACKAGE;
const { version } = (await import(vitePackage ?? 'vite')) as { version: typeof ViteVersion };
const supportsBundledDev = Number.parseInt(version, 10) >= 8;

const testsWithApps = readdirSync('integration')
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => `integration/${name}`)
  .filter((file) => /helpers\/(?:federation|recordPageLoad)'/.test(readFileSync(file, 'utf8')));

const createProject = (name: string, bundledDev: boolean, test: ProjectConfig) => ({
  extends: true as const,
  test: { ...test, name, provide: { bundledDev } },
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
    projects: [
      createProject('unit', false, { include: ['src/**/*.test.ts'] }),
      createProject('integration', false, {
        include: ['integration/*.test.ts'],
        exclude: ['integration/bundled-dev*'],
      }),
      ...(supportsBundledDev
        ? [createProject('bundled-dev', true, { include: testsWithApps })]
        : []),
    ],
  },
});
