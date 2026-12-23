import { describe, expect, it } from 'vitest';
import { createCodePositionMap } from '../codePositionMap';

describe('createCodePositionMap', () => {
  it('keeps exports after one-line JSX closing tags in code', () => {
    const source =
      'export function A(){return <div></div>} export function B(){return <span></span>}';
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(1);
    expect(positions[source.lastIndexOf('export')]).toBe(1);
  });

  it('masks export-like text in comments, strings, and regular expressions', () => {
    const source =
      '// export const commentValue = 1\nconst text = "export const stringValue = 1"; const matcher = /export const regexValue/;';
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(0);
    expect(positions[source.indexOf('export', source.indexOf('"'))]).toBe(0);
    expect(positions[source.lastIndexOf('export')]).toBe(0);
  });

  it('does not confuse a less-than comparison followed by a regex with JSX', () => {
    const source = 'const matches = value < /export const phantom/; export const real = 1;';
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(0);
    expect(positions[source.lastIndexOf('export')]).toBe(1);
  });

  it.each([
    ['else', "if (a) b(); else /'/.test(c); export const answer = 1; // it's done"],
    ['do', "do /'/.test(c); while (0); export const answer = 1; // it's done"],
    ['export default', "export default /'/; export const answer = 1; // it's done"],
  ])('masks a regular expression after `%s`', (_keyword, source) => {
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('/')]).toBe(0);
    expect(positions[source.lastIndexOf('export')]).toBe(1);
  });

  it('masks a default-exported regex across a comment and a slash in a character class', () => {
    const pattern = '/[a/b]/g';
    const source = `export default /* pattern */ ${pattern}; export const answer = 1;`;
    const positions = createCodePositionMap(source);
    const start = source.indexOf(pattern);

    expect(positions.slice(start, start + pattern.length)).not.toContain(1);
    expect(positions[source.indexOf('export const')]).toBe(1);
  });

  it.each(['else', 'do', 'in', 'new', 'delete', 'return', 'default'])(
    'treats a slash after a `.%s` member as division',
    (keyword) => {
      const source = `const ratio = a.${keyword} / 2; const text = 'x/y'; export const answer = 1;`;
      const positions = createCodePositionMap(source);

      expect(positions[source.indexOf('/')]).toBe(1);
      expect(positions[source.indexOf('export')]).toBe(1);
    }
  );

  it.each(['default', 'in'])('treats a slash after a private `#%s` member as division', (name) => {
    const source = `class A { #${name} = 4; half() { return this.#${name} / 2 } } export const answer = 1 / 2;`;
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('/')]).toBe(1);
    expect(positions[source.indexOf('export')]).toBe(1);
  });

  it.each([
    ['a `default:` clause', 'switch (x) { default: a / b / c }'],
    ['an identifier starting with `default`', 'const half = c ? default_ / 2 : 0;'],
  ])('keeps division in %s distinct from a regex', (_name, prefix) => {
    const source = `${prefix} export const answer = 1 / 2;`;

    expect(createCodePositionMap(source)).not.toContain(0);
  });

  it.each(['await', 'new', 'typeof', 'void'])(
    'masks a regular expression after a spread `...%s`',
    (keyword) => {
      const source = `const list = [...${keyword} /'/.exec(s)]; export const answer = 1; // it's done`;
      const positions = createCodePositionMap(source);

      expect(positions[source.indexOf('/')]).toBe(0);
      expect(positions[source.indexOf('export')]).toBe(1);
    }
  );

  it('reports only actual comment ranges, preserving the original position map', () => {
    const source =
      'export/* block\ncomment */const text = "/* literal */", template = `// literal`, pattern = /[/*]/; // line\nexport { text };';
    const comments: string[] = [];
    const positions = createCodePositionMap(source, (start, end) => {
      comments.push(source.slice(start, end));
    });

    expect(comments).toEqual(['/* block\ncomment */', '// line']);
    expect(positions).toEqual(createCodePositionMap(source));
  });

  it.each([
    ['single quotes', "const text = `${`'`}`;"],
    ['double quotes', 'const text = `${`"`}`;'],
    ['multiple nesting levels', "const text = `${`${`'`}`}`;"],
    ['object braces', 'const text = `${({ value: `"` }).value}`;'],
    ['regex braces', 'const text = `${/}/.test("}") ? `"` : ""}`;'],
    ['block comments', 'const text = `${/* } */ `"`}`;'],
    ['line comments', 'const text = `${// }\n`"`}`;'],
  ])('keeps exports after nested template expressions containing %s', (_name, prefix) => {
    const source = `${prefix} export const answer = 1;`;
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(1);
    expect(positions.slice(prefix.indexOf('`'), prefix.lastIndexOf('`') + 1)).not.toContain(1);
  });

  it('masks export-like text inside nested templates', () => {
    const source = "const text = `${`'export const phantom = 1'`}`; export const answer = 1;";
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(0);
    expect(positions[source.lastIndexOf('export')]).toBe(1);
  });

  it.each([
    'if (true)',
    'if ((check(true)))',
    'if /* condition */ (true)',
    'while (false)',
    'for (; false;)',
    'for (const item of [])',
    'for await (const item of [])',
  ])('preserves exports after a template containing a regex following %s', (condition) => {
    const prefix = 'const text = `${ (async () => { ' + condition + ' /"/.test("x"); })() }`;';
    const source = `${prefix} export const answer = 1;`;
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(1);
    expect(positions.slice(prefix.indexOf('`'), prefix.lastIndexOf('`') + 1)).not.toContain(1);
  });

  it.each(['check()', '(value)', 'object.if()', 'object?.while()', 'object./* method */for()'])(
    'keeps division after %s distinct from a regex',
    (expression) => {
      const source = `const value = ${expression} / divisor; export const answer = value / 2;`;
      const positions = createCodePositionMap(source);

      expect(positions[source.indexOf('export')]).toBe(1);
      expect(positions[source.indexOf('/ divisor')]).toBe(1);
    }
  );

  it.each([
    ['an apostrophe', "const Banner = () => <p>Don't miss it</p>;\nexport const answer = 1;"],
    ['a quotation mark', 'const Quote = () => <q>"Hello</q>;\nexport const answer = 1;'],
  ])('keeps the code after %s in JSX text', (_name, source) => {
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf('export')]).toBe(1);
  });

  it.each([
    ['`export default`', `export default"it's"; export const answer = 1;`],
    ['a quoted method name', `const o = { get"it's"() { return 1 } }; export const answer = 1;`],
    ['a CRLF line continuation', 'const s = "a\\\r\nit\'s"; export const answer = 1;'],
    [
      'a JSX attribute over two lines',
      `const A = <a title="first\nit's">x</a>; export const answer = 1;`,
    ],
  ])('masks a string after %s', (_name, source) => {
    const positions = createCodePositionMap(source);

    expect(positions[source.indexOf("it's")]).toBe(0);
    expect(positions[source.indexOf('export const answer')]).toBe(1);
  });
});
