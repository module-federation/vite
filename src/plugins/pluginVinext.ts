/**
 * Adapts federation to Vinext.
 *
 * - `pluginVinextReactServerAlias` points the JSX runtimes of server builds at the files of React.
 * - `pluginVinextRscPreload` corrects the preload hints for stylesheets in RSC payloads.
 */
import { createRequire } from 'module';
import * as path from 'node:path';
import { pathToFileURL } from 'url';
import { hasPackageDependency } from '../utils/packageUtils';
import type { VitePlugin } from '../utils/viteTypes';
import { isOutputChunk } from '../utils/bundleHelpers';

function normalizeVinextRscPreloadHints(code: string): string {
  return code
    .replace(/(:HL\[[^\]\n]*?,)"stylesheet"/g, '$1"style"')
    .replace(/(:HL\[[^\]\n]*?,)\\"stylesheet\\"/g, '$1\\"style\\"');
}

export function pluginVinextReactServerAlias(): VitePlugin[] {
  if (!hasPackageDependency('vinext')) return [];

  return [
    {
      name: 'module-federation-vinext-react-server-build-alias',
      apply: 'build',
      enforce: 'pre',
      resolveId: {
        cache: true,
        handler(id) {
          const reactServerEntryMap: Record<string, string> = {
            'react/jsx-runtime': 'react/cjs/react-jsx-runtime.production.js',
            'react/jsx-dev-runtime': 'react/cjs/react-jsx-dev-runtime.production.js',
            'react/compiler-runtime': 'react/cjs/react-compiler-runtime.production.js',
          };
          if (!(id in reactServerEntryMap)) return;
          const environmentName = this.environment?.name;
          if (!environmentName || environmentName === 'client') return;

          const target = reactServerEntryMap[id];
          const projectRequire = createRequire(
            pathToFileURL(path.join(process.cwd(), 'package.json'))
          );
          const reactPackageJson = projectRequire.resolve('react/package.json');
          return path.join(path.dirname(reactPackageJson), target.replace(/^react\//, ''));
        },
      },
    },
  ];
}

export function pluginVinextRscPreload(): VitePlugin {
  return {
    name: 'module-federation-vinext-fix-rsc-preload-as',
    enforce: 'post',
    configureServer(server) {
      if (!hasPackageDependency('vinext')) return;

      server.middlewares.use((req, res, next) => {
        if (!req.headers.accept?.includes('text/html')) {
          next();
          return;
        }

        const chunks: Buffer[] = [];
        const end = res.end.bind(res);

        res.write = (chunk: any) => {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        };

        res.end = (chunk: any, ...args: any[]) => {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = normalizeVinextRscPreloadHints(Buffer.concat(chunks).toString());
          return end(body, ...args);
        };

        next();
      });
    },
    generateBundle(_, bundle, _isWrite) {
      if (!hasPackageDependency('vinext')) return;

      for (const chunk of Object.values(bundle)) {
        if (!isOutputChunk(chunk)) continue;
        if (!chunk.code.includes('case"L"')) continue;

        chunk.code = chunk.code.replace(
          /case"L":(\w+)=(\w+)\[0\],(\w+)=\2\[1\],\2\.length===3\?(\w+)\.L\(\1,\3,\2\[2\]\):\4\.L\(\1,\3\)/g,
          'case"L":$1=$2[0],$3=$2[1],$3==="stylesheet"&&($3="style"),$2.length===3?$4.L($1,$3,$2[2]):$4.L($1,$3)'
        );
      }
    },
  };
}
