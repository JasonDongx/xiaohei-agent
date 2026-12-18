import { useCallback, useEffect, useRef, useState } from 'react';
import type { McpListView, McpLoginView, McpServerView } from '../../../src/desktop/protocol.ts';
import { SERVER_NAME, suggestServerName } from '../../../src/mcp-names.ts';
import {
  addMcpServer,
  cancelMcpLogin,
  checkMcp,
  getMcp,
  getMcpLogin,
  importMcp,
  logoutMcp,
  removeMcpServer,
  saveMcpServer,
  setMcpEnabled,
  startMcpLogin,
} from './api.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

const LOGIN_POLL_MS = 1500;
const DELETE_CONFIRM_MS = 3000;

const IMPORT_PLACEHOLDER = `{
  "mcpServers": {
    "sentry": { "url": "https://mcp.sentry.dev/mcp" },
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }
  }
}`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Chip = { text: string; tone: 'ok' | 'warn' | 'bad' | 'off'; detail?: string };

/** 一行右边的状态小标：配置有误 > 已关闭 > 最近一次检查的结果。 */
function chipFor(server: McpServerView, checking: boolean): Chip {
  if (server.error) return { text: '配置有误', tone: 'bad', detail: server.error };
  if (!server.enabled) return { text: '已关闭', tone: 'off' };
  const status = server.status;
  if (!status) return { text: checking ? '检查中…' : '还没检查', tone: 'off' };
  switch (status.state) {
    case 'connected':
      return { text: `已连接 · ${status.tools.length} 个工具`, tone: 'ok' };
    case 'needs-auth':
      return { text: '需要登录', tone: 'warn' };
    case 'connecting':
      return { text: '连接中…', tone: 'off' };
    case 'disabled':
      return { text: '已关闭', tone: 'off' };
    default:
      return { text: '连不上', tone: 'bad', detail: status.error };
  }
}

const EXPOSURE_LABEL: Record<McpServerView['exposure'], string> = {
  direct: '',
  deferred: '按需搜索',
  hidden: '已隐藏',
};

/** 设置页的「MCP 服务」小节：接入、编辑、检查连接、OAuth 登录。 */
export function McpSettings() {
  const [view, setView] = useState<McpListView | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** 真连一遍所有启用的服务。慢，所以不挡着界面：先显示配置，状态回来再补。 */
  const runCheck = useCallback(async () => {
    setChecking(true);
    try {
      const next = await checkMcp();
      if (alive.current) setView(next);
    } catch (caught) {
      if (alive.current) setNotice(errorText(caught));
    } finally {
      if (alive.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    getMcp().then(
      (next) => {
        if (!alive.current) return;
        setView(next);
        if (next.servers.some((server) => server.enabled && !server.error)) void runCheck();
      },
      (caught: unknown) => {
        if (alive.current) setError(errorText(caught));
      },
    );
  }, [runCheck]);

  /** 改配置的请求：成功后换上新的列表，再把状态重新查一遍。 */
  const change = useCallback(
    async (request: () => Promise<McpListView>, recheck = true): Promise<boolean> => {
      setNotice('');
      try {
        const next = await request();
        if (!alive.current) return true;
        setView(next);
        if (recheck) void runCheck();
        return true;
      } catch (caught) {
        if (alive.current) setNotice(errorText(caught));
        return false;
      }
    },
    [runCheck],
  );

  const canEdit = view !== null && !view.fileError;

  return (
    <SettingsBlock
      title="MCP 服务"
      hint="接入外部的 MCP 服务，小黑就能用它们提供的工具。调用这些工具默认要你确认（服务自己标了「只读」的除外，全自动模式也不问）。远程服务需要登录时点「登录」，会在系统浏览器里授权。改动从下一次提问开始生效。"
    >
      <div className="settings-card">
        {error ? <p className="mcp-empty">读取失败：{error}</p> : null}
        {view?.fileError ? <p className="mcp-empty is-bad">{view.fileError}。先手动修好这个文件再回来，小黑不会覆盖它。</p> : null}
        {view && !view.fileError && view.servers.length === 0 && !adding ? (
          <p className="mcp-empty">还没有接入 MCP 服务。点下面的「添加服务」，填一个网址或命令就行。</p>
        ) : null}
        {!view && !error ? <p className="mcp-empty">正在读取…</p> : null}

        {view && view.servers.length > 0 ? (
          <ul className="mcp-list">
            {view.servers.map((server) => (
              <McpRow
                key={server.name}
                server={server}
                checking={checking}
                canEdit={canEdit}
                onChange={change}
                onRecheck={runCheck}
                onNotice={setNotice}
              />
            ))}
          </ul>
        ) : null}

        {canEdit && adding ? (
          <AddServer
            existing={view?.servers.map((server) => server.name) ?? []}
            onDone={() => setAdding(false)}
            onChange={change}
            onNotice={setNotice}
          />
        ) : null}

        {notice ? <p className="mcp-notice" role="alert">{notice}</p> : null}

        <div className="mcp-foot">
          {canEdit && !adding ? (
            <button type="button" className="settings-button" onClick={() => setAdding(true)}>
              添加服务
            </button>
          ) : null}
          <button type="button" className="settings-button is-quiet" disabled={checking || !view} onClick={() => void runCheck()}>
            {checking ? '检查中…' : '重新检查连接'}
          </button>
          {view?.configErrors.length ? <span className="mcp-foot-note is-bad">{view.configErrors.join('；')}</span> : null}
        </div>
      </div>
      {view ? (
        <p className="mcp-file">
          配置在 <code>{view.file}</code>，格式和 Claude Desktop 的 <code>mcpServers</code> 一样，也可以直接改。OAuth 登录凭证由 pi 存在同目录的 <code>mcp-auth.json</code>；
          请求头里写死的密钥是明文，能用 OAuth 就用 OAuth。
        </p>
      ) : null}
    </SettingsBlock>
  );
}

// ---- 一行 ----

type RowProps = {
  server: McpServerView;
  checking: boolean;
  canEdit: boolean;
  onChange(request: () => Promise<McpListView>, recheck?: boolean): Promise<boolean>;
  onRecheck(): Promise<void>;
  onNotice(text: string): void;
};

function McpRow({ server, checking, canEdit, onChange, onRecheck, onNotice }: RowProps) {
  const chip = chipFor(server, checking);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [login, setLogin] = useState<McpLoginView>(server.login);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(confirmTimer.current);
    };
  }, []);

  // 登录进行中：每隔一会儿问一次进度，结束了就重新检查连接。
  const waiting = login.status === 'waiting';
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      getMcpLogin(server.name).then(
        (next) => {
          if (!alive.current) return;
          setLogin(next);
          if (next.status === 'done') void onRecheck();
        },
        () => undefined,
      );
    }, LOGIN_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, server.name, onRecheck]);

  async function startLogin() {
    onNotice('');
    try {
      const next = await startMcpLogin(server.name);
      if (!alive.current) return;
      setLogin(next);
      if (next.status === 'done') void onRecheck();
    } catch (caught) {
      onNotice(errorText(caught));
    }
  }

  async function cancelLogin() {
    setLogin({ status: 'idle' });
    await cancelMcpLogin(server.name).catch(() => undefined);
  }

  function startEdit() {
    setText(JSON.stringify(server.raw, null, 2));
    setEditing(true);
    onNotice('');
  }

  async function saveEdit() {
    let config: unknown;
    try {
      config = JSON.parse(text);
    } catch (caught) {
      onNotice(`不是合法的 JSON：${errorText(caught)}`);
      return;
    }
    if (await onChange(() => saveMcpServer(server.name, config))) setEditing(false);
  }

  function askDelete() {
    if (!confirming) {
      setConfirming(true);
      confirmTimer.current = setTimeout(() => setConfirming(false), DELETE_CONFIRM_MS);
      return;
    }
    clearTimeout(confirmTimer.current);
    void onChange(() => removeMcpServer(server.name), false);
  }

  const exposure = EXPOSURE_LABEL[server.exposure];
  const needsLogin = server.kind === 'http' && server.enabled && !server.error && server.status?.state === 'needs-auth';
  const canLogout = server.kind === 'http' && server.enabled && !server.error && server.status?.state === 'connected';

  return (
    <li className="mcp-row">
      <div className="mcp-main">
        <div className="mcp-title">
          <strong>{server.name}</strong>
          <span className="mcp-kind">{server.kind === 'http' ? '远程' : '本地'}</span>
          {exposure ? <span className="mcp-kind">{exposure}</span> : null}
          <span className={`mcp-chip is-${chip.tone}`}>{chip.text}</span>
        </div>
        <code className="mcp-target" title={server.target}>{server.target}</code>
        {chip.detail ? <p className="mcp-detail is-bad">{chip.detail}</p> : null}
        {waiting ? (
          <p className="mcp-detail">
            正在等你在浏览器里完成授权…
            {login.url ? (
              <>
                {' '}没弹出来？<a href={login.url} target="_blank" rel="noreferrer">打开授权页</a>
              </>
            ) : null}
          </p>
        ) : null}
        {login.status === 'failed' ? <p className="mcp-detail is-bad">登录没成功：{login.error}</p> : null}
        {login.status === 'done' && !waiting ? <p className="mcp-detail is-ok">已登录。</p> : null}
      </div>

      <div className="mcp-actions">
        {waiting ? (
          <button type="button" className="settings-button is-quiet" onClick={() => void cancelLogin()}>
            取消登录
          </button>
        ) : needsLogin ? (
          <button type="button" className="settings-button" onClick={() => void startLogin()}>
            登录
          </button>
        ) : null}
        {canLogout && !waiting ? (
          <button type="button" className="mcp-link" onClick={() => void onChange(() => logoutMcp(server.name))}>
            退出登录
          </button>
        ) : null}
        {canEdit ? (
          <>
            <button type="button" className="mcp-link" onClick={editing ? () => setEditing(false) : startEdit}>
              {editing ? '收起' : '编辑'}
            </button>
            <button type="button" className={`mcp-link is-danger${confirming ? ' is-armed' : ''}`} onClick={askDelete}>
              {confirming ? '再点一次删除' : '删除'}
            </button>
            <button
              type="button"
              className={`toggle${server.enabled ? ' is-on' : ''}`}
              role="switch"
              aria-checked={server.enabled}
              aria-label={`${server.enabled ? '关闭' : '打开'} ${server.name}`}
              onClick={() => void onChange(() => setMcpEnabled(server.name, !server.enabled))}
            >
              <i />
            </button>
          </>
        ) : null}
      </div>

      {editing ? (
        <div className="mcp-edit">
          <textarea
            className="settings-textarea mcp-json"
            rows={Math.min(16, Math.max(6, text.split('\n').length + 1))}
            value={text}
            spellCheck={false}
            aria-label={`${server.name} 的配置`}
            onChange={(event) => setText(event.target.value)}
          />
          <div className="mcp-edit-actions">
            <button type="button" className="settings-button" onClick={() => void saveEdit()}>
              保存
            </button>
            <button type="button" className="settings-button is-quiet" onClick={() => setEditing(false)}>
              取消
            </button>
            <span className="mcp-foot-note">本地服务写 command / args / env，远程服务写 url / headers / oauth；exposure 可选 direct、deferred、hidden。</span>
          </div>
        </div>
      ) : null}
    </li>
  );
}

// ---- 添加 ----

type AddProps = {
  existing: string[];
  onDone(): void;
  onChange(request: () => Promise<McpListView>, recheck?: boolean): Promise<boolean>;
  onNotice(text: string): void;
};

function AddServer({ existing, onDone, onChange, onNotice }: AddProps) {
  const [mode, setMode] = useState<'quick' | 'json'>('quick');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [target, setTarget] = useState('');
  const [json, setJson] = useState('');
  const [busy, setBusy] = useState(false);

  function changeTarget(value: string) {
    setTarget(value);
    // 名字没自己动过就跟着地址猜一个。
    if (!nameTouched) setName(suggestServerName(value));
  }

  async function submitQuick() {
    const trimmed = name.trim();
    if (!SERVER_NAME.test(trimmed)) {
      onNotice('名称只能用字母、数字、下划线和连字符，且不能以 - 开头');
      return;
    }
    if (!target.trim()) {
      onNotice('填一个网址（远程服务）或命令（本地服务）');
      return;
    }
    if (existing.includes(trimmed) && !window.confirm(`已经有一个叫「${trimmed}」的服务，要替换它吗？`)) return;
    setBusy(true);
    const ok = await onChange(() => addMcpServer(trimmed, target.trim()));
    setBusy(false);
    if (ok) onDone();
  }

  async function submitJson() {
    if (!json.trim()) {
      onNotice('先粘贴配置');
      return;
    }
    setBusy(true);
    onNotice('');
    try {
      const { result, view } = await importMcp(json);
      const parts = [
        result.added.length ? `新增 ${result.added.join('、')}` : '',
        result.replaced.length ? `替换 ${result.replaced.join('、')}` : '',
        ...result.skipped.map((item) => `跳过 ${item.name}：${item.reason}`),
      ].filter(Boolean);
      // 先换上新列表；有跳过的把原因留给用户看，全部成功就收起来。
      await onChange(() => Promise.resolve(view));
      if (result.skipped.length > 0) onNotice(parts.join('；'));
      else onDone();
    } catch (caught) {
      onNotice(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mcp-add">
      {mode === 'quick' ? (
        <>
          <div className="mcp-add-grid">
            <label>
              <span>网址或命令</span>
              <input
                className="settings-input"
                value={target}
                placeholder="https://mcp.sentry.dev/mcp  或  npx -y @modelcontextprotocol/server-filesystem ."
                spellCheck={false}
                autoFocus
                onChange={(event) => changeTarget(event.target.value)}
              />
            </label>
            <label>
              <span>名称</span>
              <input
                className="settings-input"
                value={name}
                placeholder="sentry"
                spellCheck={false}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameTouched(true);
                }}
              />
            </label>
          </div>
          <div className="mcp-edit-actions">
            <button type="button" className="settings-button" disabled={busy} onClick={() => void submitQuick()}>
              添加
            </button>
            <button type="button" className="settings-button is-quiet" onClick={onDone}>
              取消
            </button>
            <button type="button" className="mcp-link" onClick={() => setMode('json')}>
              粘贴 JSON 配置
            </button>
          </div>
          <p className="mcp-foot-note">远程服务添加后如果显示「需要登录」，点「登录」在浏览器里授权。带 token 或环境变量的服务用「粘贴 JSON 配置」。</p>
        </>
      ) : (
        <>
          <textarea
            className="settings-textarea mcp-json"
            rows={9}
            value={json}
            spellCheck={false}
            placeholder={IMPORT_PLACEHOLDER}
            aria-label="粘贴 MCP 配置"
            autoFocus
            onChange={(event) => setJson(event.target.value)}
          />
          <div className="mcp-edit-actions">
            <button type="button" className="settings-button" disabled={busy} onClick={() => void submitJson()}>
              导入
            </button>
            <button type="button" className="settings-button is-quiet" onClick={onDone}>
              取消
            </button>
            <button type="button" className="mcp-link" onClick={() => setMode('quick')}>
              改用网址或命令
            </button>
          </div>
          <p className="mcp-foot-note">可以直接贴 Claude Desktop、Cursor 里的 mcpServers。同名的服务会被替换，有问题的条目会跳过并说明原因。</p>
        </>
      )}
    </div>
  );
}
