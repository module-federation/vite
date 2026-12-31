import { createCodePositionMap } from './codePositionMap';
import { type ModuleRecord, parseModuleRecord } from './moduleRecord';

type ModuleImportDescriptor = { source: string } & (
  | { kind: 'static'; syntax: 'import'; typeOnly: boolean }
  | { kind: 'dynamic'; syntax: 'import' | 'require'; typeOnly: false }
);

const IDENTIFIER = String.raw`[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*`;
const NAMED_SPECIFIERS = String.raw`\{[^{}]*\}`;
const NAMESPACE_SPECIFIER = String.raw`\*\s*as\s+${IDENTIFIER}`;
const IMPORT_CLAUSE = String.raw`(?:(?<importType>type)\s+)?(?<importClause>${NAMESPACE_SPECIFIER}|${NAMED_SPECIFIERS}|${IDENTIFIER}(?:\s*,\s*(?:${NAMESPACE_SPECIFIER}|${NAMED_SPECIFIERS}))?)`;
const EXPORT_CLAUSE = String.raw`(?:(?<exportType>type)\s+)?(?<exportClause>\*(?:\s*as\s+(?:${IDENTIFIER}|"[^"]*"|'[^']*'))?|${NAMED_SPECIFIERS})`;
const SPECIFIER = String.raw`(?<quote>["'])(?<source>[^"'\r\n]*)\k<quote>`;
// `import`/`require` preceded by `.`, `$`, or a word char is a member access or
// part of a longer identifier, not the keyword.
const KEYWORD_BOUNDARY = String.raw`(?<![.$\w])`;

// Whitespace after the keyword is optional when a `{` or `*` follows (minified code).
const KEYWORD_GAP = String.raw`(?:\s+|(?=[{*]))`;

const STATIC_PATTERN = new RegExp(
  String.raw`${KEYWORD_BOUNDARY}(?:import${KEYWORD_GAP}${IMPORT_CLAUSE}|export${KEYWORD_GAP}${EXPORT_CLAUSE})\s*from\s*${SPECIFIER}`,
  'gud'
);
const DYNAMIC_PATTERN = new RegExp(
  String.raw`${KEYWORD_BOUNDARY}import\s*\(\s*${SPECIFIER}`,
  'gud'
);
const REQUIRE_PATTERN = new RegExp(
  String.raw`${KEYWORD_BOUNDARY}require\s*\(\s*${SPECIFIER}\s*\)`,
  'gud'
);
const SIDE_EFFECT_PATTERN = new RegExp(String.raw`${KEYWORD_BOUNDARY}import\s*${SPECIFIER}`, 'gud');

/**
 * Returns `code` with every non-code region blanked out to spaces so that
 * regexes can run against real syntax only. String literals keep their
 * delimiters (with a blank interior) so import specifiers stay locatable;
 * comments, template literals, and regular expressions vanish entirely.
 * The result has the same length as `code`, so match indices map back 1:1.
 */
function blankNonCode(code: string): string {
  const codePositions = createCodePositionMap(code);
  const chars = code.split('');
  let index = 0;
  while (index < code.length) {
    if (codePositions[index]) {
      index++;
      continue;
    }
    const start = index;
    while (index < code.length && !codePositions[index]) index++;
    const quote = code[start];
    const isString =
      (quote === '"' || quote === "'") && index - start >= 2 && code[index - 1] === quote;
    for (let position = start; position < index; position++) {
      const keep = isString && (position === start || position === index - 1);
      chars[position] = keep ? quote : code[position] === '\n' ? '\n' : ' ';
    }
  }
  return chars.join('');
}

function isTypeOnlyNamedClause(clause: string): boolean {
  const namedSpecifiers = clause.trim().match(/^\{([\s\S]*)\}$/)?.[1];
  if (namedSpecifiers === undefined) return false;

  const specifiers = namedSpecifiers
    .split(',')
    .map((specifier) => specifier.trim())
    .filter(Boolean);
  // `type` alone (or `type as X`) imports a runtime binding literally named
  // `type`, not a type-only specifier — the `type` modifier always needs a
  // following identifier (`type Foo`).
  return (
    specifiers.length > 0 &&
    specifiers.every((specifier) => /^type\s+(?!as(?:\s|$))\S/.test(specifier))
  );
}

function readSource(code: string, match: RegExpMatchArray): string | undefined {
  const range = match.indices?.groups?.source;
  if (!range) return undefined;
  const source = code.slice(range[0], range[1]);
  return source.length > 0 ? source : undefined;
}

type StaticDeclaration = ModuleRecord['imports' | 'reExports'][number];

function getRecordedImportDescriptors(
  code: string,
  { imports, reExports, dynamicImports }: ModuleRecord
): ModuleImportDescriptor[] {
  const getClause = ({ start, moduleRequest }: StaticDeclaration) =>
    code.slice(start, moduleRequest.start);
  const isSideEffectImport = (declaration: StaticDeclaration) =>
    declaration.entries.length === 0 && !getClause(declaration).includes('{');

  const toStaticDescriptor = (declaration: StaticDeclaration): ModuleImportDescriptor => ({
    kind: 'static',
    syntax: 'import',
    source: declaration.moduleRequest.value,
    typeOnly:
      declaration.entries.length > 0
        ? declaration.entries.every(({ isType }) => isType)
        : /^import\s+type\b/.test(getClause(declaration)),
  });

  const toDynamicDescriptor = ({
    moduleRequest,
  }: ModuleRecord['dynamicImports'][number]): ModuleImportDescriptor => ({
    kind: 'dynamic',
    syntax: 'import',
    source:
      code.slice(moduleRequest.start, moduleRequest.end).match(/^(["'])([^"'\r\n]*)\1$/)?.[2] ?? '',
    typeOnly: false,
  });

  const bindings = [...imports.filter((entry) => !isSideEffectImport(entry)), ...reExports];

  return [
    ...bindings.sort((a, b) => a.start - b.start).map(toStaticDescriptor),
    ...dynamicImports.map(toDynamicDescriptor),
    ...imports.filter(isSideEffectImport).map(toStaticDescriptor),
  ].filter(({ source }) => source.length > 0);
}

/**
 * Finds module imports while ignoring comments, strings, and regular expressions.
 * The descriptor keeps enough information for callers to distinguish runtime
 * static imports from type-only imports.
 *
 * Without a module record, matching runs against a blanked copy of the code
 * (see `blankNonCode`), so an `import` inside a comment or string can never
 * match, comments inside a statement never change its classification, and a
 * clause can never span multiple statements.
 */
export function findModuleImportDescriptors(code: string): ModuleImportDescriptor[] {
  const record = parseModuleRecord(code, 'tsx');
  if (record) return getRecordedImportDescriptors(code, record);

  const blanked = blankNonCode(code);
  const descriptors: ModuleImportDescriptor[] = [];

  for (const match of blanked.matchAll(STATIC_PATTERN)) {
    const source = readSource(code, match);
    if (!source) continue;
    const groups = match.groups!;
    const typeOnly =
      groups.importType !== undefined ||
      groups.exportType !== undefined ||
      isTypeOnlyNamedClause(groups.importClause ?? groups.exportClause ?? '');
    descriptors.push({ kind: 'static', syntax: 'import', source, typeOnly });
  }

  for (const match of blanked.matchAll(DYNAMIC_PATTERN)) {
    const source = readSource(code, match);
    if (source) descriptors.push({ kind: 'dynamic', syntax: 'import', source, typeOnly: false });
  }

  for (const match of blanked.matchAll(REQUIRE_PATTERN)) {
    const source = readSource(code, match);
    if (source) descriptors.push({ kind: 'dynamic', syntax: 'require', source, typeOnly: false });
  }

  for (const match of blanked.matchAll(SIDE_EFFECT_PATTERN)) {
    const source = readSource(code, match);
    if (source) descriptors.push({ kind: 'static', syntax: 'import', source, typeOnly: false });
  }

  return descriptors;
}

/**
 * Returns the JavaScript/TypeScript portion of a module for import scanning.
 * Vue and Svelte single-file components only contribute their `<script>`
 * blocks so template markup and styles are never misread as code.
 */
export function getScannableModuleSource(id: string, code: string): string {
  if (!/\.(?:vue|svelte)(?:\?|$)/.test(id)) return code;
  const blocks: string[] = [];
  // A quoted attribute may contain `>`: `generic="T extends Record<string, unknown>"`.
  for (const match of code.matchAll(
    /<script\b(?:"[^"]*"|'[^']*'|[^"'>])*>([\s\S]*?)<\/script(?:\s[^>]*)?>/gi
  )) {
    blocks.push(match[1]);
  }
  return blocks.join('\n');
}

export function findModuleImportSources(code: string): string[] {
  return Array.from(
    new Set(
      findModuleImportDescriptors(code)
        .filter(({ syntax, typeOnly }) => syntax === 'import' && !typeOnly)
        .map(({ source }) => source)
    )
  );
}

export function sanitizeDevEntryPath(devEntryPath: string): string {
  // devEntryPath is already root-relative at this point (built in pluginAddEntry),
  // just normalize any remaining backslashes for use in HTML/URLs.
  return devEntryPath.replace(/\\\\?/g, '/');
}

// Elements whose content is text, so a `<script` inside is not a tag.
const TEXT_ELEMENTS = new Set(
  'script style textarea title noscript xmp iframe noembed noframes'.split(' ')
);
const SCRIPT_BOUNDARY = /<!--|-->|<(\/?)script[\t\n\f\r />]/gi;
const CHAR_REF =
  /&(?:#(\d+);?|#[xX]([\da-fA-F]+);?|(amp|AMP|quot|QUOT|lt|LT|gt|GT)(?:;|(?![=a-zA-Z\d]))|apos;)/g;
// HTML whitespace is narrower than `\s`, which also matches e.g. NBSP.
const TAG_NAME = /<(\/?)([a-z][^\t\n\f\r />]*)/iy;
const ATTRIBUTE =
  /[\t\n\f\r /]*([^\t\n\f\r />][^\t\n\f\r />=]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|(["'])|([^\t\n\f\r >]*)))?/dy;
const FOREIGN_BREAKOUT =
  /^(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|h[1-6]|head|hr|i|img|li|listing|menu|meta|nobr|ol|p|pre|ruby|s|small|span|strong|strike|sub|sup|table|tt|u|ul|var|font)$/;
const COMMENT_END = /(?<=<!--)-?>|--!?>/g;
// Numeric references to C1 controls map to Windows-1252, as in browsers.
const C1_REFS =
  '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f' +
  '\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178';
const CHAR_REFS: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

/**
 * Rewrites entry module script tags to point at an external wrapper module.
 * The wrapper can then sequence federation init before the app entry without
 * relying on CSP-breaking inline `<script type="module">`.
 *
 * Start tags are tokenized (comments, inert element content and attribute
 * boundaries are honored) so only the real `src` attribute is replaced and the
 * rest of the markup is left byte-for-byte intact.
 */
export function rewriteEntryScripts(
  html: string,
  createProxySrc: (entrySrc: string) => string
): string {
  let result = '';
  let copied = 0;
  let index = 0;
  let templateDepth = 0;
  // SVG/MathML follow XML-like rules: no text elements, `/>` closes, and a
  // `<script>` there is not an HTML script. Each array holds the open elements
  // of one foreign root; a string on top is the integration point (e.g.
  // `foreignObject`) whose content is HTML again until its end tag.
  const foreign: (string[] | string)[] = [];
  // HTML elements opened outside any foreign root: the end tag of one of them
  // also ends a foreign root left unclosed inside it.
  const htmlOpen = new Map<string, number>();
  // Open-name counts keep stray end tags from rescanning deep stacks.
  const foreignOpen = new Map<string, number>();
  const count = (names: Map<string, number>, name: string, by: number) =>
    names.set(name, (names.get(name) ?? 0) + by);
  const closeForeign = (length: number) => {
    while (foreign.length > length) {
      const closed = foreign.pop();
      if (Array.isArray(closed)) for (const name of closed) count(foreignOpen, name, -1);
    }
  };
  while ((index = html.indexOf('<', index)) !== -1) {
    if (html.startsWith('<!--', index)) {
      // `<!-->` and `<!--->` are empty comments; `--!>` also closes one.
      COMMENT_END.lastIndex = index + 4;
      if (!COMMENT_END.test(html)) break;
      index = COMMENT_END.lastIndex;
      continue;
    }
    if (Array.isArray(foreign[foreign.length - 1]) && html.startsWith('<![CDATA[', index)) {
      index = html.indexOf(']]>', index);
      if (index === -1) break;
      continue;
    }
    if (/^<(?:[!?]|\/[^a-z])/i.test(html.slice(index, index + 3))) {
      // Doctype, CDATA, processing instructions and nameless end tags end at
      // the first `>`.
      index = html.indexOf('>', index);
      if (index === -1) break;
      continue;
    }
    TAG_NAME.lastIndex = index;
    const tag = TAG_NAME.exec(html);
    if (!tag) {
      index++;
      continue;
    }
    const name = tag[2].toLowerCase();
    // Like a browser, the first occurrence of a duplicated attribute wins.
    const attrs = new Map<string, { value: string; start: number; end: number }>();
    let position = TAG_NAME.lastIndex;
    ATTRIBUTE.lastIndex = position;
    for (let attr = ATTRIBUTE.exec(html); attr; attr = ATTRIBUTE.exec(html)) {
      position = ATTRIBUTE.lastIndex;
      // An unterminated quoted value swallows the rest of the document.
      if (attr[4]) return result + html.slice(copied);
      const key = attr[1].toLowerCase();
      if (attrs.has(key)) continue;
      const value = attr[2] ?? attr[3] ?? attr[5] ?? '';
      attrs.set(key, { value, start: attr.indices![1]![0], end: position });
    }
    const close = html.indexOf('>', position);
    if (close === -1) break;
    index = close + 1;
    if (tag[1] && name === foreign[foreign.length - 1]) foreign.pop();
    let frame = foreign[foreign.length - 1];
    // These HTML tags end an unclosed foreign root, as in a browser.
    if (
      Array.isArray(frame) &&
      (tag[1] ? name === 'p' || name === 'br' : FOREIGN_BREAKOUT.test(name)) &&
      (name !== 'font' || ['color', 'face', 'size'].some((key) => attrs.has(key)))
    ) {
      closeForeign(foreign.length - 1);
      frame = foreign[foreign.length - 1];
    }
    const selfClosing = close > position && html[close - 1] === '/';
    if (Array.isArray(frame)) {
      if (tag[1]) {
        // The end tag closes the nearest open foreign element of that name,
        // even one in an enclosing foreign root.
        let depth = foreignOpen.get(name) ? foreign.length - 1 : -1;
        for (; depth >= 0; depth--) {
          const outer = foreign[depth];
          const open = Array.isArray(outer) ? outer.lastIndexOf(name) : -1;
          if (open === -1) continue;
          closeForeign(depth + 1);
          for (const closed of (outer as string[]).splice(open)) count(foreignOpen, closed, -1);
          if (!open) foreign.pop();
          break;
        }
        if (depth < 0 && htmlOpen.get(name)) {
          count(htmlOpen, name, -1);
          closeForeign(0);
        }
      } else if (!selfClosing) {
        frame.push(name);
        count(foreignOpen, name, 1);
        const encoding =
          frame[0] === 'math' &&
          name === 'annotation-xml' &&
          attrs.get('encoding')?.value.toLowerCase();
        if (
          (frame[0] === 'svg' ? /^(?:foreignobject|desc|title)$/ : /^m(?:[ions]|text)$/).test(
            name
          ) ||
          encoding === 'text/html' ||
          encoding === 'application/xhtml+xml'
        ) {
          foreign.push(name);
        }
      }
      continue;
    }
    if (!foreign.length && (!tag[1] || htmlOpen.get(name))) count(htmlOpen, name, tag[1] ? -1 : 1);
    if (!tag[1] && !selfClosing && (name === 'svg' || name === 'math')) {
      foreign.push([name]);
      count(foreignOpen, name, 1);
    }
    // End tags are tokenized like start tags, so one left unclosed consumes
    // the markup up to the next `>`.
    if (name === 'template') templateDepth = Math.max(0, templateDepth + (tag[1] ? -1 : 1));
    if (tag[1]) continue;

    // Numeric and legacy named references also decode without a `;`.
    const decode = (value?: string) =>
      value
        ?.replace(/\r\n?/g, '\n')
        .replace(/\0/g, '\ufffd')
        .replace(CHAR_REF, (_, dec, hex, named) => {
          if (named) return CHAR_REFS[named.toLowerCase()];
          if (!dec && !hex) return "'";
          const code = dec ? +dec : parseInt(hex, 16);
          const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
          return valid ? (C1_REFS[code - 0x80] ?? String.fromCodePoint(code)) : '\ufffd';
        });
    const src = attrs.get('src');
    const entrySrc = decode(src?.value)?.trim();
    if (
      name === 'script' &&
      templateDepth === 0 &&
      src &&
      entrySrc &&
      decode(attrs.get('type')?.value)?.toLowerCase() === 'module' &&
      !attrs.has('vite-ignore') &&
      !entrySrc.includes('@vite/client')
    ) {
      const proxy = createProxySrc(entrySrc).replace(/[&"<]/g, (char) =>
        char === '&' ? '&amp;' : char === '"' ? '&quot;' : '&lt;'
      );
      result += html.slice(copied, src.start) + `src="${proxy}"`;
      copied = src.end;
    }
    if (name === 'plaintext') break;
    if (!TEXT_ELEMENTS.has(name)) continue;
    // `<!--` inside a script changes which `</script>` ends it: 0 is plain
    // script text, 1 is after `<!--`, 2 is after a further `<script`.
    const boundary =
      name === 'script' ? SCRIPT_BOUNDARY : new RegExp(`<(/)${name}[\\t\\n\\f\\r />]`, 'gi');
    boundary.lastIndex = index;
    let escape = 0;
    let end: RegExpExecArray | null;
    while ((end = boundary.exec(html))) {
      if (end[0] === '<!--') {
        escape ||= 1;
        // `<!-->` opens and closes at once, so let `-->` reuse the dashes.
        boundary.lastIndex = end.index + 2;
      } else if (end[0] === '-->') escape = 0;
      else if (!end[1]) escape = escape && 2;
      else if (escape < 2) break;
      else escape = 1;
    }
    if (!end) break;
    index = end.index;
  }
  return result + html.slice(copied);
}

export function injectEntryScript(html: string, initSrc: string): string {
  const src = sanitizeDevEntryPath(initSrc);
  const script = `<script type="module" src=${JSON.stringify(src)}></script>`;
  // Match the first `<head>` even when it has attributes or differs in case.
  // `\b` keeps `<header>` from being treated as a head tag. The original tag
  // is preserved so exact `<head>` still becomes `<head><script…>`.
  return html.replace(/<head\b[^>]*>/i, (openTag) => `${openTag}${script}`);
}
