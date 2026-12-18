// 桌面端会话在磁盘上的位置。catalog.json 管列表和标题，对话本身是 pi 的 JSONL。
// 旧版（pi-agent-core 时期）的记录在 sessions/<id>.jsonl，第一次打开时导入成 pi 格式，原文件保留。
import { access, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';

const SESSION_ID = /^[A-Za-z0-9_-]+$/;

export function piSessionsDir(dataDir: string): string {
  return path.join(dataDir, 'pi-sessions');
}

export function legacySessionsDir(dataDir: string): string {
  return path.join(dataDir, 'sessions');
}

export function chatSessionFile(dataDir: string, id: string): string {
  assertSessionId(id);
  return path.join(piSessionsDir(dataDir), `${id}.jsonl`);
}

function legacySessionFile(dataDir: string, id: string): string {
  assertSessionId(id);
  return path.join(legacySessionsDir(dataDir), `${id}.jsonl`);
}

/** 打开（或新建）会话。cwd 是这次运行的工作目录，写进新会话的文件头。 */
export async function openChatSession(dataDir: string, id: string, cwd: string): Promise<SessionManager> {
  const file = chatSessionFile(dataDir, id);
  await mkdir(path.dirname(file), { recursive: true });
  const existed = await exists(file);
  const manager = SessionManager.open(file, path.dirname(file), cwd);
  if (!existed) await importLegacy(manager, legacySessionFile(dataDir, id));
  return manager;
}

export async function deleteChatSession(dataDir: string, id: string): Promise<void> {
  await Promise.all([
    unlinkIfPresent(chatSessionFile(dataDir, id)),
    unlinkIfPresent(legacySessionFile(dataDir, id)),
    unlinkIfPresent(path.join(legacySessionsDir(dataDir), `${id}.snapshot.json`)),
  ]);
}

/** 分叉没做成的原因，给用户看的话；server 把它转成 400。 */
export class ForkSessionError extends Error {}

/**
 * 分叉点：指定 entryId 时按 side 找，不给就是当前叶子（整份复制）。
 * before 取这条提问之前的一条（上一轮末尾）；after 从这条往后走到这一轮结束，避免停在工具调用和工具结果中间。
 * 找不到这条、或者它之前没有对话时抛 ForkSessionError。
 */
export function forkEntryId(
  branch: readonly SessionEntry[],
  leaf: string | null,
  entryId: string | undefined,
  before: boolean,
): string {
  if (!leaf) throw new ForkSessionError('这个会话还没有对话，没东西可分叉');
  if (!entryId) return leaf;
  const index = branch.findIndex((entry) => entry.id === entryId);
  if (index < 0) throw new ForkSessionError('这条消息不在当前对话里，可能刚被压缩掉了');
  if (before) {
    const previous = branch[index - 1];
    if (!previous || !branch.slice(0, index).some((entry) => entry.type === 'message')) {
      throw new ForkSessionError('这条提问之前还没有对话内容，不用分叉');
    }
    return previous.id;
  }
  let end = index;
  while (end + 1 < branch.length && !isUserMessageEntry(branch[end + 1]!)) end += 1;
  return branch[end]!.id;
}

/** 会话记录里的这条是不是用户提问。往后对齐分叉点时要看它。 */
function isUserMessageEntry(entry: SessionEntry): boolean {
  return entry.type === 'message' && entry.message.role === 'user';
}

/**
 * 把源会话从根到 fromEntryId（含）的那条路径另存成 id 为 newId 的新会话文件。
 * 树是 pi 的：createBranchedSession 负责 label 重链、压缩条目的 firstKeptEntryId 和所有 parentId，比自己拆稳。
 * 它写出来的名字是「时间戳_id.jsonl」，这里改名成我们的「<id>.jsonl」并把文件头里的 id 一起换掉，
 * 会话 id 在本应用里以文件名为准，两边要一致。
 */
export async function forkChatSession(
  dataDir: string,
  sourceId: string,
  newId: string,
  fromEntryId: string,
): Promise<void> {
  const source = chatSessionFile(dataDir, sourceId);
  if (!(await exists(source))) throw new ForkSessionError('这个会话还没有对话，没东西可分叉');
  const manager = SessionManager.open(source, piSessionsDir(dataDir));
  if (!manager.getBranch().some((entry) => entry.id === fromEntryId)) {
    throw new ForkSessionError('这条消息不在当前对话里，可能刚被压缩掉了');
  }
  const temporary = manager.createBranchedSession(fromEntryId);
  if (!temporary) throw new ForkSessionError('这个会话还没有对话，没东西可分叉');
  const target = chatSessionFile(dataDir, newId);
  try {
    const lines = (await readFile(temporary, 'utf8')).split('\n');
    const header = JSON.parse(lines[0] ?? '') as { id?: unknown };
    header.id = newId;
    // wx：新 id 撞上了就报错，不默默盖掉别人的会话。
    await writeFile(target, [JSON.stringify(header), ...lines.slice(1)].join('\n'), { flag: 'wx' });
  } catch (error) {
    await unlinkIfPresent(target);
    throw error;
  } finally {
    await unlinkIfPresent(temporary);
  }
}

/** 旧记录是一行一条 { type: 'user' | 'assistant' | 'tool', message }，message 就是 pi-ai 的 Message。 */
async function importLegacy(manager: SessionManager, file: string): Promise<void> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  let imported = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as { type?: unknown; message?: Message };
      if (record.message && (record.type === 'user' || record.type === 'assistant' || record.type === 'tool')) {
        manager.appendMessage(record.message);
        imported += 1;
      }
    } catch {
      // 坏行跳过。
    }
  }
  if (imported > 0) console.log(`[sessions] 从旧格式导入 ${imported} 条记录：${path.basename(file)}`);
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function assertSessionId(id: string): void {
  if (!SESSION_ID.test(id)) throw new Error(`会话 id 不合法：${id}`);
}
