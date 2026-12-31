import type {
  AppearancePrefs,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRuleView,
  BrowserNav,
  CommanderAgentId,
  CommanderModelOptions,
  CommanderTaskView,
  ContextPartKey,
  ContextSourceView,
  DesktopBridge,
  HostEvent,
  ImageAttachment,
  McpImportResult,
  McpListView,
  McpLoginView,
  ModelCatalogView,
  ScopeContextView,
  SessionSearchHit,
  SessionView,
  SidebarGroupBy,
  SkillView,
  TimelineItem,
  WorkspaceView,
} from '../../../src/desktop/protocol.ts';
import { cleanBrowserNav } from '../../../src/desktop/browser-nav.ts';
import { DEFAULT_APPEARANCE } from './appearance.ts';
import { followRunEvents, RunHttpError, type RunEventMeta, type RunFollow } from './run-events.ts';

declare global {
  interface Window {
    xiaoheiDesktop?: DesktopBridge;
  }
}

export async function getMeta(): Promise<{
  name: string;
  modelId: string;
  /** 网关地址和 API key 都有了。 */
  configured: boolean;
  /** Host 这份代码构建（dev 下是源码修改）的时刻，用来判断跑的是不是最新构建。 */
  builtAt: string;
  /** Host 进程启动的时刻，用来判断改完代码后有没有真的重启。 */
  startedAt: string;
  /** 主目录：预览仓库外的文件时路径里写成 ~。 */
  home: string;
}> {
  return request('/api/meta');
}

/** 各模型来源 /v1/models 现拉的列表，用 Agent Host 当前生效的地址和 key。 */
export async function listModelCatalog(): Promise<ModelCatalogView> {
  return request('/api/models');
}

export async function listWorkspaces(): Promise<WorkspaceView[]> {
  return (await request<{ workspaces: WorkspaceView[] }>('/api/workspaces')).workspaces;
}

export async function bindWorkspace(path: string): Promise<WorkspaceView> {
  return (await request<{ workspace: WorkspaceView }>('/api/workspaces', {
    method: 'POST',
    body: JSON.stringify({ path }),
  })).workspace;
}

export async function pickWorkspace(): Promise<string | null> {
  if (window.xiaoheiDesktop) return window.xiaoheiDesktop.pickWorkspace();
  return window.prompt('输入项目目录的绝对路径')?.trim() || null;
}

/** 重新打开收起来的浏览器卡片：让主进程把页面加载回来。 */
export async function loadBrowser(sessionId: string, url: string): Promise<void> {
  await window.xiaoheiDesktop?.loadBrowser(sessionId, url);
}

/** 右侧栏要的分支、变更、skill 和工具。workspaceId 为 null 是自由对话；sessionId 用来取这个会话模型的窗口。 */
export async function loadScopeContext(
  workspaceId: string | null,
  sessionId?: string | null,
): Promise<ScopeContextView> {
  const params = new URLSearchParams();
  if (workspaceId) params.set('workspaceId', workspaceId);
  if (sessionId) params.set('sessionId', sessionId);
  const query = params.toString();
  return request(`/api/context${query ? `?${query}` : ''}`);
}

/** 右侧栏一个分项的原文：「上下文详情」点开时来取。 */
export async function loadContextSource(sessionId: string, part: ContextPartKey): Promise<ContextSourceView> {
  const params = new URLSearchParams({ sessionId, part });
  return request(`/api/context/source?${params.toString()}`);
}

/** 输入框 skill 菜单的候选：这个空间里 `/名字` 能调用的 skill。workspaceId 为 null 是自由对话。 */
export async function listSkills(workspaceId: string | null): Promise<SkillView[]> {
  const query = workspaceId ? `?${new URLSearchParams({ workspaceId })}` : '';
  return (await request<{ skills: SkillView[] }>(`/api/skills${query}`)).skills;
}

/** 在访达里显示仓库目录。浏览器预览里没有这个能力，调用方据此不显示按钮。 */
export async function revealInFinder(dir: string): Promise<void> {
  if (!window.xiaoheiDesktop) throw new Error('只有在桌面客户端里能打开访达');
  await window.xiaoheiDesktop.revealInFinder(dir);
}

export async function listSessions(workspaceId?: string | null): Promise<SessionView[]> {
  const query = workspaceId === undefined
    ? ''
    : `?${workspaceId ? new URLSearchParams({ workspaceId }) : new URLSearchParams({ scope: 'general' })}`;
  return (await request<{ sessions: SessionView[] }>(`/api/sessions${query}`)).sessions;
}

/** 侧栏搜索：在会话的提问记录里找。标题匹配由列表在本地做，这里只补提问命中的会话。 */
export async function searchSessionQuestions(query: string): Promise<SessionSearchHit[]> {
  return (await request<{ matches: SessionSearchHit[] }>(`/api/session-search?${new URLSearchParams({ q: query })}`)).matches;
}

export async function createSession(workspaceId: string | null, model?: string): Promise<SessionView> {
  return (await request<{ session: SessionView }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify(model ? { workspaceId, model } : { workspaceId }),
  })).session;
}

/**
 * 指挥官草稿发出第一条消息时建一个指挥官会话（带队伍和派单模型）。
 * 之后和普通会话一样走发送、运行、自动起名的流程。
 */
export async function createCommanderSession(
  squad: readonly string[],
  model?: string,
  models?: Partial<Record<CommanderAgentId, string>>,
): Promise<SessionView> {
  const dispatchModels = models && Object.keys(models).length > 0 ? { commanderModels: { ...models } } : {};
  return (await request<{ session: SessionView }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ commander: true, commanderSquad: [...squad], ...dispatchModels, ...(model ? { model } : {}) }),
  })).session;
}

/** 改一个指挥官会话的队伍（只影响之后新派的单）；不动 updatedAt。 */
export async function updateCommanderSquad(sessionId: string, squad: readonly string[]): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ commanderSquad: [...squad] }),
  })).session;
}

/** 改一个指挥官会话的派单模型（只影响之后新派的单）；空对象就是全走默认 auto。 */
export async function updateCommanderModels(
  sessionId: string,
  models: Partial<Record<CommanderAgentId, string>>,
): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ commanderModels: { ...models } }),
  })).session;
}

/** 派单时三类角色各自可选的模型（codex 读本机目录，Host 端带缓存）。 */
export async function fetchCommanderModels(): Promise<CommanderModelOptions> {
  return (await request<{ models: CommanderModelOptions }>('/api/commander/models')).models;
}

/** 改这个会话用的模型；只影响它自己，下次提问生效。 */
export async function setSessionModel(sessionId: string, model: string): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ model }),
  })).session;
}

/**
 * 从一条提问分叉：Host 把这条之前的历史复制成新会话。
 * side 为 before 时止于这条之前（用来「重新问一遍」），after 时含这条并往后对齐到这一轮结束。
 */
export async function forkSession(
  sessionId: string,
  entryId: string,
  side: 'before' | 'after' = 'after',
): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
    method: 'POST',
    body: JSON.stringify({ entryId, side }),
  })).session;
}

export async function renameSession(sessionId: string, title: string): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  })).session;
}

/** 归档会话：从侧栏默认列表里收起来，对话和用量计数都不动。传 false 恢复。 */
export async function archiveSession(sessionId: string, archived: boolean): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived }),
  })).session;
}

/** 置顶会话：排在最上面的「置顶」区，不归属任何仓库。传 false 取消置顶。 */
export async function pinSession(sessionId: string, pinned: boolean): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ pinned }),
  })).session;
}

/** 点了中断提示上的「忽略」：只清掉「上次任务被中断」的提示，不跑新的一轮；下次打开应用不再出现。 */
export async function clearSessionInterrupted(sessionId: string): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ interrupted: false }),
  })).session;
}

/** 点开会话了，清掉「做完没看」的标识；下次打开应用不再提示这个会话。 */
export async function clearSessionFinished(sessionId: string): Promise<SessionView> {
  return (await request<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ finished: false }),
  })).session;
}

/** 侧栏要记住的：折起来的分组和分组方式。存在 Host 的数据目录里（桌面端每次启动端口不同，localStorage 留不住）。 */
export async function getSidebarPrefs(): Promise<{ collapsedGroups: string[]; groupBy: SidebarGroupBy }> {
  const { prefs } = await request<{ prefs: { collapsedGroups: string[]; sidebarGroupBy?: SidebarGroupBy } }>('/api/prefs');
  // 没升级的 Host 不带这个字段，按仓库分组。
  return { collapsedGroups: prefs.collapsedGroups, groupBy: prefs.sidebarGroupBy ?? 'workspace' };
}

export async function saveCollapsedGroups(collapsedGroups: string[]): Promise<void> {
  await request('/api/prefs', { method: 'PUT', body: JSON.stringify({ collapsedGroups }) });
}

export async function saveSidebarGroupBy(sidebarGroupBy: SidebarGroupBy): Promise<void> {
  await request('/api/prefs', { method: 'PUT', body: JSON.stringify({ sidebarGroupBy }) });
}

/** 侧边栏是展开还是收起：用户点按钮或快捷键切换后记住；没升级的 Host 不带这个字段，按展开。 */
export async function getSidebarOpen(): Promise<boolean> {
  const { prefs } = await request<{ prefs: { sidebarOpen?: boolean } }>('/api/prefs');
  return prefs.sidebarOpen ?? true;
}

export async function saveSidebarOpen(sidebarOpen: boolean): Promise<void> {
  await request('/api/prefs', { method: 'PUT', body: JSON.stringify({ sidebarOpen }) });
}

export async function getApprovalMode(): Promise<ApprovalMode> {
  return (await request<{ prefs: { approvalMode: ApprovalMode } }>('/api/prefs')).prefs.approvalMode;
}

/** 返回 Host 实际生效的模式。 */
export async function saveApprovalMode(approvalMode: ApprovalMode): Promise<ApprovalMode> {
  const result = await request<{ prefs: { approvalMode: ApprovalMode } }>('/api/prefs', {
    method: 'PUT',
    body: JSON.stringify({ approvalMode }),
  });
  return result.prefs.approvalMode;
}

/** 外观设置：外观模式、字体、代码配色、预览页的两个显示方式。Host 还没升级（没有这些字段）时用默认值。 */
export async function getAppearance(): Promise<AppearancePrefs> {
  const { prefs } = await request<{ prefs: Partial<AppearancePrefs> }>('/api/prefs');
  return {
    theme: prefs.theme ?? DEFAULT_APPEARANCE.theme,
    darkStyle: prefs.darkStyle ?? DEFAULT_APPEARANCE.darkStyle,
    typography: prefs.typography ?? DEFAULT_APPEARANCE.typography,
    codeTheme: prefs.codeTheme ?? DEFAULT_APPEARANCE.codeTheme,
    diffLayout: prefs.diffLayout ?? DEFAULT_APPEARANCE.diffLayout,
    changesView: prefs.changesView ?? DEFAULT_APPEARANCE.changesView,
    browserZoom: prefs.browserZoom ?? DEFAULT_APPEARANCE.browserZoom,
    browserPageZoom: prefs.browserPageZoom ?? DEFAULT_APPEARANCE.browserPageZoom,
  };
}

/** 只存给出的字段。Host 会校验，不合规的值按默认存。 */
export async function saveAppearance(patch: Partial<AppearancePrefs>): Promise<void> {
  await request('/api/prefs', { method: 'PUT', body: JSON.stringify(patch) });
}

/** 「浏览器」页新标签页的导航：快捷入口和最近打开的网站。Host 还没升级（没有这个字段）时是空的。 */
export async function getBrowserNav(): Promise<BrowserNav> {
  const { prefs } = await request<{ prefs: { browserNav?: unknown } }>('/api/prefs');
  return cleanBrowserNav(prefs.browserNav);
}

/** 整块存下导航数据；Host 会再清洗一遍。 */
export async function saveBrowserNav(browserNav: BrowserNav): Promise<void> {
  await request('/api/prefs', { method: 'PUT', body: JSON.stringify({ browserNav }) });
}

/** 输入框上一次选的模型，新对话从它开始。没选过、或 Host 还没升级（没有这个字段）时是空字符串。 */
export async function getLastModel(): Promise<string> {
  return (await request<{ prefs: { lastModel?: string } }>('/api/prefs')).prefs.lastModel ?? '';
}

export async function saveLastModel(lastModel: string): Promise<void> {
  await request('/api/prefs', { method: 'PUT', body: JSON.stringify({ lastModel }) });
}

export async function deleteSession(sessionId: string): Promise<void> {
  await request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

/** 把一个 worktree 任务的改动合回 base 分支；有冲突时任务上标冲突并列出冲突文件。 */
export async function mergeCommanderTask(taskId: string): Promise<CommanderTaskView> {
  return (
    await request<{ task: CommanderTaskView }>(`/api/commander/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: 'POST',
    })
  ).task;
}

/** 停止一个指挥官任务：小黑任务中止这一轮运行，外部 CLI 杀进程。 */
export async function stopCommanderTask(taskId: string): Promise<CommanderTaskView> {
  return (
    await request<{ task: CommanderTaskView }>(`/api/commander/tasks/${encodeURIComponent(taskId)}/stop`, {
      method: 'POST',
    })
  ).task;
}

/** 回答指挥官任务里的确认卡片（小黑任务）：转发给这一轮运行。 */
export async function answerCommanderApproval(
  taskId: string,
  approvalId: string,
  decision: ApprovalDecision,
  rule?: string,
): Promise<CommanderTaskView> {
  return (
    await request<{ task: CommanderTaskView }>(
      `/api/commander/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(approvalId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, ...(rule ? { rule } : {}) }),
      },
    )
  ).task;
}

export type LoadedTimeline = {
  items: TimelineItem[];
  /** 载入时会话的 updatedAt：界面拿它判断切回缓存着的时间线时，会话在别处有没有更新过。 */
  updatedAt?: string;
};

/** 读整段对话。图片只要引用，内容走 /api/sessions/:id/images 单独取，不把 base64 塞进时间线 JSON。 */
export async function loadTimeline(sessionId: string): Promise<LoadedTimeline> {
  const body = await request<{ items: TimelineItem[]; updatedAt?: string }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages?images=ref`,
  );
  return { items: body.items, ...(body.updatedAt ? { updatedAt: body.updatedAt } : {}) };
}

export async function streamChat(
  sessionId: string,
  message: string,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
  signal?: AbortSignal,
  images?: ImageAttachment[],
): Promise<RunFollow> {
  return streamRun(sessionId, images && images.length > 0 ? { message, images } : { message }, onEvent, signal);
}

/** 右栏「压缩」：不提问，只把之前的对话整理成摘要。事件和提问一样，也能用 run 的 id 停掉。 */
export async function streamCompact(
  sessionId: string,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
): Promise<RunFollow> {
  return streamRun(sessionId, { compact: true }, onEvent);
}

/**
 * 接管 Host 上已经在跑的任务（刷新页面、重开窗口之后）：从头补发这一轮的事件，再跟到结束。
 * 补发的积压带 backlog 标记。任务已经结束、日志也过期了，返回 lost。
 */
export async function attachRun(
  runId: string,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
  signal?: AbortSignal,
): Promise<RunFollow> {
  try {
    return await followRunEvents(() => openRunEvents(runId, 0, signal), (id, after) => openRunEvents(id, after, signal), onEvent, {
      signal,
      quiet: true,
    });
  } catch (error) {
    if (error instanceof RunHttpError && error.status === 404) return 'lost';
    throw error;
  }
}

/**
 * 一问对应一条 POST 流，但运行不跟这条连接绑定：断了（锁屏、换网络、刷新）运行照跑，
 * followRunEvents 按序号从 /api/runs/:id/events 接回来，调用方感觉不到。
 */
async function streamRun(
  sessionId: string,
  body: Record<string, unknown>,
  onEvent: (event: HostEvent, meta: RunEventMeta) => void,
  signal?: AbortSignal,
): Promise<RunFollow> {
  return followRunEvents(
    () =>
      openStream(`/api/sessions/${encodeURIComponent(sessionId)}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }),
    (runId, after) => openRunEvents(runId, after, signal),
    onEvent,
    { signal },
  );
}

function openRunEvents(runId: string, after: number, signal?: AbortSignal): Promise<Response> {
  return openStream(`/api/runs/${encodeURIComponent(runId)}/events?after=${after}`, { signal });
}

async function openStream(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) throw new RunHttpError(response.status, await responseError(response));
  return response;
}

/** 这一轮跑完后后台整理的记忆。Host 整理完才回；没写东西时是 null。 */
export async function fetchRunMemory(runId: string): Promise<Extract<TimelineItem, { kind: 'memory' }> | null> {
  return (await request<{ memory: Extract<TimelineItem, { kind: 'memory' }> | null }>(
    `/api/runs/${encodeURIComponent(runId)}/memory`,
  )).memory;
}

export async function undoMemory(sessionId: string, memoryId: string): Promise<void> {
  await request(`/api/sessions/${encodeURIComponent(sessionId)}/memory/${encodeURIComponent(memoryId)}/undo`, { method: 'POST' });
}

export async function cancelRun(runId: string): Promise<void> {
  await request(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
}

/**
 * 运行中补充一句（可以带图）：小黑在当前这步工具跑完后看到。
 * 返回 ended 表示这一轮已经收尾，没插进去，调用方改成排队。
 */
export async function steerRun(runId: string, message: string, images?: ImageAttachment[]): Promise<'sent' | 'ended'> {
  const result = await request<{ status?: string }>(`/api/runs/${encodeURIComponent(runId)}/steer`, {
    method: 'POST',
    body: JSON.stringify(images && images.length > 0 ? { message, images } : { message }),
  });
  return result.status === 'ended' ? 'ended' : 'sent';
}

/** decision 是 allow-always 时要带上 rule：服务端先把它存进白名单再放行，规则不合格会报错，这条确认仍然挂着。 */
export async function answerApproval(runId: string, approvalId: string, decision: ApprovalDecision, rule?: string): Promise<void> {
  await request(`/api/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    body: JSON.stringify(rule === undefined ? { decision } : { decision, rule }),
  });
}

/** 设置页的「命令白名单」。 */
export async function getApprovalRules(): Promise<ApprovalRuleView[]> {
  return (await request<{ rules: ApprovalRuleView[] }>('/api/approval-rules')).rules;
}

/** 删一条，返回剩下的。 */
export async function removeApprovalRule(id: string): Promise<ApprovalRuleView[]> {
  return (await request<{ rules: ApprovalRuleView[] }>(`/api/approval-rules/${encodeURIComponent(id)}`, { method: 'DELETE' })).rules;
}

async function request<T = unknown>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
  if (!response.ok) throw new Error(await responseError(response));
  return response.json() as Promise<T>;
}

async function responseError(response: Response): Promise<string> {
  try {
    const value = (await response.json()) as { error?: unknown };
    if (typeof value.error === 'string') return value.error;
  } catch {
    // 非 JSON 错误继续使用状态文本。
  }
  return response.statusText || `请求失败（${response.status}）`;
}

// ---- MCP 服务（设置页） ----

const mcpServerUrl = (name: string, action = '') => `/api/mcp/servers/${encodeURIComponent(name)}${action}`;

/** 配置和已知的状态，不连服务，立刻返回。 */
export async function getMcp(): Promise<McpListView> {
  return request('/api/mcp');
}

/** 真连一遍所有启用的服务，慢（几秒到几十秒）。 */
export async function checkMcp(): Promise<McpListView> {
  return request('/api/mcp/check', { method: 'POST', body: '{}' });
}

/** 新增或整条替换一个服务；配置不合法时抛出能直接给用户看的原因。 */
export async function saveMcpServer(name: string, config: unknown): Promise<McpListView> {
  return request(mcpServerUrl(name), { method: 'PUT', body: JSON.stringify({ config }) });
}

/** 快速添加：target 是网址（远程服务）或命令行（本地服务），Host 拆成配置。 */
export async function addMcpServer(name: string, target: string): Promise<McpListView> {
  return request(mcpServerUrl(name), { method: 'PUT', body: JSON.stringify({ target }) });
}

export async function setMcpEnabled(name: string, enabled: boolean): Promise<McpListView> {
  return request(mcpServerUrl(name), { method: 'PATCH', body: JSON.stringify({ enabled }) });
}

export async function removeMcpServer(name: string): Promise<McpListView> {
  return request(mcpServerUrl(name), { method: 'DELETE' });
}

export async function importMcp(text: string): Promise<{ result: McpImportResult; view: McpListView }> {
  return request('/api/mcp/import', { method: 'POST', body: JSON.stringify({ text }) });
}

/** 开始 OAuth 登录：Host 让 pi 在系统浏览器里打开授权页，返回时已经有授权网址（或已经登录过 / 失败了）。 */
export async function startMcpLogin(name: string): Promise<McpLoginView> {
  return (await request<{ login: McpLoginView }>(mcpServerUrl(name, '/login'), { method: 'POST', body: '{}' })).login;
}

export async function getMcpLogin(name: string): Promise<McpLoginView> {
  return (await request<{ login: McpLoginView }>(mcpServerUrl(name, '/login'))).login;
}

export async function cancelMcpLogin(name: string): Promise<void> {
  await request(mcpServerUrl(name, '/login'), { method: 'DELETE' });
}

export async function logoutMcp(name: string): Promise<McpListView> {
  return request(mcpServerUrl(name, '/logout'), { method: 'POST', body: '{}' });
}
