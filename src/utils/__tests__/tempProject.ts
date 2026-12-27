/**
 * Projects on disk for the unit tests.
 *
 * - `createTempProject()` creates a directory with the given files, returns its real path, and
 *   deletes it when the test ends. Call it in a test or in `beforeEach()`. Projects are created
 *   in the temp folder of the system, because a package lookup inside the repository could find
 *   the packages installed there.
 * - `pkg()` returns the files of a package in `node_modules`, to spread into the project's files.
 * - `writeFiles()` adds or replaces files later.
 *
 * Files are keyed by their path in the project. Strings are written as they are, objects as JSON.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';

type Files = Record<string, string | object>;

export function createTempProject(files: Files = {}): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-test-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFiles(root, files);
  return root;
}

export function pkg(name: string, manifest: object = {}, files: Files = {}): Files {
  const contents: Files = { 'package.json': { name, ...manifest }, ...files };
  return Object.fromEntries(
    Object.entries(contents).map(([file, content]) => [`node_modules/${name}/${file}`, content])
  );
}

export function writeFiles(root: string, files: Files) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
}
