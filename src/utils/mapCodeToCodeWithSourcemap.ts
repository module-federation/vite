import { CodeRewriter, createSourceMap } from './codeRewriter';

export async function mapCodeToCodeWithSourcemap(code?: string | Promise<string>) {
  const resolvedCode = await code;

  if (resolvedCode === undefined) {
    return;
  }

  return {
    code: resolvedCode,
    map: createSourceMap(resolvedCode),
  };
}

export function insertWithSourcemap(code: string, offset: number, text: string, id: string) {
  const rewriter = new CodeRewriter(code);
  rewriter.overwrite(offset, offset, text);

  return { code: rewriter.toString(), map: rewriter.generateMap(id) };
}
