/**
 * Temporary projects for integration tests.
 *
 * `createWorkspace()` creates a directory for the current test in integration/.tmp, which git
 * ignores. Projects are inside the repository so that they can import its dependencies. Each
 * `createProject()` call copies a fixture from integration/fixtures into the directory
 * (`minimal-app` by default), deletes the paths in `remove` and writes `files` over the copy.
 * `pkg()` returns the files of a package in `node_modules`, or in `directory`, to be spread into
 * `files`.
 * `nodeModules` links the packages of another `node_modules` directory, given relative to the
 * repository. Packages that the project already has are not replaced.
 *
 * `links` symlinks packages of `node_modules` to directories of the project, as in a monorepo.
 *
 * `writeFiles()` writes each file synchronously. `writeFile()` empties a file first, and a dev server
 * that reads it before the content follows can miss the edit.
 *
 * The directory is deleted when the test finishes, or when `onCleanup` runs its callback. Set
 * KEEP_FIXTURES=1 to keep it for debugging.
 */
import { writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { FIXTURES } from './build';

const TMP = path.resolve(import.meta.dirname, '../.tmp');

export type Files = Record<string, string>;

export type OnCleanup = (cleanup: () => Promise<void> | void, timeout?: number) => void;

export interface ProjectOptions {
  fixture?: string;
  remove?: string[];
  files?: Files;
  nodeModules?: string;
  links?: Record<string, string>;
}

export function pkg(
  name: string,
  manifest: Record<string, unknown>,
  files: Files = {},
  directory = 'node_modules'
): Files {
  const entries = Object.entries({
    'package.json': JSON.stringify({ name, ...manifest }),
    ...files,
  });
  return Object.fromEntries(
    entries.map(([file, content]) => [`${directory}/${name}/${file}`, content])
  );
}

export async function writeFiles(root: string, files: Files) {
  for (const [file, content] of Object.entries(files)) {
    const filePath = path.join(root, file);
    await mkdir(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }
}

async function linkPackages(from: string, to: string) {
  await mkdir(to, { recursive: true });
  const existing = await readdir(to);
  const names = (await readdir(from)).filter(
    (name) => !name.startsWith('.') && !existing.includes(name)
  );
  for (const name of names) {
    await symlink(
      path.join(from, name),
      path.join(to, name),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  }
}

export async function createWorkspace(onCleanup: OnCleanup = onTestFinished) {
  await mkdir(TMP, { recursive: true });
  const workspace = await mkdtemp(path.join(TMP, 'test-'));

  onCleanup(async () => {
    if (process.env.KEEP_FIXTURES) console.log(`Kept ${workspace}`);
    // Vite can still write to its cache after a server closed during the dependency optimization.
    else await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  });

  return {
    async createProject(
      name: string,
      {
        fixture = 'minimal-app',
        remove = [],
        files = {},
        nodeModules,
        links = {},
      }: ProjectOptions = {}
    ) {
      const root = path.join(workspace, name);
      await cp(path.join(FIXTURES, fixture), root, { recursive: true });
      for (const file of remove) await rm(path.join(root, file), { recursive: true });
      await writeFiles(root, files);
      for (const [packageName, directory] of Object.entries(links)) {
        const link = path.join(root, 'node_modules', packageName);
        await mkdir(path.dirname(link), { recursive: true });
        await symlink(
          path.join(root, directory),
          link,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
      }
      if (nodeModules)
        await linkPackages(path.resolve(nodeModules), path.join(root, 'node_modules'));
      return root;
    },
  };
}
