// MCP 服务的配置：<数据目录>/pi-agent/mcp.json，pi 原生格式（和 Claude Desktop、Cursor 的 mcpServers 一样）。
// 这里负责读写和校验；真正连服务、转工具的是 pi 的 MCP 扩展（mcp-runtime.ts 把它接进每一问）。
// 小黑只开放三种暴露方式：direct（工具直接给模型）、deferred（模型用 tool_search 按需加载）、hidden（不可用）。
// pi 默认的 codemode 要另装扩展、让模型写脚本调工具，便宜模型写不稳，所以不提供；手写了 codemode 的当 direct 处理。
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { LoadedMcpConfig, McpExposure, McpServerConfig, McpServerEntry } from '@earendil-works/pi-coding-agent';
import { SERVER_NAME } from './mcp-names.ts';

export { SERVER_NAME };

export const MCP_FILE = 'mcp.json';

/** 小黑提供的暴露方式。 */
export const EXPOSURES = ['direct', 'deferred', 'hidden'] as const satisfies readonly McpExposure[];
export type McpExposureChoice = (typeof EXPOSURES)[number];
export const DEFAULT_EXPOSURE: McpExposureChoice = 'direct';

export function mcpFilePath(agentDir: string): string {
  return path.join(agentDir, MCP_FILE);
}

export type RawMcpFile = {
  /** 文件里的 mcpServers，原样保留，没碰过的条目不会被改写。 */
  servers: Record<string, unknown>;
  /** mcpServers 以外的顶层字段（比如 autoEnableCodemode），写回时原样带上。 */
  rest: Record<string, unknown>;
};

/** 文件不存在算空。内容不是合法 JSON 时抛错：宁可让用户手改，也不覆盖他写的东西。 */
export function parseMcpFile(text: string | undefined): RawMcpFile {
  if (text === undefined || !text.trim()) return { servers: {}, rest: {} };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${MCP_FILE} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(value)) throw new Error(`${MCP_FILE} 的内容必须是一个 JSON 对象`);
  const { mcpServers, ...rest } = value;
  if (mcpServers !== undefined && !isRecord(mcpServers)) throw new Error(`${MCP_FILE} 里的 mcpServers 必须是对象`);
  return { servers: mcpServers ?? {}, rest };
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// ---- 校验 ----

export type NormalizedServer = { ok: true; config: McpServerConfig } | { ok: false; error: string };

/**
 * 校验一条服务配置并补默认值（exposure 缺省是 direct；codemode 当 direct）。
 * 只查会让服务根本起不来的错误；oauth、auth 这类细节字段原样交给 pi 去认。
 */
export function normalizeServer(name: string, raw: unknown): NormalizedServer {
  if (!SERVER_NAME.test(name)) return { ok: false, error: `名称「${name}」不合法：只能用字母、数字、下划线和连字符，且不能以 - 开头` };
  if (!isRecord(raw)) return { ok: false, error: '配置必须是 JSON 对象' };
  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasCommand === hasUrl) return { ok: false, error: '要写 command（本地命令）或 url（远程网址）其中一个' };

  const type = raw.type;
  if (type !== undefined) {
    if (type === 'sse') return { ok: false, error: '不支持 SSE；服务通常在 /mcp 提供 streamable HTTP，试试把网址换成那个' };
    if (!['stdio', 'http', 'streamable-http'].includes(String(type))) return { ok: false, error: 'type 只能是 stdio、http 或 streamable-http' };
    if (hasCommand && type !== 'stdio') return { ok: false, error: 'command 对应的 type 只能是 stdio' };
    if (hasUrl && type === 'stdio') return { ok: false, error: 'url 对应的 type 只能是 http 或 streamable-http' };
  }

  if (hasCommand) {
    if (typeof raw.command !== 'string' || !raw.command.trim()) return { ok: false, error: 'command 必须是一个可执行文件，参数写在 args 里' };
    if (raw.args !== undefined && !isStringArray(raw.args)) return { ok: false, error: 'args 必须是字符串数组' };
    if (raw.env !== undefined && !isStringRecord(raw.env)) return { ok: false, error: 'env 必须是 名称到字符串 的对象' };
    if (raw.cwd !== undefined && typeof raw.cwd !== 'string') return { ok: false, error: 'cwd 必须是字符串' };
  } else {
    if (typeof raw.url !== 'string' || !isHttpUrl(raw.url)) return { ok: false, error: 'url 必须是 http:// 或 https:// 开头的网址' };
    if (raw.headers !== undefined && !isStringRecord(raw.headers)) return { ok: false, error: 'headers 必须是 名称到字符串 的对象' };
    if (raw.oauth !== undefined && !isRecord(raw.oauth)) return { ok: false, error: 'oauth 必须是对象' };
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return { ok: false, error: 'enabled 必须是 true 或 false' };
  if (raw.description !== undefined && typeof raw.description !== 'string') return { ok: false, error: 'description 必须是字符串' };
  if (raw.timeout !== undefined && !(typeof raw.timeout === 'number' && raw.timeout > 0)) return { ok: false, error: 'timeout 必须是大于 0 的秒数' };
  if (raw.toolExposure !== undefined) {
    if (!isRecord(raw.toolExposure)) return { ok: false, error: 'toolExposure 必须是对象' };
    for (const value of Object.values(raw.toolExposure)) {
      if (exposureOf(value) === undefined) return { ok: false, error: 'toolExposure 的值只能是 direct、deferred 或 hidden' };
    }
  }

  const exposure = raw.exposure === undefined ? DEFAULT_EXPOSURE : exposureOf(raw.exposure);
  if (exposure === undefined) return { ok: false, error: 'exposure 只能是 direct、deferred 或 hidden' };

  const config: Record<string, unknown> = { ...raw, exposure };
  if (isRecord(raw.toolExposure)) {
    config.toolExposure = Object.fromEntries(Object.entries(raw.toolExposure).map(([tool, value]) => [tool, exposureOf(value)]));
  }
  return { ok: true, config: config as unknown as McpServerConfig };
}

/** codemode（含别名）当 direct：小黑不装 codemode，留着它这些工具就调不到。 */
function exposureOf(value: unknown): McpExposureChoice | undefined {
  if (value === 'codemode' || value === 'codemode-deferred') return 'direct';
  return value === 'direct' || value === 'deferred' || value === 'hidden' ? value : undefined;
}

// ---- 给每一问用的 ----

export type LoadOptions = {
  /**
   * Host 环境里不该让 MCP 子进程看到的变量名（API key 之类）。
   * pi 起 stdio 服务时用 `{ ...process.env, ...config.env }`，所以在每个本地服务的 env 里把它们置空。
   */
  blankEnv?: readonly string[];
};

/** 读 mcp.json，转成 pi 的 MCP 扩展要的结构。出错的条目跳过并记进 errors，不影响别的服务。 */
export function loadMcpConfig(agentDir: string, options: LoadOptions = {}): LoadedMcpConfig {
  const source = mcpFilePath(agentDir);
  let file: RawMcpFile;
  try {
    file = parseMcpFile(readText(source));
  } catch (error) {
    return { servers: [], errors: [error instanceof Error ? error.message : String(error)], autoEnableCodemode: false };
  }
  const servers: McpServerEntry[] = [];
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const [name, raw] of Object.entries(file.servers)) {
    const result = normalizeServer(name, raw);
    if (!result.ok) {
      errors.push(`${name}：${result.error}`);
      continue;
    }
    // pi 把 - 和 _ 当成同一个名字（工具名里都是 _），两个只差这个的服务会撞。
    const key = name.replaceAll('-', '_');
    const other = seen.get(key);
    if (other) {
      errors.push(`${name}：和「${other}」只差 - 与 _，工具名会重复，改个名字`);
      continue;
    }
    seen.set(key, name);
    let config = result.config;
    if ('command' in config && options.blankEnv?.length) {
      const blank = Object.fromEntries(options.blankEnv.map((variable) => [variable, '']));
      // 用户自己在 env 里写的同名项优先：那是他明确给这个服务的。
      config = { ...config, env: { ...blank, ...config.env } } as McpServerConfig;
    }
    servers.push({ name, config, source, scope: 'global' });
  }
  return { servers, errors, autoEnableCodemode: false };
}

// ---- 给设置页用的 ----

export type McpServerSummary = {
  name: string;
  kind: 'stdio' | 'http';
  /** 本地服务显示命令行，远程服务显示网址。 */
  target: string;
  enabled: boolean;
  exposure: McpExposureChoice;
  description?: string;
  /** 写在 mcp.json 里的原样配置（不含补的默认值），编辑框用。 */
  raw: unknown;
  /** 配置有问题时的原因；有它就连不上。 */
  error?: string;
};

export async function listMcpServers(agentDir: string): Promise<{ servers: McpServerSummary[]; file: string; fileError?: string }> {
  const file = mcpFilePath(agentDir);
  let parsed: RawMcpFile;
  try {
    parsed = parseMcpFile(await readFile(file, 'utf8').catch(missingAsUndefined));
  } catch (error) {
    return { servers: [], file, fileError: error instanceof Error ? error.message : String(error) };
  }
  const servers = Object.entries(parsed.servers).map(([name, raw]): McpServerSummary => {
    const result = normalizeServer(name, raw);
    const record = isRecord(raw) ? raw : {};
    const kind = typeof record.url === 'string' ? 'http' : 'stdio';
    const target =
      kind === 'http'
        ? String(record.url)
        : [record.command, ...(Array.isArray(record.args) ? record.args : [])].filter((part) => typeof part === 'string').join(' ');
    return {
      name,
      kind,
      target,
      enabled: record.enabled !== false,
      exposure: result.ok ? ((result.config.exposure as McpExposureChoice | undefined) ?? DEFAULT_EXPOSURE) : DEFAULT_EXPOSURE,
      ...(typeof record.description === 'string' ? { description: record.description } : {}),
      raw,
      ...(result.ok ? {} : { error: result.error }),
    };
  });
  return { servers, file };
}

// ---- 写 ----

/** 写盘串行，连着改两次不会互相盖掉。 */
const writeChains = new Map<string, Promise<unknown>>();

/**
 * 读出 mcp.json，交给 change 改，再整体写回（先写临时文件再改名）。
 * 文件不是合法 JSON 时抛错、不动它。change 抛错也不写。
 */
export function updateMcpFile<T>(agentDir: string, change: (file: RawMcpFile) => T): Promise<T> {
  const file = mcpFilePath(agentDir);
  const run = (writeChains.get(file) ?? Promise.resolve()).then(async () => {
    const parsed = parseMcpFile(await readFile(file, 'utf8').catch(missingAsUndefined));
    const result = change(parsed);
    await mkdir(agentDir, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ ...parsed.rest, mcpServers: parsed.servers }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
    return result;
  });
  writeChains.set(
    file,
    run.catch(() => undefined),
  );
  return run;
}

/** 新增或整条替换。校验不过就抛错，文件不动。 */
export function saveMcpServer(agentDir: string, name: string, raw: unknown): Promise<void> {
  const checked = normalizeServer(name, raw);
  if (!checked.ok) return Promise.reject(new Error(checked.error));
  return updateMcpFile(agentDir, (file) => {
    file.servers[name] = raw;
  });
}

/** 只改 enabled 和 exposure，别的字段（env、headers、oauth……）原样留着。 */
export function patchMcpServer(agentDir: string, name: string, patch: { enabled?: boolean; exposure?: McpExposureChoice }): Promise<void> {
  return updateMcpFile(agentDir, (file) => {
    const current = file.servers[name];
    if (!isRecord(current)) throw new Error(`没有叫「${name}」的服务`);
    const next: Record<string, unknown> = { ...current };
    if (patch.enabled !== undefined) {
      if (patch.enabled) delete next.enabled;
      else next.enabled = false;
    }
    if (patch.exposure !== undefined) next.exposure = patch.exposure;
    file.servers[name] = next;
  });
}

export function removeMcpServer(agentDir: string, name: string): Promise<boolean> {
  return updateMcpFile(agentDir, (file) => {
    if (!(name in file.servers)) return false;
    delete file.servers[name];
    return true;
  });
}

export type ImportResult = { added: string[]; replaced: string[]; skipped: { name: string; reason: string }[] };

/**
 * 粘贴导入：认 `{ "mcpServers": { 名字: 配置 } }`，也认直接是 `{ 名字: 配置 }` 的写法。
 * 同名的整条替换；校验不过的跳过并说明原因，其余照存。
 */
export function importMcpServers(agentDir: string, text: string): Promise<ImportResult> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return Promise.reject(new Error(`粘贴的内容不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`));
  }
  const map = isRecord(value) && isRecord(value.mcpServers) ? value.mcpServers : value;
  if (!isRecord(map) || Object.keys(map).length === 0) {
    return Promise.reject(new Error('没找到服务。格式：{ "mcpServers": { "名字": { "url": "https://…" } } }'));
  }
  if ('command' in map || 'url' in map) {
    return Promise.reject(new Error('这是一条服务的配置，缺少名字。外面套一层：{ "名字": { … } }'));
  }
  return updateMcpFile(agentDir, (file) => {
    const result: ImportResult = { added: [], replaced: [], skipped: [] };
    for (const [name, raw] of Object.entries(map)) {
      const checked = normalizeServer(name, raw);
      if (!checked.ok) {
        result.skipped.push({ name, reason: checked.error });
        continue;
      }
      (name in file.servers ? result.replaced : result.added).push(name);
      file.servers[name] = raw;
    }
    return result;
  });
}

// ---- 命令行 ----

/**
 * 把「npx -y @modelcontextprotocol/server-filesystem ~/Code」拆成命令和参数。
 * 认单双引号，不做变量展开和转义，够用就行；这不是 shell 命令，pi 直接用 command + args 起进程。
 */
export function splitCommandLine(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let started = false;
  for (const char of line.trim()) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || current) parts.push(current);
      current = '';
      started = false;
    } else {
      current += char;
    }
  }
  if (started || current) parts.push(current);
  return parts;
}

/** 快速添加：输入网址就是远程服务，否则按命令行拆成本地服务。 */
export function quickServerConfig(target: string): Record<string, unknown> {
  const text = target.trim();
  if (/^https?:\/\//i.test(text)) return { url: text };
  const [command, ...args] = splitCommandLine(text);
  return args.length > 0 ? { command, args } : { command };
}

// ---- 工具名 ----

/** pi 给 MCP 工具起的名字前缀：`mcp__<服务>__<工具>`。 */
export const MCP_TOOL_PREFIX = 'mcp__';

/** `mcp__<服务>__<工具>` 里的服务名（pi 把 - 换成 _ 之后的样子）。不是 MCP 工具返回 undefined。 */
export function mcpServerOfTool(toolName: string): string | undefined {
  if (!toolName.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const rest = toolName.slice(MCP_TOOL_PREFIX.length);
  const end = rest.indexOf('__');
  return end > 0 ? rest.slice(0, end) : undefined;
}

/** 一批工具名里，每个 MCP 服务有几个工具。键是工具名里的服务名（- 已换成 _）。 */
export function countMcpTools(toolNames: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of toolNames) {
    const server = mcpServerOfTool(name);
    if (server) counts[server] = (counts[server] ?? 0) + 1;
  }
  return counts;
}

// ---- 小工具 ----

function missingAsUndefined(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
