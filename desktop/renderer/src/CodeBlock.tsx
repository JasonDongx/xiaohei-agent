// 回复里的代码块（react-markdown 的 pre）：右上角一个复制按钮。长链接、命令、配置这类内容
// 手选容易漏字，点一下整块带走。鼠标移上去或键盘 Tab 过来时出现，触屏设备一直淡着显示。
// 复制的内容从渲染出来的 DOM 读，流式中还没写完也能复制到当下的全部文字。
import { createContext, useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import type { ExtraProps } from 'react-markdown';
import { Check, Copy } from 'lucide-react';
import { copyText } from './clipboard.ts';

type PreProps = ComponentPropsWithoutRef<'pre'> & ExtraProps;

/** 这段 code 是不是躺在代码块里：代码块里的网址不画成行内链接，整块靠右上角的复制按钮带走。 */
export const CodeBlockContext = createContext(false);

/** 复制成功、失败后各停留多久恢复。 */
const COPIED_MS = 1200;
const FAILED_MS = 2000;

type CopyState = 'idle' | 'copied' | 'failed';

export function CodeBlock({ node: _node, children, ...rest }: PreProps) {
  const preRef = useRef<HTMLPreElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [state, setState] = useState<CopyState>('idle');
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    const ok = await copyText(preRef.current?.textContent ?? '');
    window.clearTimeout(timer.current);
    setState(ok ? 'copied' : 'failed');
    timer.current = window.setTimeout(() => setState('idle'), ok ? COPIED_MS : FAILED_MS);
  }

  const label = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制';
  return (
    <div className="code-block">
      <pre {...rest} ref={preRef}>
        <CodeBlockContext.Provider value>{children}</CodeBlockContext.Provider>
      </pre>
      <button
        type="button"
        className={`code-copy${state === 'failed' ? ' is-failed' : ''}`}
        title={state === 'failed' ? '浏览器没让复制，选中代码手动复制' : '复制整块代码'}
        aria-label={label}
        onClick={() => void copy()}
      >
        {state === 'copied' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
        <span>{label}</span>
      </button>
    </div>
  );
}
