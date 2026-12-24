import * as vite from 'vite';

type OxcModule = ReturnType<typeof vite.parseSync>['module'];
type OxcExport = OxcModule['staticExports'][number];
type ReExport = OxcExport & {
  moduleRequest: NonNullable<OxcExport['entries'][number]['moduleRequest']>;
};

export interface ModuleRecord {
  imports: OxcModule['staticImports'];
  reExports: ReExport[];
  dynamicImports: OxcModule['dynamicImports'];
}

// The module record has no `require()` calls, and it drops `export {} from`.
// A comment after `require` also takes the AST path rather than guess.
const NEEDS_AST_RE =
  /\brequire\s*(?:\?\.\s*)?(?:\(|\/[*/])|\bexport(?:\s|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|\/\/[^\n]*\n)*\{(?:\s|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|\/\/[^\n]*\n)*\}/;

export function parseModuleRecord(
  code: string,
  lang: 'js' | 'tsx'
): ModuleRecord | null | undefined {
  // Vite 5-7 compatibility: only Vite 8 exports `parseSync`.
  if (typeof vite.parseSync !== 'function') return undefined;
  if (NEEDS_AST_RE.test(code)) return undefined;

  // Same parser options as `vite.parseAst`.
  const { errors, module } = vite.parseSync(`file.${lang}`, code, { lang, preserveParens: false });
  if (errors.length > 0) return null;

  // Exporting an imported binding (`import { a } from 'x'; export { a }`) is
  // reported with the import statement's span and request; only `export ... from`
  // is a re-export.
  const importStarts = new Set(module.staticImports.map(({ start }) => start));
  const reExports = module.staticExports.flatMap((declaration) => {
    const moduleRequest = declaration.entries[0]?.moduleRequest;
    return moduleRequest && !importStarts.has(declaration.start)
      ? [{ ...declaration, moduleRequest }]
      : [];
  });

  // oxc can report one import() twice, for example inside a destructuring assignment.
  const dynamicImports = new Map(module.dynamicImports.map((entry) => [entry.start, entry]));

  return { imports: module.staticImports, reExports, dynamicImports: [...dynamicImports.values()] };
}
