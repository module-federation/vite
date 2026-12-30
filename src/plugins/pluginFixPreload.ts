/**
 * Lets the preloads of a remote load from the server of the remote.
 *
 * Vite's preload helper adds the base path of the page to a file name. For a remote, that is the
 * page of the host.
 */
import * as path from 'node:path';
import { normalizePathForImport } from '../utils/buildPaths';
import {
  isRemoteContainer,
  resolveDisableAssetsAnalyze,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import type { VitePlugin } from '../utils/viteTypes';
import { isOutputChunk } from '../utils/bundleHelpers';

const UNSAFE_JS_SOURCE_CHAR_MAP: Record<string, string> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '/': '\\u002F',
  '\\': '\\\\',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\0': '\\0',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function escapeUnsafeJsSourceChars(str: string): string {
  return str.replace(/[<>/\\\b\f\n\r\t\0\u2028\u2029]/g, (char) => {
    return UNSAFE_JS_SOURCE_CHAR_MAP[char] ?? char;
  });
}

export default function pluginFixPreload(options: NormalizedModuleFederationOptions): VitePlugin[] {
  if (!isRemoteContainer(options)) return [];

  let disablePreload = false;

  return [
    {
      name: 'module-federation-fix-preload',
      enforce: 'post',
      apply: 'build',
      config() {
        // Build-only plugin, so the serve-time default (disable when unset) never applies.
        disablePreload = resolveDisableAssetsAnalyze(options.manifest, false);
      },
      generateBundle(_outputOptions, bundle, _isWrite) {
        if (disablePreload) return;

        for (const chunk of Object.values(bundle)) {
          if (!isOutputChunk(chunk)) continue;
          if (!chunk.code.includes('modulepreload')) continue;
          const chunkDir = path.dirname(chunk.fileName);
          const prefixToRoot =
            chunkDir === '.' ? '' : `${normalizePathForImport(path.relative(chunkDir, '.'))}/`;
          const replacementExpr = prefixToRoot
            ? `${escapeUnsafeJsSourceChars(JSON.stringify(prefixToRoot))}+$1`
            : '$1';
          // Match Vite's preload helper asset URL function across minifiers:
          //   Vite 8+:  t=function(e){return`/`+e}
          //   esbuild (Vite 5-7): const o=e=>"/"+e  or  o=function(e){return"/"+e}
          //   terser:             o=function(e,t){return'/'+e}
          // Replace with import.meta.url-based resolution so assets
          // resolve against the module's own origin, not the page origin.
          const replacement = `=function($1){return new URL(${replacementExpr},import.meta.url).href}`;
          // Arrow function: e=>"/"+e or (e)=>"/"+e or (e,t)=>"/"+e
          // The string literal must start with "/" to avoid matching unrelated
          // functions like Stencil's getScopeId: (e,t)=>"sc-"+e.$tagName$
          const replaced = chunk.code.replace(
            /=\s*\(?(\w+)(?:,\w+)?\)?\s*=>\s*[`"'][./][^`"']*[`"']\s*\+\s*\1/,
            replacement
          );
          if (replaced !== chunk.code) {
            chunk.code = replaced;
            continue;
          }
          // Function expression: function(e){return"/"+e} (1 or 2 params)
          chunk.code = chunk.code.replace(
            /=\s*function\((\w+)(?:,\w+)?\)\s*\{\s*return\s*[`"'][./][^`"']*[`"']\s*\+\s*\1;?\s*\}/,
            replacement
          );
          chunk.code = chunk.code.replace(
            /=function\((\w+)(?:,\w+)?\)\{return new URL\("\.\.\/"\+\1,import\.meta\.url\)\.href\}/,
            replacement
          );
          chunk.code = chunk.code.replace(
            /new URL\("\.\.\/"\+(\w+),import\.meta\.url\)\.href/g,
            `new URL(${replacementExpr},import.meta.url).href`
          );
        }
      },
    },
  ];
}
