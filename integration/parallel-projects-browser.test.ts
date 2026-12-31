import { expect, it } from 'vitest';
import { createFederationTest, type AppOptions } from './helpers/federation';
import { pkg } from './helpers/workspace';

// The export has the name of the project, so each project only works with its own copy of `lib`.
const project = (name: string): AppOptions => ({
  files: {
    'main.js': `import { ${name} } from 'lib'; document.title = ${name};`,
    ...pkg(
      'lib',
      { version: '1.0.0', type: 'module', exports: './index.js' },
      { 'index.js': `export const ${name} = 'lib of ${name}'; export default 1;` }
    ),
  },
  federation: { name, shared: { lib: { singleton: true } } },
});

it.each([
  ['builds', 'app'],
  ['serves', 'devApp'],
] as const)(
  '%s two projects with different copies of a share at the same time',
  async (_, start) => {
    const test = await createFederationTest();
    const names = ['first', 'second'];
    const apps = await Promise.all(names.map((name) => test[start](project(name))));

    for (const [index, name] of names.entries()) {
      const { waitFor, pageErrors } = await test.open(apps[index]);
      await waitFor(`document.title === 'lib of ${name}'`);
      expect(pageErrors).toEqual([]);
    }
  },
  30_000
);
