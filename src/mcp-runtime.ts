// 把 mcp.json 里启用的服务接进一问：返回要加的 pi 扩展和要放进工具白名单的名字。
// 没有启用的服务时返回 undefined，调用方什么都不加，system prompt 和工具声明跟没有这个功能时逐字节一致（前缀缓存不受影响）。
import { createMcpExtension, createToolSearchExtension, type ExtensionFactory, type McpServerConfig } from '@earendil-works/pi-coding-agent';
import { loadMcpConfig, MCP_TOOL_PREFIX } from './mcp-config.ts';

export type McpRuntime = {
  /** 加进 resourceLoader 的扩展：MCP 本身，有按需加载的服务时再加 tool_search。 */
  extensionFactories: ExtensionFactory[];
  /**
   * 追加到 `tools` 白名单的项。白名单里没有 `mcp__` 开头的项时，pi 不会把 direct 的 MCP 工具声明给模型，
   * 所以 `mcp__*` 必须在。
   */
  toolPatterns: string[];
  /** 启用的服务名。 */
  servers: string[];
  /** 启用的服务里有 chrome-devtools 那套：系统提示词要加一条「别点开新窗口的入口」的规则。 */
  chromeDevtools: boolean;
  /** mcp.json 里读不了的条目，原因已经是中文。 */
  errors: string[];
};

/**
 * 像 chrome-devtools 的服务：名字里带 chrome-devtools / chrome_devtools，或者命令指向 chrome-devtools-mcp。
 * 按名字和命令行认，不写死服务名——用户可能叫它 chrome-devtools-local、chrome-devtools-fat 或别的。
 */
export function isChromeDevtoolsServer(name: string, config: McpServerConfig): boolean {
  const target = 'command' in config ? `${config.command} ${(config.args ?? []).join(' ')}` : config.url;
  return /chrome[-_ ]?devtools/i.test(`${name} ${target}`);
}

/**
 * hostEnv 是 Host 的环境变量，scrubbed 是去掉密钥以后的样子（agent.ts 的 scrubEnv）：
 * 差出来的那些变量名，在每个本地服务的 env 里置空，免得第三方进程读到网关 key。
 */
export function createMcpRuntime(agentDir: string, hostEnv: NodeJS.ProcessEnv, scrubbed: NodeJS.ProcessEnv): McpRuntime | undefined {
  const blankEnv = Object.keys(hostEnv).filter((name) => !(name in scrubbed));
  const loaded = loadMcpConfig(agentDir, { blankEnv });
  // 关掉的、全部隐藏的服务不连：连了也没有工具可用，还白占启动时间。
  const active = loaded.servers.filter((entry) => entry.config.enabled !== false && !isFullyHidden(entry.config));
  if (active.length === 0) {
    for (const error of loaded.errors) console.warn(`[mcp] ${error}`);
    return undefined;
  }
  const usesToolSearch = active.some(
    (entry) => entry.config.exposure === 'deferred' || Object.values(entry.config.toolExposure ?? {}).includes('deferred'),
  );
  const config = { ...loaded, servers: active };
  return {
    extensionFactories: [createMcpExtension({ loadConfig: () => config }), ...(usesToolSearch ? [createToolSearchExtension()] : [])],
    toolPatterns: [`${MCP_TOOL_PREFIX}*`, ...(usesToolSearch ? ['tool_search'] : [])],
    servers: active.map((entry) => entry.name),
    chromeDevtools: active.some((entry) => isChromeDevtoolsServer(entry.name, entry.config)),
    errors: loaded.errors,
  };
}

function isFullyHidden(config: { exposure?: string; toolExposure?: Record<string, string> }): boolean {
  if (config.exposure !== 'hidden') return false;
  // 整体隐藏但有几个工具单独放出来的，仍然要连。
  return !Object.values(config.toolExposure ?? {}).some((exposure) => exposure !== 'hidden');
}
