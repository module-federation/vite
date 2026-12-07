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

export function overwriteWithSourcemap(
  code: string,
  start: number,
  end: number,
  content: string,
  id: string
) {
  const rewriter = new CodeRewriter(code);
  rewriter.overwrite(start, end, content);

  return { code: rewriter.toString(), map: rewriter.generateMap(id) };
}
