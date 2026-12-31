import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { claudeModels, codexModels, commanderModelOptions, xiaoheiModels } from './commander-models.ts';
import { DEFAULT_DISPATCH_MODELS } from './commander-squad.ts';

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-commander-models-'));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe('派单模型的候选目录（commander-models）', () => {
  it('codex：读 ~/.codex/model_catalog.json 的 id，跳过 hidden；读不到就给默认 auto', () =>
    withDir(async (dataDir) => {
      await mkdir(path.join(dataDir, '.codex'), { recursive: true });
      await writeFile(
        path.join(dataDir, '.codex', 'model_catalog.json'),
        JSON.stringify({
          models: [
            { id: 'auto(free)[1M]', display_name: 'Auto(free) (1M)', hidden: false },
            { id: 'MiniMax-M3[1M]', hidden: false },
            { id: 'hidden-one', hidden: true },
            { id: 'MiniMax-M3[1M]' },
            { display_name: '没 id 的坏数据' },
          ],
        }),
        'utf8',
      );
      assert.deepEqual(await codexModels({ HOME: dataDir }), ['auto(free)[1M]', 'MiniMax-M3[1M]']);
      // 没这个文件：回落默认 auto
      assert.deepEqual(await codexModels({ HOME: path.join(dataDir, 'nobody') }), [DEFAULT_DISPATCH_MODELS.codex]);
      // 坏 JSON 也一样
      await writeFile(path.join(dataDir, '.codex', 'model_catalog.json'), '{ 不是 JSON', 'utf8');
      assert.deepEqual(await codexModels({ HOME: dataDir }), [DEFAULT_DISPATCH_MODELS.codex]);
    }));

  it('小黑：用应用里勾选的模型（XIAOHEI_ENABLED_MODELS），没设就按默认勾选', () => {
    const picked = xiaoheiModels({
      XIAOHEI_ENABLED_MODELS: JSON.stringify(['magpie/auto/deepseek-v4.1-flash', 'magpie/trae-cn/minimax-m4', '不是合法 ref']),
      XIAOHEI_MODEL: 'magpie/auto/deepseek-v4.1-flash',
    });
    assert.deepEqual(picked, ['magpie/auto/deepseek-v4.1-flash', 'magpie/trae-cn/minimax-m4']);
    const fallback = xiaoheiModels({ XIAOHEI_MODEL: 'magpie/auto/deepseek-v4.1-flash' });
    assert.ok(fallback.includes('magpie/auto/deepseek-v4.1-flash'));
  });

  it('claude：没有可列的模型目录，就用默认的 1M auto', () => {
    assert.deepEqual(claudeModels(), [DEFAULT_DISPATCH_MODELS.claude]);
  });

  it('commanderModelOptions 一次给全三类，每类都能选到默认 auto', () =>
    withDir(async (dataDir) => {
      const options = await commanderModelOptions(
        { HOME: dataDir, XIAOHEI_MODEL: 'magpie/auto/deepseek-v4.1-flash', XIAOHEI_ENABLED_MODELS: JSON.stringify(['magpie/auto/deepseek-v4.1-flash']) },
        { fresh: true },
      );
      assert.deepEqual(Object.keys(options).sort(), ['claude', 'codex', 'xiaohei']);
      assert.ok(options.xiaohei.includes(DEFAULT_DISPATCH_MODELS.xiaohei));
      assert.deepEqual(options.codex, [DEFAULT_DISPATCH_MODELS.codex]);
      assert.deepEqual(options.claude, [DEFAULT_DISPATCH_MODELS.claude]);
    }));
});
