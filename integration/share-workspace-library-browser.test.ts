import { expect, it } from 'vitest';
import { runFederation } from './helpers/runFederation';
import { pkg } from './helpers/workspace';

const manifest = { version: '1.0.0', type: 'module' };
const tsconfig = `{ "compilerOptions": { "jsx": "react", "jsxFactory": "h" } }`;

it('shares the TypeScript source of a component library in a monorepo', async () => {
  const { result } = await runFederation({
    target: 'browser',
    host: {
      files: {
        ...pkg(
          'ui',
          {
            ...manifest,
            exports: { '.': [{ import: './src/index.ts' }, './dist/index.js'] },
            dependencies: { icons: 'workspace:*', forms: 'workspace:*' },
          },
          {
            'tsconfig.json': tsconfig,
            'src/index.ts': `export * from './components';
              export * from './theme.js';
              export * from './actions';
              export * from './locale.js';
              export { default as Label } from './label';
              export { add as AddIcon } from 'icons';`,
            'src/components/index.ts': `export * from './notice'; export * from './button.js';`,
            'src/components/button.ts': `class Component { static tag = 'button'; }
              export class Button extends Component { label = 'Buy'; }`,
            'src/components/notice.tsx': `type Element = { tag: string; children: unknown[] };
              const h = (tag: string, _props: object | null, ...children: unknown[]): Element =>
                ({ tag, children });
              export const notice = <p title="a, b">Don't wait</p>, role = 'note';`,
            'src/theme.ts': `const base = 4
              export type Size = 'small' | 'large';
              export enum Color { Red = 'red' }
              export const small = base, large = Math.max(8, base), sizes = new Map<Size, number>([['small', small]])
              const theme = { small, large } satisfies Record<Size, number>;
              export { theme, type Size as ThemeSize };`,
            'src/actions.ts': `const slice = { actions: { add: 'add', remove: 'remove', reset: 'reset' } };
              export const { add, remove: removeItem, ...others } = slice.actions;
              export const [first, ...rest] = Object.keys(slice.actions);`,
            'src/label.ts': `export default 'label';`,
            'src/locale.ts': `export let locale = 'en';
              export const setLocale = (next: string) => { locale = next; };`,
            'src/button.test.ts': `import 'forms';`,
          },
          'packages'
        ),
        // This package is not built, so the app uses its source.
        ...pkg(
          'icons',
          { ...manifest, main: 'dist/index.js' },
          { 'src/index.js': `export const add = 'plus';` },
          'packages'
        ),
        ...pkg(
          'forms',
          { ...manifest, dependencies: { ui: 'workspace:*' } },
          { 'index.js': `import { Button } from 'ui'; export const submit = new Button();` },
          'packages'
        ),
        'tsconfig.json': tsconfig,
      },
      links: { ui: 'packages/ui', icons: 'packages/icons', forms: 'packages/forms' },
      alias: { icons: 'packages/icons/src/index.js' },
      federation: { shared: { ui: { singleton: true } } },
      run: `import { add, AddIcon, Button, Color, first, Label, large, locale } from 'ui';
        import { notice, others, removeItem, rest, role, setLocale, small, theme } from 'ui';
        import { submit } from 'forms';
        export default async () => {
          const before = locale;
          setLocale('de');
          return {
            actions: { add, first, others, removeItem, rest },
            components: [AddIcon, Label, notice.children, role, submit instanceof Button],
            locales: [before, locale],
            theme: { Color, large, small, theme },
          };
        };`,
    },
  });

  expect(result).toEqual({
    actions: {
      add: 'add',
      first: 'add',
      others: { reset: 'reset' },
      removeItem: 'remove',
      rest: ['remove', 'reset'],
    },
    components: ['plus', 'label', ["Don't wait"], 'note', true],
    locales: ['en', 'de'],
    theme: { Color: { Red: 'red' }, large: 8, small: 4, theme: { small: 4, large: 8 } },
  });
});
