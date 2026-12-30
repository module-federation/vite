import path from 'node:path';
import { createLogger, version as viteVersion } from 'vite';
import { expect, it } from 'vitest';
import { buildFixture, FIXTURES } from './helpers/build';

it(`does not warn about its own imports of the shared map (Vite ${viteVersion})`, async () => {
  const warnings: string[] = [];
  const customLogger = createLogger('warn');
  customLogger.warn = (message) => void warnings.push(message);
  customLogger.warnOnce = customLogger.warn;

  await buildFixture({
    fixture: 'shared-remote',
    mfOptions: {
      exposes: { './exposed': path.resolve(FIXTURES, 'shared-remote/exposed-module.js') },
      shared: { 'mock-shared-dep': {} },
    },
    viteConfig: { customLogger, logLevel: 'warn' },
  });

  expect(warnings.filter((message) => message.includes('dynamically imported'))).toEqual([]);
});
