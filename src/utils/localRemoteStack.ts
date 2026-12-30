import { SourceMap, type SourceMapPayload } from 'node:module';
import * as path from 'node:path';
import { normalizePath } from 'vite';
import type { DevServer } from './viteTypes';

type ModuleGraph = NonNullable<DevServer['environments']>['client']['moduleGraph'];

/** The modules that a local remote's server serves under `base`. */
interface ServedModules {
  base: string;
  moduleGraph: Pick<ModuleGraph, 'urlToModuleMap'>;
}

/** The URL that ends a stack frame, its path with the query, the line and the column. */
const FRAME_URL_RE = /(https?:\/\/[^/\s]+(\/\S*)):(\d+):(\d+)(?=\)?$)/gm;
/** The parameters that Vite adds to the URLs of modules, but not to those in its module graph. */
const VITE_PARAMS_RE = /(?<=[?&])(?:t=\d+|import=?)(?:&|$)/g;

/** Parsing the map of a large package takes over 10 ms, and a stack has many frames of it. */
const sourceMaps = new WeakMap<object, SourceMap>();

function getSourceMap(map: object): SourceMap {
  let sourceMap = sourceMaps.get(map);
  if (!sourceMap) {
    sourceMap = new SourceMap(map as SourceMapPayload);
    sourceMaps.set(map, sourceMap);
  }
  return sourceMap;
}

function getModule({ base, moduleGraph }: ServedModules, pathname: string) {
  try {
    const url = decodeURI(pathname.slice(base.length - 1));
    return moduleGraph.urlToModuleMap.get(url.replace(VITE_PARAMS_RE, '').replace(/[?&]$/, ''));
  } catch {
    // Not a URL of this server: a page can throw an error with any stack.
    return undefined;
  }
}

/**
 * Replaces the URLs of local remotes in a browser stack with the original files and positions.
 * Frames without an original position stay as they are, and so do those of `otherServers`: the
 * directories that the host loads its other remotes from, which can have local remotes themselves.
 */
export function resolveLocalRemoteStack(
  stack: string,
  remotes: readonly ServedModules[],
  otherServers: readonly string[]
): string {
  return stack.replace(FRAME_URL_RE, (frame, url: string, pathname: string, line, column) => {
    const remote = remotes.find(({ base }) => pathname.startsWith(base));
    if (!remote || otherServers.some((directory) => url.startsWith(directory))) return frame;
    const module = getModule(remote, pathname);
    // Virtual modules have no file, and a module that changed since has no result.
    if (!module?.file || !path.isAbsolute(module.file) || !module.transformResult) return frame;

    let { file } = module;
    let position = `${line}:${column}`;
    const { map } = module.transformResult;
    if (map) {
      const origin = map.mappings && getSourceMap(map).findEntry(+line - 1, +column - 1);
      if (!origin || !('originalSource' in origin) || !origin.originalSource) return frame;
      // Without a mapping in this line, Node returns the last one before it.
      if (origin.generatedLine !== +line - 1) return frame;
      file = normalizePath(path.resolve(path.dirname(file), origin.originalSource));
      position = `${origin.originalLine + 1}:${origin.originalColumn + 1}`;
    }
    // The query keeps the file apart from a module of the host with the same path. Vite would map
    // the position again with that module's source map, or remember that the module has none.
    return `${file}?remote:${position}`;
  });
}
