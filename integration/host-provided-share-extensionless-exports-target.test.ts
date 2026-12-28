import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, createServer, version as viteVersion, type UserConfig } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { federation } from '../src';
import { getBuildOutput } from './helpers/build';

// The app shares `lib/` with `import: false`. There is no local copy and the host is
// providing it at runtime. The "source" export uses an extensionless mapping to point
// at TS sources directly. We look for emulation of Vite's `resolve.extensions` behavior
// in resolving which files are being shared and the generation of the loadShare stub.
const LIB_PACKAGE_JSON = JSON.stringify({
  name: 'lib',
  version: '1.0.0',
  type: 'module',
  exports: {
    './*': { source: './src/*', default: './dist/*.js' },
  },
});

const viteMajor = Number(viteVersion.split('.')[0]);

const scenarios: {
  name: string;
  libFiles: Record<string, string>;
  resolve: UserConfig['resolve'];
  // Vite 5 has no per-environment config in the load hook, so a project's
  // resolve.extensions is not used there. The default extensions still are.
  needsVite6Plus?: boolean;
}[] = [
  {
    name: 'with the default resolve.extensions',
    libFiles: {
      // Only the source exists: an unbuilt workspace package.
      'src/context/snapshots.ts': `export const createSnapshot = () => 'snapshot';\n`,
    },
    resolve: { conditions: ['source'] },
  },
  {
    name: 'with a project resolve.extensions that changes which file is chosen',
    libFiles: {
      // Vite's default order would pick the .js file, which lacks createSnapshot.
      'src/context/snapshots.js': `export const fromJs = 'js';\n`,
      'src/context/snapshots.ts': `export const createSnapshot = () => 'snapshot';\n`,
    },
    resolve: { conditions: ['source'], extensions: ['.ts', '.js'] },
    needsVite6Plus: true,
  },
];

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function createProject(libFiles: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), 'mf-import-false-extensionless-'));
  roots.push(root);
  await writeFiles(root, {
    'package.json': JSON.stringify({ name: 'consumer', type: 'module' }),
    'index.html': '<script type="module" src="/src/main.ts"></script>\n',
    'src/main.ts': `import { createSnapshot } from 'lib/context/snapshots';
document.body.textContent = createSnapshot();
`,
    'node_modules/lib/package.json': LIB_PACKAGE_JSON,
    ...Object.fromEntries(
      Object.entries(libFiles).map(([file, content]) => [`node_modules/lib/${file}`, content])
    ),
  });
  return root;
}

const federationPlugin = () =>
  federation({
    name: 'consumer',
    filename: 'remoteEntry.js',
    dts: false,
    shared: {
      'lib/': { import: false, singleton: true, requiredVersion: '^1.0.0' },
    },
  });

describe.each(scenarios)(
  'host-provided share (import: false) of a package whose exports target has no file extension, $name',
  ({ libFiles, resolve, needsVite6Plus }) => {
    it.skipIf(needsVite6Plus && viteMajor < 6)(
      're-exports the named exports Vite resolves (dev)',
      async () => {
        const root = await createProject(libFiles);
        const server = await createServer({
          root,
          configFile: false,
          logLevel: 'silent',
          server: { middlewareMode: true },
          resolve,
          optimizeDeps: { noDiscovery: true },
          plugins: [federationPlugin()],
        });
        try {
          // Resolve the import the way main.ts would, to get the loadShare module id.
          const resolved = await server.pluginContainer.resolveId(
            'lib/context/snapshots',
            path.join(root, 'src/main.ts')
          );
          expect(resolved?.id).toContain('__loadShare__');
          const loadShare = await server.transformRequest(resolved!.id);
          expect(loadShare?.code).toMatch(/export\s*\{[^}]*\bas createSnapshot\b/);
        } finally {
          await server.close();
        }
      }
    );

    it('builds an app that imports a named export of the share', async () => {
      const root = await createProject(libFiles);
      // Implicitly checking this doesn't throw with MISSING_EXPORT
      const output = getBuildOutput(
        await build({
          root,
          configFile: false,
          logLevel: 'silent',
          resolve,
          build: { write: false, minify: false, target: 'chrome89' },
          plugins: [federationPlugin()],
        })
      );

      expect(output.output.some((item) => item.type === 'chunk' && item.isEntry)).toBe(true);
    });
  }
);
