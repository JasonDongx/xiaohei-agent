// 回复撞上输出上限（stopReason === 'length'）时自动接着写：在同一次提问里追加一条
// 不上屏、不算进用户原话的内部提示，让模型从断点继续，最多 AUTO_CONTINUE_LIMIT 次。
// 走 pi 的 turn_end boundary：返回一条 custom_message + continue，pi 的 loop 会直接再发一次请求，
// 不会多出用户气泡；续写出来的那条回复由 server / views 并回原来那条显示。
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

/** 一次提问里最多自动续写几次。续完还撞上限就停下，交给对话末尾的「继续」提示条。 */
export const AUTO_CONTINUE_LIMIT = 2;

/** 发给模型的续写提示。它是一条 custom 消息（LLM 看到的是一条 user 消息），界面上不显示、不进记忆。 */
export const AUTO_CONTINUE_PROMPT =
  '上一条回复因为达到长度上限被截断了。请从断点接着写下去，不要重复已经写过的内容；如果正在写文件或长内容，太大就分块写。';

/** 续写提示在会话记录里的 customType，方便认出来。 */
export const AUTO_CONTINUE_TYPE = 'xiaohei-auto-continue';

/**
 * turn_end 钩子：这条回复被长度上限截断、且没有工具结果要处理时（loop 本来要结束了），
 * 追加一条内部提示让 loop 继续，最多 limit 次。
 */
export function createAutoContinueExtension(options: { limit?: number; aborted?: () => boolean } = {}): ExtensionFactory {
  return (pi) => {
    const limit = options.limit ?? AUTO_CONTINUE_LIMIT;
    let used = 0;
    pi.on('turn_end', (event) => {
      if (event.message.role !== 'assistant') return;
      if (event.message.stopReason !== 'length') return;
      // 带工具调用的截断 pi 自己会拒掉这次调用、让模型重新发完整参数再继续，不用我们插话。
      if (event.toolResults.length > 0) return;
      if (used >= limit) return;
      if (options.aborted?.()) return;
      // 用户刚好发了插话：让插话先去模型那里，不抢话。
      if (event.context.pendingMessages.length > 0) return;
      used += 1;
      return {
        entries: [
          ...event.entries,
          {
            type: 'custom_message' as const,
            customType: AUTO_CONTINUE_TYPE,
            content: AUTO_CONTINUE_PROMPT,
            display: false,
          },
        ],
        continue: true,
      };
    });
  };
}
