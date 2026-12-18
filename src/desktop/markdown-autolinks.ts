// GFM 的自动链接（直接写在正文里的网址，没走 [文字](网址) 语法）只认空白字符当结尾，
// 中文回复里常见的 `（https://…）今天…`、`https://…，后面` 会把括号和后面一整句都吞进链接。
// 这里在渲染前把自动链接截到第一个中文/全角字符之前，截下来的字原样还回正文。
// 只动自动链接（链接文字就是网址本身），手写的 `[文字](https://…/中文)` 不碰。

// 中文、全角标点、假名、谚文、常见 emoji：出现在网址里说明链接已经越界了。
const NON_URL_CHAR =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{1f000}-\u{1faff}\u2600-\u27bf]/u;
// 截断后剩下的还得像个网址：有协议头（或 www.），后面跟着主机名的第一个字符。
const URL_HEAD = /^(?:https?:\/\/|www\.)[^\s/?#]/i;

export type AutolinkSplit = { url: string; rest: string };

/**
 * 自动链接的文字被中文尾巴拖长时切开：
 * `https://a.com/x）今天…` → 链接 `https://a.com/x`，剩下的 `）今天…` 回正文。
 * 不用切、或切完不像网址时返回 null（保持原样）。
 */
export function splitAutolink(value: string): AutolinkSplit | null {
  const index = value.search(NON_URL_CHAR);
  if (index <= 0) return null;
  const url = value.slice(0, index);
  if (!URL_HEAD.test(url)) return null;
  return { url, rest: value.slice(index) };
}

type MdNode = { type: string; url?: string; value?: string; children?: MdNode[] };

/** 自动链接的 url 与链接文字之间只差一个协议头（`www.x.com` 的 url 是 `http://www.x.com`）。 */
function autolinkPrefix(url: string, text: string): string | null {
  if (url === text) return '';
  for (const prefix of ['http://', 'https://']) {
    if (url === prefix + text) return prefix;
  }
  return null;
}

function trimTree(node: MdNode): void {
  const children = node.children;
  if (!children) return;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === 'link' && typeof child.url === 'string' && child.children?.length === 1) {
      const text = child.children[0]!;
      if (text.type === 'text' && typeof text.value === 'string') {
        const prefix = autolinkPrefix(child.url, text.value);
        const split = prefix === null ? null : splitAutolink(text.value);
        if (prefix !== null && split) {
          text.value = split.url;
          child.url = prefix + split.url;
          children.splice(index + 1, 0, { type: 'text', value: split.rest });
          index++;
        }
      }
    }
    trimTree(child);
  }
}

/** remark 插件：接在 remark-gfm 后面跑，把被自动链接吞进去的中文还回正文。 */
export function remarkAutolinkBoundary() {
  return (tree: unknown): void => trimTree(tree as MdNode);
}
