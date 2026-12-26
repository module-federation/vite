import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { getPackageDetectionCwd, setPackageDetectionCwd } from '../../src/utils/packageUtils';
import { FIXTURES } from './build';

type Files = Record<string, string>;

export interface ProjectOptions {
  /**
   * Name under integration/fixtures that the project is copied from.
   *
   * @default 'minimal-app'
   */
  fixture?: string;
  /** Paths to delete from the copied fixture. */
  remove?: string[];
  /** Files to add to the copied fixture, or to replace in it. */
  files?: Files;
  /** Directory to link as the project's `node_modules`, relative to the repository. */
  nodeModules?: string;
}

/** Files of a package in `node_modules`. */
export function pkg(name: string, manifest: Record<string, unknown>, files: Files = {}): Files {
  const entries = Object.entries({
    'package.json': JSON.stringify({ name, ...manifest }),
    ...files,
  });
  return Object.fromEntries(
    entries.map(([file, content]) => [`node_modules/${name}/${file}`, content])
  );
}

/** A temporary directory for the current test. Set KEEP_FIXTURES=1 to keep it for debugging. */
export async function createWorkspace() {
  const previousCwd = getPackageDetectionCwd();
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'mf-integration-')));

  onTestFinished(async () => {
    setPackageDetectionCwd(previousCwd);
    if (process.env.KEEP_FIXTURES) console.log(`Kept ${workspace}`);
    else await rm(workspace, { recursive: true, force: true });
  });

  return {
    async createProject(
      name: string,
      { fixture = 'minimal-app', remove = [], files = {}, nodeModules }: ProjectOptions = {}
    ) {
      const root = path.join(workspace, name);
      await cp(path.join(FIXTURES, fixture), root, { recursive: true });
      for (const file of remove) await rm(path.join(root, file), { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        const filePath = path.join(root, file);
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, content);
      }
      if (nodeModules) {
        await symlink(
          path.resolve(nodeModules),
          path.join(root, 'node_modules'),
          process.platform === 'win32' ? 'junction' : 'dir'
        );
      }
      return root;
    },
  };
}
