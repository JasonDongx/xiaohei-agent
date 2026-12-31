// 切会话时该停在哪个对话视图：指挥官会话走指挥官页，其余走普通对话页。
// 纯函数，侧栏选会话、系统通知、预览/浏览器返回、划词引用共用，免得指挥官会话被当成普通对话显示。
import type { SessionView } from '../../../src/desktop/protocol.ts';

/** 指挥官会话的固定 id：和 Host 端 catalog.ts 的 COMMANDER_SESSION_ID 一致。 */
export const COMMANDER_SESSION_ID = 'commander';

/** 对话区能停的两个视图：普通会话页，或指挥官页。 */
export type ConversationView = 'chat' | 'commander';

/** 是不是指挥官会话：认会话上的 commander 标记，也认固定 id（会话列表还没载入时也能判断）。 */
export function isCommanderSession(session: Pick<SessionView, 'id' | 'commander'> | null | undefined): boolean {
  if (!session) return false;
  return session.commander === true || session.id === COMMANDER_SESSION_ID;
}

/** 某个会话该显示的对话视图。 */
export function conversationViewFor(session: Pick<SessionView, 'id' | 'commander'> | null | undefined): ConversationView {
  return isCommanderSession(session) ? 'commander' : 'chat';
}
