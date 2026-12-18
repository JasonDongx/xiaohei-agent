// 工具调用的权限门：哪些直接放行、哪些要用户在界面上点头。
// 判定是纯函数（classifyToolCall），方便单测；createGuardExtension 把它接到 pi 的 tool_call 事件上。
// 这不是安全边界：bash 能做的事比任何规则都多。它的作用是让改动和外发都经过用户确认。
// 三档模式：manual 改文件和跑命令都问；auto 仓库里改文件不问，普通命令交给审查模型（command-review.ts）；
// full 只拦私钥、证书和 .git 里的文件，其它都不问，命令也不再走审查。
// 前两档的底线（敏感路径、高风险命令、仓库外写入、.git 里的文件）每次都问。
// 「敏感路径」两种松紧：前两档宁可多问，.env、凭证文件、~/.ssh、小黑的数据目录都算（sensitiveReason）；
// 全自动的误拦全落在用户身上，只算私钥和证书（keyFileReason），命令里认出的还要真有这个文件（见 GuardContext.fileExists）。
// 用户还可以把命令存成白名单规则（见「命令白名单」一节）：命中的命令不问也不审查，但底线照旧，规则放不过它们。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { MCP_TOOL_PREFIX, mcpServerOfTool } from './mcp-config.ts';

/** allow-always：允许这一次，并把请求里的 rule 存进白名单（存的事由 Host 做，这里当「允许」处理）。 */
export type ApprovalDecision = 'allow' | 'allow-session' | 'allow-always' | 'deny';

/** 确认模式。界面上的「手动 / 自动 / 全自动」。 */
export type ApprovalMode = 'manual' | 'auto' | 'full';

/** 一次需要用户确认的工具调用。grant 是「本会话不再询问」记住的键，没有时不提供这个选项。 */
export type ApprovalRequest = {
  toolCallId: string;
  toolName: string;
  title: string;
  detail: string;
  /** 额外提醒，比如递归删除、仓库外路径、可能含密钥。 */
  risk?: string;
  grant?: string;
  /** 「本会话不再询问」按钮上的说明。 */
  grantLabel?: string;
  /** 「以后都允许」预填的白名单规则（bash 才有）；没有它就不提供这个选项。写法见 commandRuleProblem。 */
  rule?: string;
};

export type Approver = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export type AskRequest = Omit<ApprovalRequest, 'toolCallId' | 'toolName'>;

export type Verdict =
  | { action: 'allow' }
  | { action: 'ask'; request: AskRequest }
  /** auto 模式下的普通命令：先给审查模型看；审查要问、出错或超时时，按 request 问用户。 */
  | { action: 'review'; command: string; request: AskRequest };

export type GuardContext = {
  /** 仓库根目录；自由对话为 null。 */
  cwd: string | null;
  home?: string;
  /** 不传按 manual。 */
  mode?: ApprovalMode;
  /** 这次调用的是 MCP 工具时：服务自报它是只读的（annotations.readOnlyHint）。 */
  mcpReadOnly?: boolean;
  /** 用户存的命令白名单。只对 bash 有用，而且只管没有底线风险的命令。 */
  rules?: readonly string[];
  /**
   * 自由对话的 scratch 目录（此时 cwd 就是它）。它放在小黑的数据目录里，按路径规则会被当成登录态目录，
   * 但这是模型自己的工作区：命令里的相对路径都落在这里，不豁免的话每条命令都会被误判。
   * 只豁免这个目录本身，数据目录里的其它东西照旧拦。
   */
  scratchDir?: string;
  /**
   * 全自动下，命令和 MCP 参数里认出的私钥、证书（*.key、*.pem 这类）要真有这个文件才算：这些路径是从文字里抠出来的，
   * 代码里的 event.key 也长得像文件名。不传用 existsSync。另外两档不看这个，照旧按名字拦。
   */
  fileExists?: (full: string) => boolean;
};

/** 一个路径碰到密钥时返回原因。口径按模式选，见文件头。 */
type PathCheck = (full: string) => string | undefined;

/** 浏览器不经确认就能打开的站点。 */
const BROWSER_HOSTS = new Set(['chat.deepseek.com']);

const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);

export function classifyToolCall(toolName: string, input: Record<string, unknown>, context: GuardContext): Verdict {
  const mode = context.mode ?? 'manual';
  const home = context.home ?? homedir();
  const scratch = context.scratchDir;
  const exists = context.fileExists ?? existsSync;
  const paths: PathCheck = mode === 'full' ? keyFileReason : (full) => sensitiveReason(full, home, scratch);
  // 命令和 MCP 参数里的路径是从文字里抠出来的，全自动下认出的私钥还要真有这个文件。
  const words: PathCheck =
    mode === 'full'
      ? (full) => {
          const reason = keyFileReason(full);
          return reason && exists(full) ? reason : undefined;
        }
      : paths;
  const { cwd } = context;
  if (READ_TOOLS.has(toolName)) return classifyRead(toolName, input, cwd, home, mode, paths);
  if (toolName === 'bash') return classifyBash(text(input.command), cwd, home, mode, scratch, words, context.rules ?? []);
  if (toolName === 'edit' || toolName === 'write') return classifyWrite(toolName, input, cwd, home, mode, paths);
  if (toolName === 'browser_open' || toolName === 'browser_navigate') return classifyBrowser(text(input.url), mode);
  const mcpServer = mcpServerOfTool(toolName);
  if (mcpServer) return classifyMcp(toolName, mcpServer, input, cwd, home, mode, context.mcpReadOnly === true, words);
  return { action: 'allow' };
}

/**
 * MCP 工具。参数里提到敏感路径的每次都问、不能记住（和命令一样，不看模式，也不看服务自报的只读）；
 * 其余：全自动放行；服务自报只读的放行；别的问，可以「本会话此服务不再询问」。
 * 自动模式也问，不走审查模型：它只看得懂命令。readOnlyHint 是服务自己说的，只拿来少弹窗，不当安全判断。
 */
function classifyMcp(
  toolName: string,
  server: string,
  input: Record<string, unknown>,
  cwd: string | null,
  home: string,
  mode: ApprovalMode,
  readOnly: boolean,
  words: PathCheck,
): Verdict {
  const title = `调用 MCP 工具 ${server} / ${toolName.slice(`${MCP_TOOL_PREFIX}${server}__`.length)}`;
  const detail = clipText(JSON.stringify(input, null, 2) ?? '', 4000);
  const sensitive = inputSensitivePath(input, cwd, home, words);
  if (sensitive) return { action: 'ask', request: { title, detail, risk: sensitive } };
  if (mode === 'full' || readOnly) return { action: 'allow' };
  return { action: 'ask', request: { title, detail, grant: `mcp:${server}`, grantLabel: `本会话 ${server} 服务的调用不再询问` } };
}

const INPUT_WALK_MAX_STRINGS = 200;
const INPUT_WALK_MAX_DEPTH = 5;
const INPUT_STRING_MAX_CHARS = 2000;

/** 参数里（含嵌套的对象和数组）任何一个字符串提到敏感路径，就返回原因。字符串按命令的方式切，所以「cat ~/.ssh/x」这种也认得出。 */
function inputSensitivePath(input: unknown, cwd: string | null, home: string, check: PathCheck): string | undefined {
  let seen = 0;
  const walk = (value: unknown, depth: number): string | undefined => {
    if (typeof value === 'string') {
      if (++seen > INPUT_WALK_MAX_STRINGS) return undefined;
      const text = value.slice(0, INPUT_STRING_MAX_CHARS);
      // 参数常常整个就是一个路径，里面带空格时按命令切会拆散，所以整串也当路径认一次。
      return textSensitivePath(text, cwd, home, check) ?? check(resolvePath(text, cwd, home));
    }
    if (depth >= INPUT_WALK_MAX_DEPTH || !value || typeof value !== 'object') return undefined;
    for (const item of Array.isArray(value) ? value : Object.values(value)) {
      const reason = walk(item, depth + 1);
      if (reason) return reason;
    }
    return undefined;
  };
  return walk(input, 0);
}

function classifyRead(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string | null,
  home: string,
  mode: ApprovalMode,
  paths: PathCheck,
): Verdict {
  const target = text(input.path) || '.';
  const resolved = resolvePath(target, cwd, home);
  const sensitive = paths(resolved);
  const outside = cwd ? !isInside(cwd, resolved) : true;
  // 全自动下只剩敏感路径这条底线，仓库外也照读。
  if (!sensitive && (mode === 'full' || !outside)) return { action: 'allow' };
  const verb = toolName === 'read' ? '读取' : toolName === 'ls' ? '列出' : '搜索';
  return {
    action: 'ask',
    request: {
      title: `${verb} ${displayPath(resolved, cwd, home)}`,
      detail: toolName === 'grep' ? `搜索 ${text(input.pattern)}` : '',
      risk: sensitive ?? '这个路径在仓库外',
      // 敏感路径每次都问；仓库外的普通路径可以记住。
      ...(sensitive ? {} : { grant: 'read-outside', grantLabel: '本会话读仓库外的文件不再询问' }),
    },
  };
}

function classifyWrite(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string | null,
  home: string,
  mode: ApprovalMode,
  paths: PathCheck,
): Verdict {
  const resolved = resolvePath(text(input.path), cwd, home);
  const outside = cwd ? !isInside(cwd, resolved) : true;
  // 全自动下仓库外也照写，只剩私钥证书和 .git 两条底线。
  const risk = paths(resolved) ?? gitDirReason(resolved, cwd) ?? (outside && mode !== 'full' ? '这个路径在仓库外' : undefined);
  if (!risk && mode !== 'manual') return { action: 'allow' };
  return {
    action: 'ask',
    request: {
      title: `${toolName === 'edit' ? '修改' : '写入'} ${displayPath(resolved, cwd, home)}`,
      detail: toolName === 'edit' ? editPreview(input.edits) : clipText(text(input.content), 4000),
      ...(risk ? { risk } : { grant: 'edit', grantLabel: '本会话改仓库里的文件不再询问' }),
    },
  };
}

/** hooks、config 改了之后，下一次 git status 就可能执行任意命令，而 git status 是直接放行的。 */
function gitDirReason(full: string, cwd: string | null): string | undefined {
  if (!cwd || !isInside(path.join(cwd, '.git'), full)) return undefined;
  return '改 .git 里的文件可能让之后的 git 命令执行任意代码';
}

function classifyBash(
  command: string,
  cwd: string | null,
  home: string,
  mode: ApprovalMode,
  scratch: string | undefined,
  words: PathCheck,
  rules: readonly string[],
): Verdict {
  const trimmed = command.trim();
  if (isReadOnlyCommand(trimmed, cwd, home, scratch)) return { action: 'allow' };
  const sensitive = textSensitivePath(trimmed, cwd, home, words);
  // 全自动只剩私钥证书这条底线：高风险命令照跑，也不再等审查模型。
  if (mode === 'full') {
    if (!sensitive) return { action: 'allow' };
    return { action: 'ask', request: { title: '执行命令', detail: trimmed, risk: sensitive } };
  }
  const risk = commandRisk(trimmed) ?? sensitive;
  // 白名单只管没有底线风险的命令：高风险和敏感路径的命令，规则写得再宽也照样问。
  if (!risk && rules.some((rule) => matchesCommandRule(rule, trimmed))) return { action: 'allow' };
  const rule = risk ? undefined : suggestCommandRule(trimmed);
  const request: AskRequest = {
    title: '执行命令',
    detail: trimmed,
    ...(risk ? { risk } : { grant: 'command', grantLabel: '本会话执行命令不再询问' }),
    ...(rule ? { rule } : {}),
  };
  if (!risk && mode === 'auto') return { action: 'review', command: trimmed, request };
  return { action: 'ask', request };
}

function classifyBrowser(url: string, mode: ApprovalMode): Verdict {
  if (!url) return { action: 'allow' };
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`).hostname;
  } catch {
    return { action: 'allow' }; // 地址不合法时工具自己会报错
  }
  // 全自动下打开任何站点都不问：命令已经不问，再拦网页没有意义。
  if (mode === 'full' || BROWSER_HOSTS.has(host)) return { action: 'allow' };
  return {
    action: 'ask',
    request: {
      title: `打开网页 ${host}`,
      detail: url,
      risk: '网页内容可能诱导小黑执行操作，地址里也可能带出会话内容',
      grant: `browser:${host}`,
      grantLabel: `本会话打开 ${host} 不再询问`,
    },
  };
}

// ---- bash ----

/**
 * 不改东西、不外发的命令直接放行，省得查个 git 状态也要点确认。
 * 只认单条命令：出现管道、重定向、命令替换、分号等任何组合写法都要确认。
 */
const READ_ONLY_COMMANDS: Record<string, (args: string[]) => boolean> = {
  ls: () => true,
  pwd: () => true,
  wc: () => true,
  which: () => true,
  node: (args) => args.length === 1 && (args[0] === '-v' || args[0] === '--version'),
  npm: (args) => args.length === 1 && (args[0] === '-v' || args[0] === '--version'),
  git: (args) => {
    const sub = args[0];
    if (!sub || !['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'blame', 'remote'].includes(sub)) {
      return false;
    }
    // git branch -D / git remote add 之类会改东西。
    if (sub === 'branch') return args.slice(1).every((arg) => ['-a', '-r', '-v', '-vv', '--list', '--show-current'].includes(arg));
    if (sub === 'remote') return args.slice(1).every((arg) => arg === '-v');
    return !args.some((arg) => arg === '--output' || arg.startsWith('--output='));
  },
};

// 不含 ~：git show HEAD~1 很常见；~/ 开头的参数会按路径做敏感检查。
const SHELL_META = /[;&|<>`$(){}\n\r\\*?[\]!'"]/;

export function isReadOnlyCommand(command: string, cwd: string | null, home: string = homedir(), scratch?: string): boolean {
  if (!command || SHELL_META.test(command)) return false;
  const tokens = command.split(/\s+/).filter(Boolean);
  const check = READ_ONLY_COMMANDS[tokens[0] ?? ''];
  if (!check || !check(tokens.slice(1))) return false;
  // 参数里带敏感路径（ls ~/.ssh 之类）也要确认。
  return tokens.slice(1).every((token) => token.startsWith('-') || !sensitiveReason(resolvePath(token, cwd, home), home, scratch));
}

/** 高风险命令不提供「本会话不再询问」，每次都要单独确认。 */
export function commandRisk(command: string): string | undefined {
  const checks: [RegExp, string][] = [
    [/(^|[\s;&|(])(sudo)\s/, '用 sudo 提权'],
    // 参数顺序随意：rm -f -r、rm -v --recursive 也算。
    [/(^|[\s;&|(])rm\s+(-\S+\s+)*(-[a-zA-Z]*[rR]|--recursive\b)/, '递归删除'],
    [/(^|[\s;&|(])find\s.*-(delete|exec)\b/, 'find 会删除或执行文件'],
    [/\|\s*(sudo\s+)?(sh|bash|zsh|dash|fish|python3?|node|perl|ruby|osascript)\b/, '把内容直接交给解释器执行'],
    [/git\s+push\b/, '推送到远端'],
    [/git\s+(reset\s+--hard|clean\s+-[a-zA-Z]*[fdx]|checkout\s+--\s|restore\s)/, '会丢掉未提交的改动'],
    // git checkout . / ./src/a.ts / -f。带普通路径的 checkout 和切分支分不开，留给审查模型。
    [/git\s+checkout\b.*\s(\.\S*|-f|--force)(\s|$)/, '会丢掉未提交的改动'],
    [/git\s+stash\s+(drop|clear)\b/, '会丢掉暂存的改动'],
    [/git\s+branch\b.*\s(-[a-zA-Z]*D|--force)\b/, '强制删除或改写分支'],
    [/(^|[\s;&|(])(curl|wget)\s.*(-d\b|--data|-T\b|--upload-file|-F\b|-X\s*(POST|PUT|PATCH|DELETE))/, '向外发送数据'],
    [/(^|[\s;&|(])(chmod|chown)\s+-[a-zA-Z]*R/, '递归改权限'],
    [/(^|[\s;&|(])(mkfs|dd)\b/, '直接写磁盘'],
    [/(^|[\s;&|(])(npm|pnpm|yarn)\s+publish\b/, '发布包'],
  ];
  return checks.find(([pattern]) => pattern.test(command))?.[1];
}

// ---- 命令白名单 ----

/** 规则最长多少字符；更长的命令不提供「以后都允许」。 */
export const MAX_COMMAND_RULE_LENGTH = 300;

/**
 * 规则有两种写法：
 * - `git status *`：以 git status 开头，后面跟什么参数都行（星号只能在末尾，前面隔一个空格）
 * - `ls ~/.nvm/versions/node 2>/dev/null;`：没有末尾的 *，整条命令必须一模一样
 */
const RULE_TAIL = ' *';

/**
 * 带星号的规则只认单条命令：出现链式、管道、重定向、命令替换、转义、换行就不再套用，
 * 否则 `ls *` 会连 `ls; rm …` 一起放行。引号和通配符不拦。
 */
const RULE_SHELL_META = /[;&|<>`$(){}\n\r\\]/;

/** 命令末尾常带的无害写法（丢掉报错的重定向、结尾的分号），判断前去掉，免得 `ls x 2>/dev/null` 只能记整条。 */
function plainCommand(command: string): string {
  return command
    .replace(/\s+(?:2>&1|[12&]?>\s*\/dev\/null)(?=[\s;]|$)/g, '')
    .replace(/\s*;\s*$/, '')
    .trim();
}

/**
 * 带星号的规则里不能出现的程序：它们后面接什么都能执行任意代码、改外部状态或把东西发出去，
 * 星号等于什么都放行。这些命令只能记整条。
 */
const NO_WILDCARD_PROGRAMS = new Set([
  // shell、解释器、包一层再执行别的命令的
  ...['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh', 'env', 'xargs', 'sudo', 'doas', 'su', 'eval', 'exec', 'nohup'],
  ...['time', 'timeout', 'nice', 'watch', 'command', 'builtin', 'source', '.', 'npx', 'pnpx', 'bunx'],
  ...['python', 'python2', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua', 'osascript', 'awk', 'gawk', 'sed'],
  // 删改文件、改权限、结束进程、写磁盘
  ...['rm', 'rmdir', 'mv', 'cp', 'ln', 'chmod', 'chown', 'chgrp', 'kill', 'pkill', 'killall', 'tee', 'truncate', 'shred', 'dd', 'mkfs'],
  // 联网、外发、开应用、动系统设置和钥匙串
  ...['curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'telnet', 'nc', 'ncat', 'open', 'find', 'tar', 'security', 'defaults', 'launchctl'],
]);

/** 规则本身站不站得住：能不能存。返回原因，没问题返回 undefined。读文件里存的规则、收界面发来的规则都先过这一关。 */
export function commandRuleProblem(rule: string): string | undefined {
  if (!rule || rule !== rule.trim()) return '规则不能为空，首尾也不能有空白';
  if (rule.length > MAX_COMMAND_RULE_LENGTH) return `规则最多 ${MAX_COMMAND_RULE_LENGTH} 个字符`;
  if (/[\n\r]/.test(rule)) return '规则只能写一行';
  if (!rule.endsWith(RULE_TAIL)) return undefined;
  const head = rule.slice(0, -RULE_TAIL.length);
  if (!head.trim()) return '星号前面要先写命令';
  if (head.includes('*')) return '星号只能放在末尾';
  if (RULE_SHELL_META.test(head)) return '带星号的规则里不能有 ; | > $ ( ) 这类组合写法，要放行这样的命令请记整条';
  // 程序名前面可以带 FOO=1 这样的赋值，名字可能被引号包着；都剥掉再查。
  const program = head
    .split(/\s+/)
    .find((word) => !/^[A-Za-z_]\w*=/.test(word))
    ?.replace(/^['"]|['"]$/g, '');
  if (!program) return '星号前面要先写命令';
  if (NO_WILDCARD_PROGRAMS.has(path.basename(program))) {
    return `${program} 后面接什么都可能出事，不能用星号，只能记整条命令`;
  }
  return undefined;
}

/** 这条命令是否被这条规则放行。规则要先过 commandRuleProblem；不合格的规则这里也只会按整条匹配。 */
export function matchesCommandRule(rule: string, command: string): boolean {
  const text = command.trim();
  if (!rule.endsWith(RULE_TAIL)) return text === rule;
  const head = rule.slice(0, -RULE_TAIL.length);
  const plain = plainCommand(text);
  if (RULE_SHELL_META.test(plain)) return false;
  return plain === head || plain.startsWith(`${head} `);
}

/**
 * 每个程序在建议的规则里写几个词（程序名算一个）。表里没有的程序只建议记整条命令，要放宽让用户自己改。
 * 只收参数再怎么变也出不了大事的：看文件、看状态、本地 git、跑 npm 脚本。
 */
const RULE_WORDS: Record<string, number> = {
  ...Object.fromEntries(
    ['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'stat', 'tree', 'du', 'df', 'pwd', 'date', 'which', 'whoami', 'uptime', 'file', 'diff'].map((name) => [name, 1]),
  ),
  ...Object.fromEntries(['git', 'npm', 'pnpm', 'yarn'].map((name) => [name, 2])),
};
/** npm run build 这种，脚本名也要进规则，不然 `npm run *` 等于跑任何脚本。 */
const SCRIPT_RUNNERS = new Set(['npm', 'pnpm', 'yarn']);
const RUN_SUBCOMMANDS = new Set(['run', 'run-script']);
/** 会装包、跑别人的代码的子命令：只建议记整条。 */
const EXACT_ONLY_SUBCOMMANDS = new Set(['install', 'i', 'add', 'ci', 'exec', 'dlx', 'x', 'publish', 'uninstall', 'remove', 'rm', 'update', 'upgrade', 'link', 'init', 'create']);
const PLAIN_WORD = /^[a-z][a-z0-9:_-]*$/i;

/**
 * 给「以后都允许」预填的规则：认得的程序给「程序 + 子命令 + *」（git status *、npm run build *、ls *），
 * 带组合写法或不认得的程序给整条命令。命令太长、多行，或者按规则本身站不住（比如 rm *）时返回 undefined，不提供这个选项。
 */
export function suggestCommandRule(command: string): string | undefined {
  const text = command.trim();
  if (!text || text.length > MAX_COMMAND_RULE_LENGTH || /[\n\r]/.test(text)) return undefined;
  const plain = plainCommand(text);
  const head = RULE_SHELL_META.test(plain) ? undefined : ruleHead(plain.split(/\s+/));
  const rule = head ? `${head}${RULE_TAIL}` : text;
  return commandRuleProblem(rule) === undefined && matchesCommandRule(rule, text) ? rule : undefined;
}

function ruleHead(words: string[]): string | undefined {
  const program = words[0] ?? '';
  const count = RULE_WORDS[program];
  if (!count) return undefined;
  const take = count === 2 && SCRIPT_RUNNERS.has(program) && RUN_SUBCOMMANDS.has(words[1] ?? '') ? 3 : count;
  const head = words.slice(0, take);
  if (head.length < take || !head.slice(1).every((word) => PLAIN_WORD.test(word))) return undefined;
  if (take >= 2 && EXACT_ONLY_SUBCOMMANDS.has(head[1])) return undefined;
  return head.join(' ');
}

/**
 * 命令里提到的敏感路径：cat .env、cp ~/.ssh/id_rsa x、curl "…?k=$(cat .env)"。
 * 按 shell 符号粗切，引号、$(…)、--file= 里的路径也能拆出来；路径里带空格的（引号包着或写成 \ ）按 shell 的规则再认一遍。
 * 通配符（.e*）认不出，交给审查模型。
 */
export function commandSensitivePath(command: string, cwd: string | null, home: string = homedir(), scratch?: string): string | undefined {
  return textSensitivePath(command, cwd, home, (full) => sensitiveReason(full, home, scratch));
}

function textSensitivePath(command: string, cwd: string | null, home: string, check: PathCheck): string | undefined {
  const normalized = command.replace(/\$\{HOME\}|\$HOME\b/g, '~');
  for (const token of pathCandidates(normalized)) {
    if (!token || token.startsWith('-')) continue;
    const reason = check(resolvePath(token, cwd, home));
    if (reason) return reason;
  }
  return undefined;
}

/** 粗切：空白和 shell 符号都当分隔。路径里没有空格时够用。 */
const LOOSE_SPLIT = /[\s;&|<>()`'"=,{}$]+/;
/** 带空格的词里还要继续拆的符号。不含空白：空格是路径的一部分。 */
const WORD_BREAK = /[;&|<>()`=,{}$]+/;
const CANDIDATE_MAX_DEPTH = 2;

/**
 * 把命令拆成可能是路径的片段。除了粗切的结果，再加上「带空格的词」：
 * 小黑的数据目录在 Library/Application Support 下，"~/Library/Application Support/小黑/x" 被粗切拆成两段就谁也不像敏感路径了。
 * 引号里套命令替换（"$(cat '/a b/c')"）时，对拆出来的片段再认一层。
 */
function pathCandidates(command: string, depth = 0): string[] {
  const candidates = command.split(LOOSE_SPLIT);
  if (depth >= CANDIDATE_MAX_DEPTH) return candidates;
  for (const word of spacedWords(command)) {
    for (const piece of word.split(WORD_BREAK)) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      candidates.push(trimmed);
      if (/['"\\]/.test(trimmed)) candidates.push(...pathCandidates(trimmed, depth + 1));
    }
  }
  return candidates;
}

/** 按 shell 的规则取出命令里含空白的词：引号包着的、反斜杠转义了空格的。没有空白的词粗切已经覆盖，不返回。 */
function spacedWords(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | undefined;
  const flush = () => {
    if (/\s/.test(word)) words.push(word);
    word = '';
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === '\\' && quote === '"' && index + 1 < command.length) word += command[++index];
      else word += char;
    } else if (char === '\\' && index + 1 < command.length) {
      word += command[++index];
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/[\s;&|<>()]/.test(char)) {
      flush();
    } else {
      word += char;
    }
  }
  flush();
  return words;
}

// ---- 路径 ----

/** 私钥：SSH 私钥（公钥 .pub 不算）和这些扩展名。证书也在里面：.pem 分不出装的是私钥还是证书。 */
const SSH_PRIVATE_KEY = /^id_(rsa|ed25519|ecdsa|dsa)$/;
const KEY_FILE = /\.(pem|key|p12|pfx|keystore|jks)$/;

/** 可能含密钥、登录态的路径（手动、自动两档的口径）。读写都要确认，而且不提供「不再询问」。 */
export function sensitiveReason(full: string, home: string = homedir(), scratch?: string): string | undefined {
  const base = path.basename(full);
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return '.env 文件可能含密钥';
  if (/^id_(rsa|ed25519|ecdsa|dsa)\.pub$/.test(base)) return '这是密钥或证书文件';
  const key = keyFileReason(full);
  if (key) return key;
  if (['.npmrc', '.netrc', '.pgpass', 'credentials', '.git-credentials'].includes(base)) return '这个文件通常保存凭证';
  // scratch 在小黑数据目录里，但它是工作区不是登录态：目录规则不管它。上面按文件名的规则（.env、密钥）照旧。
  if (scratch && isInside(scratch, full)) return undefined;
  const sensitiveDirs = [
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
    '.config/gh',
    '.pi/agent',
    'Library/Keychains',
    'Library/Application Support/小黑',
    'Library/Cookies',
    // Windows 的数据目录和凭据库。
    'AppData/Roaming/小黑',
    'AppData/Roaming/Microsoft/Credentials',
  ];
  for (const dir of sensitiveDirs) {
    const root = path.join(home, dir);
    if (isInside(root, full)) return `${displayHome(root, home)} 里有登录态或密钥`;
  }
  return undefined;
}

/**
 * 私钥和证书，全自动下唯一按路径拦的东西。
 * 2026-12-10 用近 3 天约 4000 次真实调用重放：.env、凭证文件、各家数据目录、钥匙串这些在全自动下拦了上百次，用户看过都是正常操作，
 * 所以全自动不再管；私钥只命中 1 次（apk 签名证书），留着几乎不打扰。
 */
function keyFileReason(full: string): string | undefined {
  const base = path.basename(full);
  return SSH_PRIVATE_KEY.test(base) || KEY_FILE.test(base) ? '这是密钥或证书文件' : undefined;
}

export function resolvePath(target: string, cwd: string | null, home: string = homedir()): string {
  const raw = target.trim() || '.';
  const expanded = raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(cwd ?? home, expanded);
}

function isInside(root: string, full: string): boolean {
  const relative = path.relative(root, full);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function displayPath(full: string, cwd: string | null, home: string): string {
  if (cwd && isInside(cwd, full)) return path.relative(cwd, full) || '.';
  return displayHome(full, home);
}

function displayHome(full: string, home: string): string {
  return isInside(home, full) ? `~/${path.relative(home, full)}` : full;
}

// ---- 预览 ----

function editPreview(edits: unknown): string {
  if (!Array.isArray(edits)) return '';
  const blocks = edits.slice(0, 6).map((edit) => {
    const record = edit && typeof edit === 'object' ? (edit as Record<string, unknown>) : {};
    const before = prefixLines(clipText(text(record.oldText), 1500), '- ');
    const after = prefixLines(clipText(text(record.newText), 1500), '+ ');
    return `${before}\n${after}`;
  });
  const more = edits.length > 6 ? `\n…还有 ${edits.length - 6} 处` : '';
  return blocks.join('\n\n') + more;
}

function prefixLines(value: string, prefix: string): string {
  return value.split('\n').map((line) => prefix + line).join('\n');
}

function clipText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n…（共 ${value.length} 字，只显示前 ${max} 字）` : value;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// ---- 命令审查（auto 模式） ----

export type CommandReview = { decision: 'allow' } | { decision: 'ask'; reason: string };

/** 审查没做成：超时、出错或回的不是约定格式。按普通命令问用户，reason 说明为什么。 */
export type CommandReviewFailure = { decision: 'failed'; reason: string };

export type CommandReviewRequest = {
  command: string;
  cwd: string | null;
  /** 用户最近发的消息，最早的在前。不含工具输出：那里可能藏着诱导放行的文字。 */
  userMessages: string[];
};

/** 返回 undefined 表示没审查成，权限门按普通命令去问；返回 failed 时也会问，但把原因带到确认卡和拒绝记录里。 */
export type CommandReviewer = (
  request: CommandReviewRequest,
  signal?: AbortSignal,
) => Promise<CommandReview | CommandReviewFailure | undefined>;

/** 理由最长留这么多字，太长的截断，免得确认卡和拒绝记录被撑爆。 */
const REVIEW_REASON_CHARS = 160;

function clipReviewReason(value: string): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > REVIEW_REASON_CHARS ? `${compact.slice(0, REVIEW_REASON_CHARS)}…` : compact;
}

/** SessionManager.getBranch() 的条目，只用到这几个字段。 */
type EntryLike = { type: string; message?: { role?: string; content?: unknown } };

const REVIEW_USER_MESSAGES = 3;
const REVIEW_MESSAGE_CHARS = 2000;

/** 取最近几条用户消息的文字（含运行中的插话），每条截断。只贴图没写字的跳过。 */
export function recentUserMessages(entries: readonly EntryLike[]): string[] {
  const texts: string[] = [];
  for (let index = entries.length - 1; index >= 0 && texts.length < REVIEW_USER_MESSAGES; index--) {
    const entry = entries[index];
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue;
    const value = messageText(entry.message.content).trim();
    if (value) texts.unshift(value.length > REVIEW_MESSAGE_CHARS ? `${value.slice(0, REVIEW_MESSAGE_CHARS)}…` : value);
  }
  return texts;
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? text((block as { text?: unknown }).text) : ''))
    .join('');
}

// ---- pi 扩展 ----

export type GuardOptions = {
  /** 仓库根目录；自由对话为 null。 */
  cwd: string | null;
  home?: string;
  /** 自由对话的 scratch 目录，见 GuardContext.scratchDir。有仓库时不传。 */
  scratchDir?: string;
  /** 每次工具调用时取当前模式，界面上切了从下一个调用生效。不传按 manual。 */
  mode?: () => ApprovalMode;
  /** 每次工具调用时取当前的命令白名单：别的会话刚加的规则，这一个调用就生效。不传就没有白名单。 */
  rules?: () => readonly string[];
  approve: Approver;
  /** 本会话已经「不再询问」的类别。由调用方按会话保存，跨轮次生效。 */
  grants: Set<string>;
  /** auto 模式下审查普通命令。不传时这类命令直接问用户。 */
  review?: CommandReviewer;
  /** 开始审查一条命令时调一次，界面拿它显示状态。 */
  onReview?: (command: string) => void;
};

export function createGuardExtension(options: GuardOptions): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', async (event, ctx) => {
      const mode = options.mode?.() ?? 'manual';
      const verdict = classifyToolCall(event.toolName, event.input as Record<string, unknown>, {
        cwd: options.cwd,
        home: options.home,
        scratchDir: options.scratchDir,
        mode,
        rules: options.rules?.(),
        mcpReadOnly: isMcpReadOnly(pi, event.toolName),
      });
      if (verdict.action === 'allow') return undefined;
      let { request } = verdict;
      if (request.grant && options.grants.has(request.grant)) return undefined;
      if (verdict.action === 'review') {
        const review = await reviewCommand(options, verdict.command, ctx?.sessionManager?.getBranch() ?? [], ctx?.signal);
        if (review?.decision === 'allow') return undefined;
        // 审查觉得要问：带上它的理由，不提供「本会话不再询问」。
        // 白名单规则照样给：它只放行长得一样的命令，用户看了理由还想放行就是他的决定。
        if (review?.decision === 'ask') {
          request = {
            title: request.title,
            detail: request.detail,
            risk: `审查认为要问你：${review.reason}`,
            ...(request.rule ? { rule: request.rule } : {}),
          };
        } else if (review?.decision === 'failed') {
          // 没审查成就按普通命令问，但把没做成的原因带上：确认卡上看得到，无人值守被拒时也记得到。
          request = { ...request, risk: `审查没做成：${clipReviewReason(review.reason)}` };
        }
      }
      const decision = await options.approve({ ...request, toolCallId: event.toolCallId, toolName: event.toolName });
      if (decision === 'allow-session' && request.grant) options.grants.add(request.grant);
      if (decision === 'deny') return { block: true, reason: '用户拒绝了这次操作。换一个办法，或者说明还需要用户做什么。' };
      return undefined;
    });
  };
}

/** MCP 工具的 readOnlyHint 在工具信息的 annotations 里；不是 MCP 工具、查不到都按非只读。 */
function isMcpReadOnly(pi: ExtensionAPI, toolName: string): boolean {
  if (!toolName.startsWith(MCP_TOOL_PREFIX)) return false;
  return pi.getAllTools().find((tool) => tool.name === toolName)?.annotations?.readOnlyHint === true;
}

async function reviewCommand(
  options: GuardOptions,
  command: string,
  entries: readonly EntryLike[],
  signal: AbortSignal | undefined,
): Promise<CommandReview | CommandReviewFailure | undefined> {
  if (!options.review) return undefined;
  options.onReview?.(command);
  try {
    return await options.review({ command, cwd: options.cwd, userMessages: recentUserMessages(entries) }, signal);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    console.warn(`[review] 审查失败，改为问用户：${why}`);
    return { decision: 'failed', reason: why };
  }
}
