// 回答风格：预设文案、存储格式和拼 prompt 的规则。不依赖 pi 和 Electron，三端都能直接引用。
// 风格只是 system prompt 末尾的一段话；空风格时整段 prompt 和以前逐字节一致，前缀缓存不白丢。

/** Agent Host 从环境变量取风格文案；桌面端由主进程按设置注入。 */
export const STYLE_ENV_KEY = 'XIAOHEI_STYLE';

/** 单条风格文案的字数上限。超了直接报错，不静默截断。 */
export const STYLE_TEXT_LIMIT = 1000;

/**
 * 预设文案写的是「怎么写」，不是「简洁」「专业」这类形容词——形容词对模型的约束很弱。
 * 只描述表达方式，不重复 base prompt 里的工作规则和语言要求。
 */
export const STYLE_PRESETS = {
  default: {
    name: '默认',
    hint: '通用回答方式，不加额外要求',
    prompt: '',
  },
  minimal: {
    name: '极简',
    hint: '先给结论，能一句话说清就不写第二句',
    prompt: [
      '- 先给结论，能一句话说清就只写这一句，能删的字都删掉。',
      '- 不复述问题、不铺垫、不寒暄，不用「好的/当然/让我来」开场。',
      '- 能不用列表就不用；必须罗列时一条一行，不加解释。',
      '- 代码、命令、路径保持原样；不补充没被问到的背景。',
      '- 不确定就直接说；需要展开时等用户追问。',
      '- 结尾不写总结段，不重复已经说过的内容。',
    ].join('\n'),
  },
  cute: {
    name: '可爱',
    hint: '软萌口语，语气轻松但不腻',
    prompt: [
      '- 语气软萌可爱，像跟朋友聊天，但别腻；每段最多 1 个 emoji，整个回复不超过 3 个。',
      '- 先给结论，能一句话说清就不写第二句；不用“好的/当然/让我来”开场。',
      '- 少用标题和列表，需要罗列时用很短的条目，一条一行。',
      '- 可以用「好耶」「搞定啦」「这里有个小坑」这类口语化表达。',
      '- 中文为主，代码、命令、专有名词保持原样；代码块和报错原文里不加 emoji。',
      '- 不确定就直说，不卖萌糊弄；技术判断要准，出错时温柔说清楚。',
      '- 结尾不写总结段，最多一句短短的可爱收尾。',
    ].join('\n'),
  },
  custom: {
    name: '自定义',
    hint: '自己写一段风格要求',
    prompt: '',
  },
} as const;

export type StylePresetId = keyof typeof STYLE_PRESETS;
export const STYLE_PRESET_IDS = Object.keys(STYLE_PRESETS) as StylePresetId[];

/** texts 只存改过的文案，键是预设 id；没改过的用预设自带的。 */
export type StyleSettings = {
  preset: StylePresetId;
  texts: Partial<Record<StylePresetId, string>>;
};

export const DEFAULT_STYLE: StyleSettings = { preset: 'default', texts: {} };

export function isStylePresetId(value: unknown): value is StylePresetId {
  return typeof value === 'string' && Object.hasOwn(STYLE_PRESETS, value);
}

/** 当前风格真正要拼进 prompt 的文案。默认和空的自定义返回空字符串。 */
export function styleTextFor(style: StyleSettings): string {
  return (style.texts[style.preset] ?? '').trim() || STYLE_PRESETS[style.preset].prompt;
}

/** 包一层从属关系：风格只改表达，不能盖掉工作方式、工具和确认规则。 */
export function styleBlockFor(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return [
    '回答风格（只影响措辞和语气，不改变工作方式、工具调用、确认规则和事实判断；和这些规则冲突时以它们为准）：',
    trimmed,
  ].join('\n');
}

/** Agent Host 每一问开始前读一次；格式不对当作没设置。传入 process.env，不在这里依赖 Node 类型。 */
export function styleTextFromEnv(env: Record<string, string | undefined>): string {
  return env[STYLE_ENV_KEY]?.trim() ?? '';
}

/** 保存时的严格校验：不合法直接抛中文错误。 */
export function validateStyleSettings(value: unknown): StyleSettings {
  const record = objectValue(value, '回答风格');
  const preset = record.preset;
  if (!isStylePresetId(preset)) throw new Error(`不认识的回答风格：${String(preset)}`);

  const texts: StyleSettings['texts'] = {};
  if (record.texts !== undefined) {
    for (const [id, raw] of Object.entries(objectValue(record.texts, '风格文案'))) {
      if (!isStylePresetId(id)) throw new Error(`不认识的回答风格：${id}`);
      if (id === 'default') throw new Error('默认风格不能改文案，想调整请选「自定义」');
      if (typeof raw !== 'string') throw new Error(`${STYLE_PRESETS[id].name}风格的文案必须是文本`);
      const text = raw.trim();
      if (text.length > STYLE_TEXT_LIMIT) {
        throw new Error(`${STYLE_PRESETS[id].name}风格的文案超过 ${STYLE_TEXT_LIMIT} 字（现在 ${text.length} 字）`);
      }
      if (text) texts[id] = text;
    }
  }
  if (preset === 'custom' && !texts.custom) throw new Error('自定义风格要写下风格要求');
  return { preset, texts };
}

/** 读盘时的宽松解析：坏字段丢掉，返回能用的设置，不让启动失败。 */
export function parseStyleSettings(value: unknown): StyleSettings {
  if (!isRecord(value)) return { preset: 'default', texts: {} };
  const preset = isStylePresetId(value.preset) ? value.preset : 'default';

  const texts: StyleSettings['texts'] = {};
  if (isRecord(value.texts)) {
    for (const [id, raw] of Object.entries(value.texts)) {
      if (!isStylePresetId(id) || id === 'default' || typeof raw !== 'string') continue;
      const text = raw.trim();
      if (text && text.length <= STYLE_TEXT_LIMIT) texts[id] = text;
    }
  }
  // 自定义没写内容时退回默认，免得设置页显示一个空的自定义还要求补全。
  if (preset === 'custom' && !texts.custom) return { preset: 'default', texts };
  return { preset, texts };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label}格式不对`);
  return value;
}
