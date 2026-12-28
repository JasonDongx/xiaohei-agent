// 工具名的中文说法。时间线卡片和顶部状态共用一份。
// label 也是工序轨步骤行上的写法：四字一格，参数里已经写了对象（路径、命令）。

const LABELS: Record<string, { label: string; progress: string }> = {
  read: { label: '读取文件', progress: '读取文件' },
  grep: { label: '搜索代码', progress: '搜索代码' },
  find: { label: '查找文件', progress: '查找文件' },
  ls: { label: '列出目录', progress: '浏览目录' },
  bash: { label: '执行命令', progress: '执行命令' },
  edit: { label: '修改文件', progress: '修改文件' },
  write: { label: '写入文件', progress: '写入文件' },
  search_web: { label: '联网搜索', progress: '联网搜索' },
  memory_view: { label: '查看记忆', progress: '查看记忆' },
  memory_search: { label: '搜索记忆', progress: '搜索记忆' },
  browser_open: { label: '打开浏览器', progress: '打开浏览器' },
  browser_navigate: { label: '切换网页', progress: '切换网页' },
  browser_snapshot: { label: '读取网页', progress: '读取网页' },
  browser_click: { label: '点击网页', progress: '点击网页' },
  browser_type: { label: '输入网页', progress: '输入网页' },
  browser_wait_for: { label: '等待网页', progress: '等待网页' },
  // 旧会话里的工具名。
  read_file: { label: '读取文件', progress: '读取文件' },
  glob: { label: '查找文件', progress: '查找文件' },
  write_file: { label: '写入文件', progress: '写入文件' },
  web_search: { label: '联网搜索', progress: '联网搜索' },
};

export function toolLabel(name: string): string {
  return LABELS[name]?.label ?? name;
}

export function toolProgress(name: string): string {
  return `正在${LABELS[name]?.progress ?? `调用 ${name}`}`;
}

/**
 * 命令是被停下的（总超时、静默超时、默认上限、中止），不是普通失败：
 * 返回一句能看懂的话，界面上当停止状态用（步骤行右侧 + 底部状态行）；普通失败返回 undefined。
 */
export function toolStopped(output?: string): string | undefined {
  const text = output ?? '';
  const timeout = /Command timed out after (\d+) seconds/.exec(text);
  if (timeout) return `超时（${timeout[1]} 秒），已停下`;
  const idle = /这条命令连续 (\d+) 秒没有新输出，已自动停下/.exec(text);
  if (idle) return `连续 ${idle[1]} 秒没有新输出，已停下`;
  const ceiling = /这条命令跑了超过 (.+?)，到了默认上限，已自动停下/.exec(text);
  if (ceiling) return `跑了超过 ${ceiling[1]}，到了上限，已停下`;
  if (/Command aborted\s*$/.test(text)) return '已停止';
  return undefined;
}

/** Host 把过长的工具结果截断时在末尾加的标记（src/desktop/views.ts 的 clip）。 */
const CLIPPED_MARK = '…结果已截断';

/**
 * 工序轨节点右侧的一句结果：读了多少行、搜到几处、改了几行。
 * 只在能从结果里数准的时候给；数不准（被截断、格式不认识）就不显示，宁缺毋滥。
 */
export function toolNote(item: { name: string; state: string; output?: string; diff?: string }): string | undefined {
  if (item.state !== 'complete') return undefined;
  if (item.diff) {
    // pi 的 diff 每行以 +/-/空格 开头，后面是行号。
    const lines = item.diff.split('\n');
    const added = lines.filter((line) => line.startsWith('+')).length;
    const removed = lines.filter((line) => line.startsWith('-')).length;
    const parts = [added ? `+${added}` : '', removed ? `−${removed}` : ''].filter(Boolean);
    return parts.length ? parts.join(' ') : undefined;
  }
  const output = item.output ?? '';
  if (!output.trim()) return undefined;
  const clipped = output.endsWith(CLIPPED_MARK);
  switch (item.name) {
    case 'read':
    case 'read_file': {
      // 文件太长时 pi 在末尾写「[Showing lines a-b of N …]」，按它给的范围算。
      const shown = /\[Showing lines (\d+)-(\d+) of (\d+)/.exec(output);
      if (shown) return `${Number(shown[2]) - Number(shown[1]) + 1} / ${shown[3]} 行`;
      if (clipped || output.startsWith('[')) return undefined;
      return `${output.replace(/\n$/, '').split('\n').length} 行`;
    }
    case 'grep': {
      if (output.startsWith('No matches found')) return '0 处';
      // 每个命中一行：「路径:行号: 文本」；上下文行用 - 分隔，不算。
      const matches = output.match(/^[^\n]+?:\d+: /gm)?.length ?? 0;
      if (!matches) return undefined;
      const more = clipped || /matches limit reached/.test(output);
      return `${matches}${more ? '+' : ''} 处`;
    }
    default:
      return undefined;
  }
}

/** 失败步骤右侧的一句原因，过长时截断；点开看全文。 */
const ERROR_NOTE_LIMIT = 48;

/** pi 在命令非 0 退出时补在末尾的一行。 */
const EXIT_STATUS = /\n?Command exited with code (\d+)\s*$/;

/** Agent 在命令失败时补的「最后执行的那条命令」（src/agent.ts 的 FAILED_COMMAND_NOTE）。 */
const FAILED_COMMAND = /^\[失败命令\] (.+)$/m;

/** 右侧放不下整条命令，截到这里。 */
const FAILED_COMMAND_LIMIT = 40;

/** 去掉末尾那行退出码之后的正文；不是命令退出（没这行）返回 undefined。 */
function commandBody(output: string): string | undefined {
  const matched = EXIT_STATUS.exec(output);
  return matched ? output.slice(0, matched.index) : undefined;
}

/**
 * 这一步算不算真失败。命令退出码非 0、但自己一个字都没输出时不算：
 * grep 没搜到、test 不成立、git diff --quiet 有差异都用 1 表示结果，是正常结果，
 * 一律标红只会让真正的失败淹在噪音里。真有错时命令会往 stderr 写东西，正文就不是空的。
 */
export function toolFailed(item: { state: string; output?: string }): boolean {
  if (item.state !== 'error') return false;
  const body = commandBody(item.output ?? '');
  return body === undefined || body.trim() !== '';
}

/** 不算失败的非 0 退出码：右侧留一行灰字，说明命令给的就是这个结果。 */
export function toolExitNote(item: { state: string; output?: string }): string | undefined {
  if (item.state !== 'error' || toolFailed(item)) return undefined;
  const exit = EXIT_STATUS.exec(item.output ?? '');
  return exit ? `退出码 ${exit[1]}` : undefined;
}

/**
 * 失败步骤右侧的一句原因。pi 常见的几种报错换成中文短句，其他的取报错第一行。
 * bash 的输出前面是命令自己打的内容，原因在最后一行的状态里。
 */
export function toolError(item: { name: string; state: string; output?: string; approval?: { state: string } }, root?: string): string | undefined {
  if (item.state !== 'error') return undefined;
  // 拒绝已经由「已拒绝」标出来了。
  if (item.approval?.state === 'deny') return undefined;
  const output = (item.output ?? '').trim();
  if (!output) return undefined;
  const exit = EXIT_STATUS.exec(output);
  // 有「失败命令」时先说是哪一段挂了：`ls a && echo ---- && ls b 2>/dev/null` 光看退出码不知道卡在哪。
  const failed = FAILED_COMMAND.exec(output)?.[1]?.trim();
  if (failed) {
    const command = stripRoot(failed, root);
    const shown = command.length > FAILED_COMMAND_LIMIT ? `${command.slice(0, FAILED_COMMAND_LIMIT)}…` : command;
    return exit ? `退出码 ${exit[1]} · ${shown}` : shown;
  }
  if (exit) return `退出码 ${exit[1]}`;
  const stopped = toolStopped(output);
  if (stopped) return stopped;
  if (/Could not find (the exact text|edits\[\d+\])/.test(output)) return '原文没对上';
  if (/overlap in /.test(output)) return '几处替换互相重叠';
  if (/ENOENT|No such file or directory/.test(output)) return '文件不存在';
  if (output.startsWith('用户拒绝了这次操作')) return '用户拒绝';
  const [firstLine] = stripRoot(output, root).split('\n');
  return firstLine.length > ERROR_NOTE_LIMIT ? `${firstLine.slice(0, ERROR_NOTE_LIMIT)}…` : firstLine;
}

/**
 * 展开正文时去掉那行「[失败命令] …」：右侧已经说了是哪一段挂的，正文里不重复。
 * 老会话里没有这行，原样返回。
 */
export function stripFailedCommand(output: string): string {
  return output.replace(FAILED_COMMAND, '').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/** 从工具参数里挑一个最能说明这次调用的值（命令、路径、关键词等），只取第一行。仓库里的路径写成相对路径。 */
export function toolDetail(args: unknown, root?: string): string | undefined {
  const picked = pickDetail(args, root);
  if (!picked) return undefined;
  const [firstLine] = picked.value.split('\n');
  return firstLine.length > 80 || picked.value.includes('\n') ? `${firstLine.slice(0, 80)}…` : firstLine;
}

/**
 * 参数摘要是路径时拆成文件名和所在目录：文件名放前面、目录变淡放后面，长路径截掉的是目录。
 * 摘要不是路径（命令、关键词、网址）时返回 undefined，照 toolDetail 显示。
 */
export function toolPath(args: unknown, root?: string): { base: string; dir?: string } | undefined {
  const picked = pickDetail(args, root);
  if (picked?.key !== 'path' || picked.value.includes('\n')) return undefined;
  const path = picked.value.replace(/\/+$/, '') || picked.value;
  const slash = path.lastIndexOf('/');
  // 「.」「README.md」「/memories」这类没有可拆的目录。
  if (slash <= 0) return { base: path };
  const dir = path.slice(0, slash);
  return { base: path.slice(slash + 1), ...(dir === '.' ? {} : { dir }) };
}

/** 按命令、关键词、路径、网址……的顺序取第一个非空参数，去掉仓库根目录。 */
function pickDetail(args: unknown, root?: string): { key: string; value: string } | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ['command', 'pattern', 'path', 'url', 'query', 'selector', 'text']) {
    const value = record[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    const trimmed = stripRoot(value.trim(), root);
    if (trimmed) return { key, value: trimmed };
  }
  return undefined;
}

/**
 * 去掉开头多余的「cd 仓库根目录 &&」（bash 本来就在仓库根目录跑），仓库里的绝对路径换成相对路径。
 * 只改显示，点开详情看到的还是原样参数。
 */
export function stripRoot(text: string, root?: string): string {
  const base = root?.replace(/\/+$/, '');
  if (!base) return text;
  const quoted = escapeRegExp(base);
  const withoutCd = text.replace(new RegExp(`^cd\\s+(["']?)${quoted}/?\\1\\s*(?:&&|;)\\s*`), '');
  if (withoutCd === base) return '.';
  return withoutCd.replace(new RegExp(`${quoted}/(?=[^\\s/])`, 'g'), '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
