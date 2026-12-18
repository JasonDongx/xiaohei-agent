// 纯函数，服务端（翻译方向）和划词浮窗（默认标签页）共用。

export type TranslateTarget = 'zh' | 'en';

/**
 * 中文为主就译成英文，其余（含日文、韩文、纯符号）都译成中文。
 * 一个汉字和一个外文单词各算一份，这样「用 React 写一个 useEffect」这种夹英文术语的中文句子也算中文。
 */
export function translateTarget(text: string): TranslateTarget {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'zh';
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = text.match(/[^\P{L}\p{Script=Han}]+/gu)?.length ?? 0;
  return han > 0 && han / (han + words) >= 0.5 ? 'en' : 'zh';
}
