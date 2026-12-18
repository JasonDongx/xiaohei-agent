/**
 * 快捷键里那几颗修饰键在各平台的写法：macOS 上是 ⌘ / ⌥，Windows / Linux 上是 Ctrl / Alt。
 * 功能上两边都认（监听时 metaKey || ctrlKey），这里只管界面上怎么显示。
 */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);
export const MOD_KEY = IS_MAC ? '⌘' : 'Ctrl';
export const ALT_KEY = IS_MAC ? '⌥' : 'Alt';

/** 把「⌘B」「⌘⌥B」这类提示换成当前平台的写法。 */
export function platformKeys(keys: string): string {
  return keys.replaceAll('⌘', MOD_KEY).replaceAll('⌥', ALT_KEY);
}
