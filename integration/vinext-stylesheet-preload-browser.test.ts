import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it.each([true, false])(
  'preloads the stylesheets of Vinext apps as styles (minify: %s)',
  async (minify) => {
    const { app, open } = await createFederationTest();
    const host = await app({
      files: {
        'package.json': JSON.stringify({ name: 'app', dependencies: { vinext: '1.0.0' } }),
        // From dispatchHint() in the clients of react-server-dom-webpack 19.0 and 19.3.
        'main.js': `
        const dispatched = [];
        const dispatcher = { L: (href, as) => dispatched.push(as) };
        window.dispatchHint = (code, response) => {
          var id, tag;
          switch (code) {
            case "L":
              id = response[0];
              tag = response[1];
              3 === response.length
                ? dispatcher.L(id, tag, response[2])
                : dispatcher.L(id, tag);
              break;
          }
        };
        window.dispatchHint19 = (code, model) => {
          var href;
          switch (code) {
            case "L":
              href = model[0];
              var as = model[1];
              3 === model.length ? dispatcher.L(href, as, model[2]) : dispatcher.L(href, as);
          }
        };
        for (const dispatch of [dispatchHint, dispatchHint19]) {
          dispatch('L', ['/app.css', 'stylesheet']);
          dispatch('L', ['/app.woff2', 'font', {}]);
        }
        document.body.innerText = dispatched;`,
      },
      federation: { name: 'app' },
      viteConfig: { build: { minify } },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('style,font,style,font');
  },
  30_000
);
