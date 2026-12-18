import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadModelSettings } from '../../desktop/model-settings.ts';

let dir = '';
let file = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'model-settings-'));
  file = path.join(dir, 'model-settings.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function readJson(): Promise<Record<string, any>> {
  return JSON.parse(await readFile(file, 'utf8'));
}

describe('model settings key storage', () => {
  it('pushes the enabled model list to the Host so the phone picker can list them', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    const quick = store.hostEnv().XIAOHEI_QUICK_MODEL;
    await store.update({
      model: 'api/deepseek-v4-pro',
      enabledModels: ['api/deepseek-v4-pro', 'api/glm-5.4', quick],
    });

    const pushed = JSON.parse(store.hostEnv().XIAOHEI_ENABLED_MODELS) as string[];
    assert.deepEqual(pushed, ['api/deepseek-v4-pro', 'api/glm-5.4', quick]);
    // 当前会话模型总在里面，选择器才能显示选中项。
    assert.ok(pushed.includes(store.hostEnv().XIAOHEI_MODEL));
  });

  it('does not create the file when nothing has been saved', async () => {
    await loadModelSettings({ file, packaged: true });
    await assert.rejects(stat(file), { code: 'ENOENT' });
  });

  it('drops providers from removed model sources and keeps the api one', async () => {
    await writeFile(
      file,
      JSON.stringify({
        version: 2,
        providers: {
          legacy1: { baseUrl: 'https://old-gateway.example', apiKey: 'old-key' },
          legacy2: { apiKey: 'old-key-2' },
          api: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-keep-1234' },
        },
      }),
    );
    const store = await loadModelSettings({ file, packaged: true });
    assert.equal(store.hostEnv().XIAOHEI_API_KEY, 'sk-keep-1234');
    assert.equal(store.hostEnv().XIAOHEI_BASE_URL, 'https://api.deepseek.com');
    assert.deepEqual(store.view().providers.map((item) => item.id), ['api']);
  });

  it('ignores model refs from other sources', async () => {
    await writeFile(
      file,
      JSON.stringify({ version: 2, providers: {}, model: 'legacy/model-a', enabledModels: ['legacy/model-a', 'other/model-b'] }),
    );
    const store = await loadModelSettings({ file, packaged: true });
    assert.equal(store.view().model, 'api/auto/deepseek-v4.1-flash');
    assert.deepEqual(store.view().enabledModels, ['api/auto/deepseek-v4.1-flash', 'api/trae-cn/minimax-m4']);
  });

  it('saves a new key as plaintext readable only by the owner', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    const view = await store.update({ providers: { api: { apiKey: '  sk-new-key-9999  ' } } });

    assert.equal(view.providers.find((item) => item.id === 'api')?.apiKeyHint, '9999');
    assert.equal(store.hostEnv().XIAOHEI_API_KEY, 'sk-new-key-9999');
    const saved = await readJson();
    assert.equal(saved.version, 2);
    assert.equal(saved.providers.api.apiKey, 'sk-new-key-9999');
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    await store.update({ providers: { api: { apiKey: '' } } });
    assert.equal((await readJson()).providers.api.apiKey, undefined);
    assert.equal(store.hostEnv().XIAOHEI_API_KEY, '');
  });

  it('normalizes base urls: adds /v1 to a bare domain, keeps other paths, keeps the default when cleared', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    let view = await store.update({ providers: { api: { baseUrl: 'https://gateway.example.com' } } });
    assert.equal(view.providers.find((item) => item.id === 'api')?.baseUrl, 'https://gateway.example.com/v1');
    assert.equal(store.hostEnv().XIAOHEI_BASE_URL, 'https://gateway.example.com/v1');

    view = await store.update({ providers: { api: { baseUrl: 'https://gateway.example.com/api/v1/' } } });
    assert.equal(view.providers.find((item) => item.id === 'api')?.baseUrl, 'https://gateway.example.com/api/v1');

    await store.update({ providers: { api: { baseUrl: '' } } });
    assert.equal(store.hostEnv().XIAOHEI_BASE_URL, 'http://127.0.0.1:3425/v1');
  });
});
