import { readFile } from 'node:fs/promises';
import path from 'node:path';

const VIRTUAL_MF_ID = /virtual:mf:[^"'`\s]+/g;

type DevServerLike = {
  config: {
    optimizeDeps?: { noDiscovery?: boolean; include?: readonly string[] };
  };
  environments?: Record<string, { depsOptimizer?: unknown } | undefined>;
};

/**
 * Whether Vite validates `<cacheDir>/deps` for the client. Without an optimizer
 * (disabled, or Vite 8 bundled dev) a leftover cache is never checked or used.
 */
export function hasClientDepsOptimizer(server: DevServerLike): boolean {
  // Vite 6+
  if (server.environments) return Boolean(server.environments.client?.depsOptimizer);
  // Vite 5
  const { noDiscovery, include } = server.config.optimizeDeps ?? {};
  return !(noDiscovery && !include?.length);
}

type DepsMetadataEntry = { file?: unknown };
type DepsMetadata = {
  optimized?: Record<string, DepsMetadataEntry>;
  chunks?: Record<string, DepsMetadataEntry>;
};

/**
 * Federation virtual module ids imported by the committed client optimizer cache
 * (`<cacheDir>/deps`), where shared imports are kept external under these ids.
 */
export async function readOptimizedDepVirtualIds(cacheDir: string): Promise<string[]> {
  const depsDir = path.join(cacheDir, 'deps');
  let metadata: DepsMetadata;
  try {
    metadata = JSON.parse(await readFile(path.join(depsDir, '_metadata.json'), 'utf8'));
  } catch {
    return [];
  }
  const files = new Set<string>();
  for (const entries of [metadata.optimized, metadata.chunks]) {
    for (const entry of Object.values(entries ?? {})) {
      if (typeof entry?.file === 'string') files.add(entry.file);
    }
  }
  const ids = new Set<string>();
  await Promise.all(
    [...files].map(async (file) => {
      let code: string;
      try {
        code = await readFile(path.resolve(depsDir, file), 'utf8');
      } catch {
        return;
      }
      for (const [id] of code.matchAll(VIRTUAL_MF_ID)) ids.add(id);
    })
  );
  return [...ids];
}
