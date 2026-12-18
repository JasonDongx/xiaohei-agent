import type { DesktopBridge, StartupStateView } from '../../../../src/desktop/protocol.ts';

// 启动失败页：Host 没起来时主进程加载的就是这个页面。不引 React，纯 DOM，越小越快。
const bridge = (window as Window & { xiaoheiDesktop?: DesktopBridge }).xiaoheiDesktop;

const root = document.getElementById('startup');
if (!root) throw new Error('缺少 #startup 容器');

const style = document.createElement('style');
style.textContent = `
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 32px 36px;
    font: 14px/1.6 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: #fcfdfc;
    color: #1c1f1d;
  }
  h1 { margin: 0 0 4px; font-size: 20px; }
  p { margin: 0 0 16px; color: #5b625e; }
  h2 { margin: 20px 0 6px; font-size: 13px; color: #5b625e; font-weight: 600; }
  pre {
    margin: 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: #f1f3f1;
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 220px;
    overflow: auto;
  }
  .actions { display: flex; gap: 10px; margin-top: 22px; }
  button {
    padding: 7px 16px;
    border: 1px solid #cfd4d0;
    border-radius: 8px;
    background: #fff;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  button.primary { border-color: #2f6f55; background: #2f6f55; color: #fff; }
  button:disabled { opacity: 0.55; cursor: default; }
  @media (prefers-color-scheme: dark) {
    body { background: #171717; color: #e8eae8; }
    p, h2 { color: #9aa19d; }
    pre { background: #222422; }
    button { background: #222422; border-color: #3a3d3b; }
    button.primary { background: #3c8c6c; border-color: #3c8c6c; }
  }
`;
document.head.append(style);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

const phase = el('p', '正在读取失败原因…');
const reason = el('pre', '');
const logs = el('pre', '');
const retry = el('button', '重试启动');
retry.className = 'primary';
const relaunch = el('button', '重启应用');
const openLogs = el('button', '打开日志目录');
const actions = el('div');
actions.className = 'actions';
actions.append(retry, relaunch, openLogs);

root.append(el('h1', '小黑没能启动'), phase, actions, el('h2', '原因'), reason, el('h2', 'Host 日志（最后几行）'), logs);

function render(state: StartupStateView): void {
  phase.textContent = state.phase ? `卡在这一步：${state.phase}` : '卡在这一步：（主进程没记下阶段）';
  reason.textContent = state.message || '（主进程没有给出原因）';
  logs.textContent = state.logs.length > 0 ? state.logs.join('\n') : '（Host 没有任何输出）';
}

function setBusy(busy: boolean): void {
  retry.disabled = busy;
  relaunch.disabled = busy;
  openLogs.disabled = busy;
  retry.textContent = busy ? '正在重试…' : '重试启动';
}

function showError(error: unknown): void {
  reason.textContent = error instanceof Error ? error.message : String(error);
}

if (!bridge) {
  phase.textContent = '这个页面只能在桌面端里打开。';
  setBusy(true);
} else {
  void bridge.getStartupState().then(render, showError);

  retry.addEventListener('click', () => {
    setBusy(true);
    // 重试成功时主进程会把窗口换成主界面，这个页面会被卸载；还失败才会拿到新的状态。
    void bridge
      .retryStartup()
      .then(render, showError)
      .finally(() => setBusy(false));
  });

  relaunch.addEventListener('click', () => {
    setBusy(true);
    void bridge.relaunchApp().catch(showError);
  });

  openLogs.addEventListener('click', () => {
    void bridge.openLogsDir().catch(showError);
  });
}
