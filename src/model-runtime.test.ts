// 模型跟会话走之后，思考强度不能再看「当前默认模型」那一个档位，要按会话模型查表；
// 上下文窗口按会话模型在 /v1/models 里的 id 后缀取。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DEFAULT_CONTEXT_WINDOW } from './model-config.ts';
import { COMMANDER_CONTEXT_WINDOW, chatModel, compactionReserve, contextWindowFor, effortForSession, windowsReady } from './model-runtime.ts';
import { requireModel } from './provider.ts';

const OPUS = 'api/claude-opus-5.5';
const DEEPSEEK = 'api/deepseek-flash';
const GLM = 'api/glm-5.4';

type TestEnvKey = 'XIAOHEI_EFFORT' | 'XIAOHEI_EFFORTS' | 'XIAOHEI_CONTEXT_LIMIT' | 'XIAOHEI_CONTEXT_LIMITS';

function withEnv(env: Partial<Record<TestEnvKey, string>>, check: () => void): void {
  const keys: TestEnvKey[] = ['XIAOHEI_EFFORT', 'XIAOHEI_EFFORTS', 'XIAOHEI_CONTEXT_LIMIT', 'XIAOHEI_CONTEXT_LIMITS'];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) {
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    check();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('effortForSession', () => {
  it('取这个会话模型自己记住的档位', () =>
    withEnv({ XIAOHEI_EFFORT: 'low', XIAOHEI_EFFORTS: JSON.stringify({ [OPUS]: 'xhigh' }) }, () => {
      assert.equal(effortForSession(OPUS), 'xhigh');
    }));

  it('表里没有这个模型时用它的默认档，不串用默认模型的档位', () =>
    withEnv({ XIAOHEI_EFFORT: 'low', XIAOHEI_EFFORTS: JSON.stringify({ [DEEPSEEK]: 'low' }) }, () => {
      // Opus 的默认档是 high；low 是当时默认模型（deepseek）的档位。
      assert.equal(effortForSession(OPUS), 'high');
    }));

  it('这个模型不支持的档位折回默认档', () =>
    withEnv({ XIAOHEI_EFFORTS: JSON.stringify({ [DEEPSEEK]: 'xhigh' }) }, () => {
      assert.equal(effortForSession(DEEPSEEK), 'high');
    }));

  it('没有整表时退回旧逻辑，仍然认 XIAOHEI_EFFORT', () =>
    withEnv({ XIAOHEI_EFFORT: 'max' }, () => {
      assert.equal(effortForSession(OPUS), 'max');
    }));

  it('整表是坏 JSON 时不报错，退回旧逻辑', () =>
    withEnv({ XIAOHEI_EFFORT: 'medium', XIAOHEI_EFFORTS: '{不是 json' }, () => {
      assert.equal(effortForSession(OPUS), 'medium');
    }));
});

describe('contextWindowFor', () => {
  const realFetch = globalThis.fetch;
  const savedEnv = { url: process.env.XIAOHEI_BASE_URL, key: process.env.XIAOHEI_API_KEY };
  let seq = 0;

  /** 每个用例换一个地址：窗口按「地址 + key」缓存，换了地址就当没拉过。 */
  function useGateway(reply: () => Promise<Response>): { calls: () => number } {
    let calls = 0;
    process.env.XIAOHEI_BASE_URL = `https://gateway-${++seq}.test`;
    process.env.XIAOHEI_API_KEY = 'test-key';
    globalThis.fetch = (async () => {
      calls++;
      return reply();
    }) as typeof fetch;
    return { calls: () => calls };
  }

  const models = (ids: string[]) => async () => Response.json({ data: ids.map((id) => ({ id })) });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [env, value] of [['XIAOHEI_BASE_URL', savedEnv.url], ['XIAOHEI_API_KEY', savedEnv.key]] as const) {
      if (value === undefined) delete process.env[env];
      else process.env[env] = value;
    }
  });

  it('id 标了 [1M] 的按 100 万，DeepSeek 按 100 万，没标的按默认', async () => {
    useGateway(models(['claude-opus-5.5[1M]', 'deepseek-flash', 'glm-5.4']));
    await windowsReady(OPUS);
    assert.equal(contextWindowFor(OPUS), 1_000_000);
    assert.equal(contextWindowFor(DEEPSEEK), 1_000_000);
    assert.equal(contextWindowFor(GLM), DEFAULT_CONTEXT_WINDOW);
  });

  it('还没拉过列表时按默认，不阻塞', () => {
    useGateway(models(['claude-opus-5.5[1M]']));
    assert.equal(contextWindowFor(OPUS), DEFAULT_CONTEXT_WINDOW);
  });

  it('同时等的共用一次请求，拉成功后不再拉', async () => {
    const gateway = useGateway(models(['claude-opus-5.5[1M]']));
    await Promise.all([windowsReady(OPUS), windowsReady(DEEPSEEK)]);
    assert.equal(gateway.calls(), 1);
    await windowsReady(OPUS);
    assert.equal(gateway.calls(), 1);
  });

  it('换了地址就当没拉过，旧地址的标注不再用', async () => {
    useGateway(models(['claude-opus-5.5[1M]']));
    await windowsReady(OPUS);
    useGateway(models(['claude-opus-5.5']));
    assert.equal(contextWindowFor(OPUS), DEFAULT_CONTEXT_WINDOW);
    await windowsReady(OPUS);
    assert.equal(contextWindowFor(OPUS), DEFAULT_CONTEXT_WINDOW);
  });

  it('拉失败按默认，不报错，一分钟内不为窗口重拉', async () => {
    const gateway = useGateway(async () => new Response('bad gateway', { status: 502 }));
    await windowsReady(OPUS);
    assert.equal(contextWindowFor(OPUS), DEFAULT_CONTEXT_WINDOW);
    await windowsReady(OPUS);
    assert.equal(gateway.calls(), 1);
  });
  it('设置里的上下文上限比模型窗口小就按上限（压缩和进度条都跟着它）', async () => {
    useGateway(models(['claude-opus-5.5[1M]']));
    await windowsReady(OPUS);
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '200000' }, () => {
      assert.equal(contextWindowFor(OPUS), 200_000);
    });
  });

  it('上限比模型窗口大时仍按模型窗口，不会把窗口撑大', async () => {
    useGateway(models(['glm-5.4']));
    await windowsReady(GLM);
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '1000000' }, () => {
      assert.equal(contextWindowFor(GLM), DEFAULT_CONTEXT_WINDOW);
    });
  });

  it('上限写 0 或写坏了都当不设上限', async () => {
    useGateway(models(['claude-opus-5.5[1M]']));
    await windowsReady(OPUS);
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '0' }, () => assert.equal(contextWindowFor(OPUS), 1_000_000));
    withEnv({ XIAOHEI_CONTEXT_LIMIT: 'abc' }, () => assert.equal(contextWindowFor(OPUS), 1_000_000));
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '100' }, () => assert.equal(contextWindowFor(OPUS), 1_000_000));
  });

  it('按模型记的上限：表里有这个模型就用表的，不看全局兜底', async () => {
    useGateway(models(['claude-opus-5.5[1M]', 'glm-5.4']));
    await windowsReady(OPUS);
    const table = JSON.stringify({ [OPUS]: 270_000, [GLM]: 128_000 });
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '500000', XIAOHEI_CONTEXT_LIMITS: table }, () => {
      assert.equal(contextWindowFor(OPUS), 270_000);
      assert.equal(contextWindowFor(GLM), 128_000);
    });
  });

  it('表里没这个模型、JSON 坏了、值不合法都退回全局兜底', async () => {
    useGateway(models(['claude-opus-5.5[1M]']));
    await windowsReady(OPUS);
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '500000', XIAOHEI_CONTEXT_LIMITS: JSON.stringify({ [DEEPSEEK]: 128_000 }) }, () =>
      assert.equal(contextWindowFor(OPUS), 500_000),
    );
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '500000', XIAOHEI_CONTEXT_LIMITS: '{不是 json' }, () =>
      assert.equal(contextWindowFor(OPUS), 500_000),
    );
    withEnv({ XIAOHEI_CONTEXT_LIMITS: JSON.stringify({ [OPUS]: 100 }) }, () =>
      assert.equal(contextWindowFor(OPUS), 1_000_000),
    );
    withEnv({ XIAOHEI_CONTEXT_LIMITS: JSON.stringify({ [OPUS]: 0 }) }, () =>
      assert.equal(contextWindowFor(OPUS), 1_000_000),
    );
  });

  it('接口给的 context_window / max_output_tokens 优先于按名字猜，并收口这个模型的 max_tokens', async () => {
    const MINIMAX = 'api/trae-cn/minimax-m4';
    useGateway(async () =>
      Response.json({ data: [{ id: 'trae-cn/minimax-m4', context_window: 116_000, max_output_tokens: 16_000 }] }),
    );
    await windowsReady(MINIMAX);
    assert.equal(contextWindowFor(MINIMAX), 116_000);
    const saved = process.env.XIAOHEI_MAX_TOKENS;
    process.env.XIAOHEI_MAX_TOKENS = '32000';
    try {
      // 设置里还是默认的 32000，但模型自己的上限只有 16000：按 16000 发。
      assert.equal(requireModel(MINIMAX, 'XIAOHEI_MODEL').maxTokens, 16_000);
    } finally {
      if (saved === undefined) delete process.env.XIAOHEI_MAX_TOKENS;
      else process.env.XIAOHEI_MAX_TOKENS = saved;
    }
  });

  it('指挥官会话的窗口单独压到 300K（自动压缩阈值约 27 万），全局窗口不动', async () => {
    useGateway(models(['claude-opus-5.5[1M]', 'deepseek-flash']));
    await windowsReady(OPUS);
    assert.equal(contextWindowFor(OPUS), 1_000_000);
    assert.equal(contextWindowFor(OPUS, { commander: true }), COMMANDER_CONTEXT_WINDOW);
    assert.equal(contextWindowFor(OPUS), 1_000_000, '普通会话仍是模型窗口');
    // 300K 窗口下预留 32K 的 max_tokens，压缩阈值是 268K（约 27 万）。
    assert.equal(COMMANDER_CONTEXT_WINDOW - compactionReserve(32_000, COMMANDER_CONTEXT_WINDOW), 268_000);
  });

  it('指挥官窗口不超过模型本身或用户设的上限，也不把默认窗口悄悄放大', async () => {
    useGateway(models(['claude-opus-5.5[1M]', 'deepseek-flash']));
    await windowsReady(OPUS);
    assert.equal(contextWindowFor(GLM, { commander: true }), DEFAULT_CONTEXT_WINDOW);
    withEnv({ XIAOHEI_CONTEXT_LIMIT: '200000' }, () => {
      assert.equal(contextWindowFor(OPUS, { commander: true }), 200_000);
    });
  });

  it('chatModel 给指挥官会话传 300K 的 model.contextWindow，普通会话和注册表不受影响', async () => {
    useGateway(models(['claude-opus-5.5[1M]']));
    const dir = await mkdtemp(path.join(tmpdir(), 'xh-model-'));
    try {
      assert.equal((await chatModel(dir, OPUS)).model.contextWindow, 1_000_000);
      assert.equal((await chatModel(dir, OPUS, { commander: true })).model.contextWindow, COMMANDER_CONTEXT_WINDOW);
      assert.equal((await chatModel(dir, OPUS)).model.contextWindow, 1_000_000, '普通会话仍是模型窗口');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('compactionReserve', () => {
  it('max_tokens 比 pi 默认预留大时按 max_tokens，否则用默认预留', () => {
    assert.equal(compactionReserve(32000), 32000);
    assert.equal(compactionReserve(1024), 16384);
    assert.equal(compactionReserve(undefined), 16384);
  });

  it('窗口很小时预留最多占一半，不会把整个窗口吃掉', () => {
    assert.equal(compactionReserve(32000, 200_000), 32000);
    assert.equal(compactionReserve(128000, 50_000), 25_000);
  });
});
