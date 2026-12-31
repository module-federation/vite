import type { KnipConfig } from 'knip';

const config: KnipConfig = ({ production }) => ({
  // Examples and fixtures are wired up through federation config, which knip can't follow.
  ignoreWorkspaces: ['examples/**', '.github/publish-ci/*', 'integration/fixtures/**'],
  // Tests are excluded in production mode. An export that isn't used in its own file either
  // only exists for tests.
  ignoreExportsUsedInFile: production,
  treatConfigHintsAsErrors: true,
  workspaces: {
    '.': {
      // Entries come from package.json, tsdown, vitest and playwright configs.
      project: [
        'src/**/*.ts!',
        '!src/**/__tests__/**!',
        'integration/**/*.{ts,vue}',
        '!integration/fixtures/**',
        'e2e/**/*.ts',
        'scripts/**/*.js',
        '*.ts',
      ],
      // Imported by integration fixtures.
      ignoreDependencies: ['mock-shared-dep'],
    },
  },
  ignoreIssues: {
    // Served by the preview server.
    'e2e/vite-vite/tests/external-runtime.spec.ts': ['unresolved'],
    // Resolved from an example's node_modules.
    'integration/ssr-vm-reentrant-linking.test.ts': ['unlisted'],
    // Knip reads the example import in a JSDoc comment as a real one.
    'src/utils/ssrEntryLoader.ts': ['unresolved'],
  },
});

export default config;
