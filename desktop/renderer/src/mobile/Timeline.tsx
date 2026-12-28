import { memo, useMemo, useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Brain, Check, ChevronRight, CircleAlert, Globe, LoaderCircle } from 'lucide-react';
import { remarkAutolinkBoundary } from '../../../../src/desktop/markdown-autolinks.ts';
import { MEMORY_SCOPE_LABELS, memoryNoticeText, memoryScopes } from '../../../../src/desktop/memory-text.ts';
import type { TimelineItem } from '../../../../src/desktop/protocol.ts';
import { groupTimeline, visibleTimeline, type RailStep, type TimelineBlock } from '../timeline.ts';
import { CodeBlock } from '../CodeBlock.tsx';
import { MessageCode } from '../FileLink.tsx';
import { toolDetail, toolLabel, toolNote } from '../tool-labels.ts';
import { MessageImages } from './MessageImages.tsx';

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;

type TimelineProps = {
  /** 这段对话所在的会话：取历史消息里图片的缩略图和原图要用。 */
  sessionId: string;
  items: TimelineItem[];
  /** 这一轮还没跑完。 */
  running: boolean;
  /** 会话所在仓库的根目录，步骤里的路径按它写成相对路径。 */
  root?: string;
  /** 点了「等你确认」的那一步，把确认抽屉打开。 */
  onOpenApproval(): void;
  /** 上次的任务被中断了：「继续」把这一轮接着做下去，「忽略」只清掉提示。 */
  onContinue(): void;
  onIgnoreInterrupted(): void;
};

/**
 * 手机上的对话：提问是右边的气泡，回复铺满整行，工具调用折成一行「N 次工具」，点开才看每一步。
 * 分组和折叠规则和桌面是同一套（timeline.ts 的 groupTimeline），只是画法换成窄屏的。
 */
export function Timeline({ sessionId, items, running, root, onOpenApproval, onContinue, onIgnoreInterrupted }: TimelineProps) {
  const blocks = useMemo(() => groupTimeline(visibleTimeline(items), running), [items, running]);
  return (
    <div className="m-timeline">
      {blocks.map((block) =>
        block.kind === 'rail' ? (
          <Rail key={block.id} block={block} root={root} onOpenApproval={onOpenApproval} />
        ) : (
          <Entry
            key={block.item.id}
            sessionId={sessionId}
            block={block}
            running={running}
            onContinue={onContinue}
            onIgnoreInterrupted={onIgnoreInterrupted}
          />
        ),
      )}
    </div>
  );
}

function Entry({
  sessionId,
  block,
  running,
  onContinue,
  onIgnoreInterrupted,
}: {
  sessionId: string;
  block: Extract<TimelineBlock, { kind: 'entry' }>;
  running: boolean;
  onContinue(): void;
  onIgnoreInterrupted(): void;
}) {
  const { item, summary } = block;
  switch (item.kind) {
    case 'user':
      return (
        <div className="m-user">
          <div className="m-bubble">
            {item.skill ? <span className="m-skill">/{item.skill}</span> : null}
            {item.text}
            <MessageImages sessionId={sessionId} item={item} />
          </div>
        </div>
      );
    case 'assistant':
      return (
        <div className="m-assistant">
          {item.text ? <MarkdownText text={item.text} /> : item.state === 'streaming' ? <span className="m-typing" aria-label="正在输入" /> : null}
          {item.error ? <p className="m-error">{item.error}</p> : null}
          {summary ? <p className="m-meta">{summaryLine(summary)}</p> : null}
        </div>
      );
    case 'notice':
      // 上次的任务被中断了：和桌面端一样给「继续」「忽略」，不然这个标记在手机上永远清不掉。
      if (item.continuePrompt) {
        return (
          <div className="m-interrupted" role="group" aria-label="上次的任务被中断了">
            <p>{item.text}</p>
            <div className="m-interrupted-actions">
              <button type="button" className="m-primary" disabled={running} onClick={onContinue}>
                继续
              </button>
              <button type="button" className="m-secondary" disabled={running} onClick={onIgnoreInterrupted}>
                忽略
              </button>
            </div>
          </div>
        );
      }
      return <p className={`m-notice${item.tone === 'error' ? ' is-error' : ''}`}>{item.text}</p>;
    case 'memory': {
      // 没有改动、只有被拦下的：手机上也要说一声，不然这条记忆就悄悄丢了。
      if (item.changes.length === 0 && (item.blocked?.length || item.failure)) return <p className="m-notice is-error">{memoryNoticeText(item)}</p>;
      const where = memoryScopes(item.changes).map((scope) => MEMORY_SCOPE_LABELS[scope].text).join('、');
      return (
        <p className="m-notice">
          {item.state === 'undone' ? '撤销了一次记忆改动' : `小黑更新了记忆${where ? `（${where}）` : ''}`}
        </p>
      );
    }
    case 'browser':
      return (
        <p className="m-notice">
          <Globe size={13} aria-hidden /> {item.title || item.url || '打开了网页'}
          {item.actions.length > 1 ? ` · ${item.actions.length} 步操作` : ''}
        </p>
      );
    default:
      return null;
  }
}

function summaryLine(summary: { turns: number; tools: number; durationMs?: number }): string {
  const parts = [`${summary.turns} 轮`];
  if (summary.tools > 0) parts.push(`${summary.tools} 次工具`);
  if (summary.durationMs) parts.push(duration(summary.durationMs));
  return parts.join(' · ');
}

function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 回复正文。流式时每个 delta 都会重渲染，memo 保证别的条目不跟着重新解析。 */
const MarkdownText = memo(function MarkdownText({ text }: { text: string }) {
  return (
    <div className="assistant-message markdown m-markdown">
      <Markdown remarkPlugins={[remarkGfm, remarkAutolinkBoundary]} components={markdownComponents}>
        {text}
      </Markdown>
    </div>
  );
});

const markdownComponents: Components = {
  // 链接在新页签打开；手机口不提供文件预览，回复里的本机路径就是普通文字。
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  // 行内代码里的网址可点（手机浏览器新页签打开）；本机路径没有 FileLinkContext，不会变成链接。
  code: MessageCode,
  // 页面的 CSP 不让加载外部图片，模型回复里的图片只留说明文字。
  img: ({ alt }) => <span className="m-img-alt">{alt ? `[图片：${alt}]` : '[图片]'}</span>,
  // 宽表格在窄屏上横向滚动，不撑破页面。
  table: ({ children }) => (
    <div className="m-table-scroll">
      <table>{children}</table>
    </div>
  ),
  // 代码块右上角的复制按钮：手机上没有悬停，一直显着。
  pre: CodeBlock,
};

function Rail({ block, root, onOpenApproval }: { block: Extract<TimelineBlock, { kind: 'rail' }>; root?: string; onOpenApproval(): void }) {
  const pending = block.items.some((step) => step.kind === 'tool' && step.approval?.state === 'pending');
  const [expanded, setExpanded] = useState(false);
  // 折叠的轨点开看；没折叠的（最新一轮、有在跑或等确认的步骤）直接展开。
  const open = !block.folded || expanded;
  return (
    <div className={`m-rail${pending ? ' is-waiting' : ''}`}>
      {block.folded ? (
        <button type="button" className="m-rail-toggle" aria-expanded={open} onClick={() => setExpanded((value) => !value)}>
          <ChevronRight size={14} className={open ? 'is-open' : ''} aria-hidden />
          {railLabel(block.items)}
        </button>
      ) : null}
      {open ? (
        <ol className="m-steps">
          {block.items.map((step) =>
            step.kind === 'thought' ? <Thought key={step.id} step={step} /> : <Step key={step.id} item={step} root={root} onOpenApproval={onOpenApproval} />,
          )}
        </ol>
      ) : null}
    </div>
  );
}

/** 折起来的轨上那一行：做了几次工具、想了几段。 */
function railLabel(items: RailStep[]): string {
  const thoughts = items.filter((step) => step.kind === 'thought').length;
  const tools = items.length - thoughts;
  if (tools === 0) return `思考 ${thoughts} 段`;
  return thoughts > 0 ? `${tools} 次工具 · 思考 ${thoughts} 段` : `${tools} 次工具`;
}

function Thought({ step }: { step: Extract<RailStep, { kind: 'thought' }> }) {
  return (
    <li className="m-step is-thought">
      <details>
        <summary>
          <Brain size={14} aria-hidden />
          <span className="m-step-name">{step.live ? '正在思考' : '思考'}</span>
        </summary>
        <p className="m-step-text">{step.text}</p>
      </details>
    </li>
  );
}

function Step({ item, root, onOpenApproval }: { item: ToolItem; root?: string; onOpenApproval(): void }) {
  const waiting = item.approval?.state === 'pending';
  const denied = item.approval?.state === 'deny';
  const detail = toolDetail(item.args, root);
  const note = toolNote(item);
  const hasBody = Boolean(item.diff || item.output);
  const state = waiting ? 'waiting' : denied || item.state === 'error' ? 'error' : item.state;
  const head = (
    <>
      <span className={`m-step-icon is-${state}`} aria-hidden>
        {state === 'running' ? <LoaderCircle size={14} className="m-spin" /> : state === 'complete' ? <Check size={14} /> : <CircleAlert size={14} />}
      </span>
      <span className="m-step-name">{toolLabel(item.name)}</span>
      {detail ? <span className="m-step-detail">{detail}</span> : null}
      {note ? <span className="m-step-note">{note}</span> : null}
    </>
  );
  return (
    <li className={`m-step is-${state}`}>
      {waiting ? (
        <button type="button" className="m-step-line is-button" onClick={onOpenApproval}>
          {head}
          <span className="m-step-tag">等你确认</span>
        </button>
      ) : hasBody ? (
        <details>
          <summary className="m-step-line">{head}</summary>
          {item.diff ? <pre className="m-step-pre">{item.diff}</pre> : null}
          {item.output && !item.diff ? <pre className="m-step-pre">{item.output}</pre> : null}
        </details>
      ) : (
        <div className="m-step-line">{head}</div>
      )}
      {denied ? <p className="m-step-text">已拒绝</p> : null}
    </li>
  );
}
