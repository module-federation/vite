import { build } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { federation } from '../src/index';
import { createWorkspace, pkg } from './helpers/workspace';
import { getBuildOutput } from './helpers/build';

const kit = pkg(
  'kit',
  { version: '1.0.0', type: 'module' },
  { 'index.js': `export const kit = 'kit-export';` }
);

async function buildStartApp(files: Record<string, string>) {
  const { createProject } = await createWorkspace();
  const root = await createProject('app', {
    files: { 'index.html': '<script type="module" src="./main.js"></script>', ...kit, ...files },
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const { output } = getBuildOutput(
      await build({
        root,
        configFile: false,
        logLevel: 'silent',
        build: { write: false, minify: false, target: 'esnext' },
        plugins: [
          { name: 'tanstack-start-core:config' },
          federation({
            name: 'app',
            filename: 'remoteEntry.js',
            exposes: { './widget': './widget.js' },
            shared: { kit: {} },
            dts: false,
            moduleParseIdleTimeout: 2,
          }),
        ],
      })
    );
    return {
      code: output.map((file) => (file.type === 'chunk' ? file.code : '')).join('\n'),
      warnings: warn.mock.calls.flat().join('\n'),
    };
  } finally {
    warn.mockRestore();
  }
}

describe('TanStack Start exposes', () => {
  it('does not wait for the parse timeout when only the remote entry imports an exposed module', async () => {
    const { code, warnings } = await buildStartApp({
      'main.js': `console.log('app');`,
      'widget.js': `import { child } from './child.js'; export default child; export const lazy = () => import('./lazy.js');`,
      'child.js': `export const child = 'child-module';`,
      'lazy.js': `import { kit } from 'kit'; export default 'lazy-module ' + kit;`,
    });

    expect(warnings).not.toContain('moduleParseIdleTimeout');
    for (const text of ['child-module', 'lazy-module', 'kit-export']) expect(code).toContain(text);
  });

  it('loads exposed modules that import each other', async () => {
    const { code, warnings } = await buildStartApp({
      'main.js': `console.log('app');`,
      'widget.js': `import { child } from './child.js'; export const widget = 'widget-module'; export default child;`,
      'child.js': `import { widget } from './widget.js'; export const child = () => widget;`,
    });

    expect(warnings).not.toContain('moduleParseIdleTimeout');
    expect(code).toContain('widget-module');
  });
});
