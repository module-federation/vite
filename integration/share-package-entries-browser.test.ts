import { it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it.each(['app', 'devApp'] as const)('shares every entry point of packages (%s)', async (serve) => {
  const { open, ...test } = await createFederationTest();
  const app = await test[serve]({
    files: {
      ...pkg(
        'lit',
        {
          version: '3.0.0',
          type: 'module',
          exports: { '.': './index.js', './decorators.js': './decorators.js' },
          dependencies: { 'lit-html': '3.0.0' },
        },
        {
          'index.js': `export { html } from 'lit-html'; export class LitElement {}`,
          'decorators.js': `import { LitElement } from './index.js';
            export const isElement = (value) => value instanceof LitElement;`,
        }
      ),
      ...pkg('lit-html', { version: '3.0.0' }, { 'index.js': `export const html = () => 'html';` }),
      ...pkg(
        'icons',
        { version: '1.0.0', type: 'module', exports: { '.': './index.js', './*': './icons/*.js' } },
        { 'index.js': `export const size = 16;`, 'icons/add.js': `export const add = 'plus';` }
      ),
      'main.js': `import { html, LitElement } from 'lit';
        import { isElement } from 'lit/decorators.js';
        import { size } from 'icons';
        import { add } from 'icons/add';
        class Button extends LitElement {}
        document.body.innerText = [html(), isElement(new Button()), size, add];`,
    },
    federation: { name: 'app', shared: { lit: {}, 'lit-html': {}, 'icons/': { eager: true } } },
  });

  const { waitFor } = await open(app);

  await waitFor(() => document.body.innerText === 'html,true,16,plus');
});
