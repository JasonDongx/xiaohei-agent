/**
 * 在浏览器窗口页面里执行的脚本。纯字符串、不依赖 Electron，方便单独验证语法与行为。
 */

/** 读取页面 URL、标题、可见文本和可交互元素。 */
export const SNAPSHOT_SCRIPT = `(() => {
  const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 8000);
  const esc = (value) => String(value || '').replace(/["\\\\]/g, '\\\\$&');
  const selectorFor = (el) => {
    if (el.id) return '#' + CSS.escape(el.id);
    const aria = el.getAttribute('aria-label');
    if (aria) return el.tagName.toLowerCase() + '[aria-label="' + esc(aria) + '"]';
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.prototype.filter.call(parent.children, (child) => child.tagName === node.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      if (node.id) { parts[0] = '#' + CSS.escape(node.id); break; }
      node = parent;
    }
    return parts.join(' > ');
  };
  const nodes = Array.prototype.slice.call(document.querySelectorAll('button, a, input, textarea, select, [contenteditable="true"], [role="button"]'));
  const interactive = [];
  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
    interactive.push({
      tag: el.tagName.toLowerCase(),
      text: String(el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      selector: selectorFor(el),
      disabled: Boolean(el.disabled),
    });
    if (interactive.length >= 40) break;
  }
  return { url: location.href, title: document.title, text, interactive };
})()`;

/** 读页面可见文字，压掉多余空行。「浏览器」页里用户点了「附带页面正文」才会跑。 */
export const PAGE_TEXT_SCRIPT = `(() => {
  const text = document.body && document.body.innerText ? document.body.innerText : '';
  return text.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
})()`;

/** 点击匹配选择器的第一个元素。 */
export function clickScript(selector: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: '找不到元素：' + ${JSON.stringify(selector)} };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.click();
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      text: String(el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
    };
  })()`;
}

/** 向输入框写入文本，可选回车提交。 */
export function typeScript(selector: string, text: string, submit: boolean): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: '找不到元素：' + ${JSON.stringify(selector)} };
    el.focus();
    const value = ${JSON.stringify(text)};
    if (el.isContentEditable) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('insertText', false, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor && descriptor.set) descriptor.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      return { ok: false, error: '元素不可输入（不是 input/textarea/contenteditable）' };
    }
    if (${submit ? 'true' : 'false'}) {
      for (const type of ['keydown', 'keypress', 'keyup']) {
        el.dispatchEvent(new KeyboardEvent(type, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }));
      }
    }
    return { ok: true, tag: el.tagName.toLowerCase() };
  })()`;
}
