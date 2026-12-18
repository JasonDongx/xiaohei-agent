// 终端里问小黑一句：和桌面端同一套内核（src/agent.ts），工作目录是本仓库。
// 用法：npm run agent -- "问题"
//      SESSION=cli npm run agent -- "问题"     会话 id，默认 cli，记录在 data/pi-sessions/<id>.jsonl
//      APPROVE=1 npm run agent -- "问题"       需要确认的操作一律同意（验收用）
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovalDecision, ApprovalRequest } from '../src/agent-guard.ts';
import { runChat } from '../src/agent.ts';
import { openChatSession } from '../src/desktop/chat-sessions.ts';
import { assistantError, assistantText } from '../src/desktop/views.ts';
import { loadSettingsEnv } from './settings-env.ts';
import { trustSystemCA } from './system-ca.ts';

trustSystemCA();
await loadSettingsEnv();

const root = fileURLToPath(new URL('..', import.meta.url));
const dataDir = path.join(root, 'data');
const agentDir = path.join(dataDir, 'pi-agent');
process.env.PI_CODING_AGENT_DIR ??= agentDir;

const question = process.argv.slice(2).join(' ') || '这个项目叫什么名字？';
const sessionId = process.env.SESSION ?? 'cli';
const sessionManager = await openChatSession(dataDir, sessionId, root);
console.log(`session=${sessionId} entries=${sessionManager.getEntries().length}`);

const abort = new AbortController();
process.once('SIGINT', () => abort.abort());

const last = await runChat(question, {
  sessionManager,
  projectRoot: root,
  scratchDir: path.join(dataDir, 'scratch'),
  agentDir,
  sessionId,
  signal: abort.signal,
  approve,
  grants: new Set(),
  onEvent(event) {
    switch (event.type) {
      case 'message_update':
        if (event.assistantMessageEvent.type === 'text_delta') process.stdout.write(event.assistantMessageEvent.delta);
        break;
      case 'message_end':
        if (event.message.role === 'assistant') {
          const { usage, stopReason } = event.message;
          const prefix = usage.input + usage.cacheRead;
          const hit = prefix === 0 ? 0 : Math.round((usage.cacheRead / prefix) * 100);
          console.log(`\n[turn] stop=${stopReason} in=${usage.input} cacheRead=${usage.cacheRead} hit=${hit}% out=${usage.output}`);
        }
        break;
      case 'tool_execution_start':
        console.log(`\n[tool] ${event.toolName} ${clip(JSON.stringify(event.args))}`);
        break;
      case 'tool_execution_end':
        console.log(`[tool] ${event.toolName} ${event.isError ? '失败' : '完成'}`);
        break;
      case 'compaction_end':
        console.log(`[compaction] ${event.result ? `整理了 ${event.result.tokensBefore} token` : (event.errorMessage ?? '跳过')}`);
        break;
      case 'auto_retry_start':
        console.log(`[retry] ${event.attempt}/${event.maxAttempts} ${event.errorMessage}`);
        break;
      default:
        break;
    }
  },
});

if (!last) {
  console.log('\n没有收到模型回复');
  process.exitCode = 1;
} else {
  const error = assistantError(last);
  if (error) {
    console.log(`\n[error] ${error}`);
    process.exitCode = 1;
  } else if (!assistantText(last)) {
    console.log('\n（回复里没有文字）');
  }
}

async function approve(request: ApprovalRequest): Promise<ApprovalDecision> {
  console.log(`\n[确认] ${request.title}${request.risk ? `（${request.risk}）` : ''}`);
  if (request.detail) console.log(request.detail);
  if (process.env.APPROVE === '1') {
    console.log('[确认] APPROVE=1，自动同意');
    return 'allow';
  }
  if (!process.stdin.isTTY) {
    console.log('[确认] 非交互终端，拒绝（需要确认时请在 TTY 下跑，或设 APPROVE=1）');
    return 'deny';
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const options = request.grant ? '[y] 允许 [a] 本会话都允许 [N] 拒绝' : '[y] 允许 [N] 拒绝';
    const answer = (await rl.question(`${options} > `)).trim().toLowerCase();
    if (answer === 'a' && request.grant) return 'allow-session';
    return answer === 'y' || answer === 'yes' ? 'allow' : 'deny';
  } finally {
    rl.close();
  }
}

function clip(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
