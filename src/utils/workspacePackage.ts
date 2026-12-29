import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isNodeModulePath } from './pathNormalization';

export const workspacePackageNameCache = new Map<string, string | undefined>();

/** Name from the nearest `package.json` above `file`, for files outside `node_modules`. */
export function getWorkspacePackageNameFromFile(file: string): string | undefined {
  const filePath = file.split('?')[0];
  if (!path.isAbsolute(filePath) || isNodeModulePath(filePath)) return;
  const visited: string[] = [];
  let dir = path.dirname(filePath);
  let name: string | undefined;
  while (true) {
    if (workspacePackageNameCache.has(dir)) {
      name = workspacePackageNameCache.get(dir);
      break;
    }
    visited.push(dir);
    const manifestPath = path.join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const manifestName = (JSON.parse(readFileSync(manifestPath, 'utf-8')) as { name?: unknown })
          .name;
        if (typeof manifestName !== 'string') {
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
          continue;
        }
        name = manifestName;
      } catch {
        name = undefined;
      }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const visitedDir of visited) workspacePackageNameCache.set(visitedDir, name);
  return name;
}
