// 第一句提问之后用 flash 起个会话标题：截断的原句常常看不出这一问在做什么。
// 和 quick.ts 一样直接走 pi-ai：不要工具、不落会话，只发一个小请求。
import { DEFAULT_TITLE_MODEL_ID, normalizeModelRef } from './model-config.ts';
import { apiModels, requireModel } from './provider.ts';

/**
 * 起名用的模型，「来源/模型 id」。
 * 每次取用时读环境变量；格式不对时原样返回，由 requireModel 报错。
 */
export function currentTitleModelId(): string {
  const raw = process.env.XIAOHEI_TITLE_MODEL?.trim();
  return raw ? normalizeModelRef(raw) || raw : DEFAULT_TITLE_MODEL_ID;
}

const TITLE_MAX_TOKENS = 256;
/** 只拿提问的开头当素材，太长的贴代码会把标题带跑偏。 */
const QUESTION_LIMIT = 2000;
/** 和 catalog.json 里首句截断的标题一样长，侧栏不会因为换了标题突然排版跳一下。 */
export const TITLE_LIMIT = 42;

// prompt 必须是固定文本，支持缓存的模型才能命中前缀缓存。不要拼接时间或变量。
const titlePrompt = [
  '给用户的第一句提问起一个会话标题，写在侧栏里给人认。',
  '- 只输出一行标题，4 到 16 个字，概括用户要做的事，语言跟用户提问一致。',
  '- 不要引号、书名号、句末标点、编号、markdown 或任何前后缀。不要回答提问本身。',
  '- 提问里有具体的文件名、功能名、报错或库名时，优先把它带进标题。',
].join('\n');

/** 模型回的文本不能直接当侧栏文字：取第一行，去掉引号和句末标点，压成一行再截断。 */
export function cleanTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const compact = firstLine
    .replace(/^[\s#>*`-]+/, '')
    .replace(/^["'“”‘’《》「」【】]+/, '')
    .replace(/["'“”‘’《》「」【】]+$/, '')
    .replace(/[。．.！!？?；;：:，,、\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return compact.length > TITLE_LIMIT ? `${compact.slice(0, TITLE_LIMIT - 1)}…` : compact;
}

/**
 * 根据第一句提问起标题。失败、被取消或者模型只回了空白时返回 undefined，调用方保留截断标题。
 * 只读环境变量里的模型配置，不改任何状态；调用方决定要不要写回 catalog.json。
 */
export async function generateSessionTitle(question: string, signal?: AbortSignal): Promise<string | undefined> {
  const text = question.replace(/\s+/g, ' ').trim().slice(0, QUESTION_LIMIT);
  if (!text) return undefined;

  const started = Date.now();
  try {
    const models = apiModels();
    const model = requireModel(currentTitleModelId(), 'XIAOHEI_TITLE_MODEL');
    const stream = models.streamSimple(
      model,
      {
        systemPrompt: titlePrompt,
        messages: [{ role: 'user', content: text, timestamp: started }],
      },
      // 不传 reasoning 时 pi-ai 会给 reasoning 模型带上 thinking: disabled，起名不需要想。
      { maxTokens: TITLE_MAX_TOKENS, ...(signal ? { signal } : {}) },
    );

    const message = await stream.result();
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      console.warn(`[title] 起名失败，保留原句标题：${message.errorMessage ?? message.stopReason}`);
      return undefined;
    }
    const raw = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join(' ');
    const title = cleanTitle(raw);
    console.log(
      `[title] model=${message.responseModel ?? message.model} total=${Date.now() - started}ms title=${title || '-'}`,
    );
    return title || undefined;
  } catch (error) {
    console.warn(`[title] 起名失败，保留原句标题：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
