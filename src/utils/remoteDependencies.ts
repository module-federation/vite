import { readFileSync } from 'node:fs';
import * as vite from 'vite';
import { findModuleImportDescriptors, getScannableModuleSource } from './htmlEntryUtils';
import { isNodeModulePath } from './pathNormalization';
import { getRemoteRequest } from '../virtualModules/virtualRemotes';

interface ResolveContext {
  resolve(source: string, importer?: string): Promise<{ id?: string } | null | undefined>;
  getModuleInfo: vite.Rollup.PluginContext['getModuleInfo'];
}

interface ModuleEdges {
  remotes: string[];
  staticImports: string[];
  dynamicImports: string[];
}

export type RemoteDependencyCache = Map<string, Promise<ModuleEdges>>;

function collectImportSources(code: string): Array<{ source: string; dynamic: boolean }> {
  const sources = new Map<string, boolean>();

  for (const { source, kind, syntax, typeOnly } of findModuleImportDescriptors(code)) {
    if (syntax !== 'import' || typeOnly) continue;
    const dynamic = kind === 'dynamic';
    sources.set(source, (sources.get(source) ?? true) && dynamic);
  }

  return Array.from(sources, ([source, dynamic]) => ({ source, dynamic })).sort((a, b) =>
    a.source.localeCompare(b.source)
  );
}

function shouldScanResolvedImport(id: string): boolean {
  if (!id || id.includes('\0')) return false;
  if (isNodeModulePath(id)) return false;
  return /\.(?:[cm]?[jt]sx?|vue|svelte)(?:\?|$)/.test(id);
}

const TS_MODULE_RE = /\.[cm]?tsx?$/;

/**
 * The module as Vite's TypeScript transform leaves it. A value-style import used only as a type
 * (`import { Props } from 'remote/Widget'`) is dropped there, so it loads nothing at runtime.
 * `transformWithOxc` is Vite 8+; `transformWithEsbuild` needs esbuild, which Vite 8 no longer ships.
 */
async function withoutTypeOnlyImports(id: string, code: string): Promise<string> {
  if (!TS_MODULE_RE.test(id)) return code;
  const { transformWithOxc } = vite as { transformWithOxc?: typeof vite.transformWithOxc };
  try {
    const result = transformWithOxc
      ? await transformWithOxc(code, id, { jsx: 'preserve' })
      : await vite.transformWithEsbuild(code, id, { jsx: 'preserve' });
    return result.code;
  } catch {
    return code;
  }
}

async function readModuleEdges(
  ctx: ResolveContext,
  id: string,
  isRemoteImport: (source: string) => boolean
): Promise<ModuleEdges> {
  let code: string;
  try {
    code = getScannableModuleSource(id, readFileSync(id, 'utf8'));
  } catch {
    return { remotes: [], staticImports: [], dynamicImports: [] };
  }
  let sources = collectImportSources(code);
  // Only a remote import can change the result, so most modules skip the transform.
  if (sources.some(({ source }) => isRemoteImport(source))) {
    sources = collectImportSources(await withoutTypeOnlyImports(id, code));
  }

  const edges: ModuleEdges = { remotes: [], staticImports: [], dynamicImports: [] };
  for (const { source, dynamic } of sources) {
    if (isRemoteImport(source)) {
      if (!dynamic) edges.remotes.push(source);
      continue;
    }

    // Value-style type imports (`import { JsonValue } from 'type-fest'`) never reach the bundler,
    // and Vite throws for packages without a runtime entry or a missing `exports` subpath. An
    // import that cannot be resolved cannot be a remote.
    let resolved: { id?: string } | null | undefined;
    try {
      resolved = await ctx.resolve(source, id);
    } catch {
      continue;
    }
    if (resolved?.id && shouldScanResolvedImport(resolved.id)) {
      (dynamic ? edges.dynamicImports : edges.staticImports).push(resolved.id);
    }
  }
  return edges;
}

async function readGraphEdges(
  ctx: ResolveContext,
  id: string,
  isRemoteImport: (source: string) => boolean
): Promise<ModuleEdges> {
  const info = ctx.getModuleInfo(id);
  if (!info) return readModuleEdges(ctx, id, isRemoteImport);

  const edges: ModuleEdges = {
    remotes: [],
    staticImports: [],
    dynamicImports: [...info.dynamicallyImportedIds],
  };

  for (const importedId of info.importedIds) {
    const request = getRemoteRequest(importedId);
    if (request && isRemoteImport(request)) edges.remotes.push(request);
    else edges.staticImports.push(importedId);
  }

  return edges;
}

/**
 * Static remote imports in the module graph rooted at `id`: the remotes whose
 * bindings must be ready before the graph is used. `followDynamicImports: false`
 * stops at local `import()` boundaries, which load only after their own remotes are ready.
 */
export async function collectRemoteDependencies(
  ctx: ResolveContext,
  id: string,
  isRemoteImport: (source: string) => boolean,
  {
    followDynamicImports = true,
    cache = new Map() as RemoteDependencyCache,
    isGraphComplete = false,
  } = {}
): Promise<string[]> {
  const dependencies = new Set<string>();
  const seen = new Set<string>();
  const pending = [id];
  const readEdges = isGraphComplete ? readGraphEdges : readModuleEdges;

  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current) || !shouldScanResolvedImport(current)) continue;
    seen.add(current);

    let edges = cache.get(current);
    if (!edges) {
      edges = readEdges(ctx, current, isRemoteImport);
      cache.set(current, edges);
    }
    const { remotes, staticImports, dynamicImports } = await edges;
    for (const remote of remotes) dependencies.add(remote);
    pending.push(...staticImports);
    if (followDynamicImports) pending.push(...dynamicImports);
  }

  return Array.from(dependencies).sort();
}
