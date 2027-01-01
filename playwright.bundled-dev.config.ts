import { defineConfig } from '@playwright/test';
import config from './playwright.config';

/**
 * Runs the specs of playwright.config.ts against bundled dev servers of the latest Vite, also for
 * the examples that use an older version. A spec that checks the files of a build opts out with the
 * tag `@build`.
 *
 *   pnpm run e2e:bundled-dev
 */
const serve = (command: string, port: number) => ({
  command,
  url: `http://localhost:${port}`,
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
});

const VITE = '../../../node_modules/.bin/vite --experimentalBundle --strictPort --bypass-lock';
const bundle = (example: string, port: number, env = '') =>
  serve(`${env} pnpm --filter ${example} exec ${VITE} --port ${port}`, port);

export default defineConfig({
  ...config,
  grepInvert: /@build/,
  webServer: [
    bundle('multi-example-host', 5173),
    bundle('multi-example-remote', 4001),
    bundle('multi-example-dynamic-remote', 4002),
    bundle('multi-example-tests-remote', 4003),
    serve('pnpm --filter multi-example-webpack run start', 8080),
    serve('pnpm --filter multi-example-rspack run start', 8081),
    serve('pnpm --filter example-bundler-host run start:webpack', 8082),
    serve('pnpm --filter example-bundler-host run start:rspack', 8083),
    bundle('examples-vite-vite-host', 5175),
    bundle('examples-vite-vite-remote', 5176),
    bundle('examples-vite-vite-remote', 5177, 'REMOTE_INSTANCE=secondary REMOTE_PORT=5177'),
    bundle('examples-vite-vite-host', 5185, 'EAGER_SHARED=true'),
    bundle('examples-vite-runtime-register-host', 4175),
    bundle('examples-vite-runtime-register-remote', 4176),
  ],
});
