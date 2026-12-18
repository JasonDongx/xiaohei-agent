// 大 Markdown 分段渲染：一次把几 MB 的文档交给 react-markdown 会卡住界面。
// 在顶层空行处切成几十 KB 一段，各段分批渲染。代码围栏里面、缩进续行前面不切。纯函数，join('') 一定等于原文。
// 已知的取舍：只有超过 15KB 的文档才会切；引用式链接定义（[x]: url）靠 referenceDefinitions 补进每一段，脚注（[^1]）不行，跨段会失效。

// react-markdown 大约 5ms/KB：每段 10KB 左右，一帧里渲染一段不会明显掉帧。
export const MARKDOWN_CHUNK_TARGET = 10_000;

export function splitMarkdown(text: string, target = MARKDOWN_CHUNK_TARGET): string[] {
  if (text.length <= target * 1.5) return [text];

  const chunks: string[] = [];
  let chunkStart = 0;
  let fence: { char: string; length: number } | null = null;
  let position = 0;

  while (position < text.length) {
    const newline = text.indexOf('\n', position);
    const lineEnd = newline < 0 ? text.length : newline + 1;
    const line = text.slice(position, lineEnd);

    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      const run = marker[1]!;
      if (!fence) fence = { char: run[0]!, length: run.length };
      else if (run[0] === fence.char && run.length >= fence.length && line.slice(marker[0].length).trim() === '') fence = null;
    }

    // 在围栏外的空行上、段已经够大、而且下一行不是缩进续行时，在这一行之后切开。
    if (!fence && lineEnd - chunkStart >= target && line.trim() === '' && lineEnd < text.length) {
      const next = text[lineEnd];
      if (next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') {
        chunks.push(text.slice(chunkStart, lineEnd));
        chunkStart = lineEnd;
      }
    }
    position = lineEnd;
  }
  chunks.push(text.slice(chunkStart));
  return chunks;
}

/** 全文里的引用式链接定义（[x]: url "title"），一行一条。切段后附在每一段末尾，别的段里的 [text][x] 才找得到。脚注定义不算。 */
export function referenceDefinitions(text: string): string {
  const lines = text.match(/^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S.*$/gm);
  return lines ? lines.join('\n') : '';
}
