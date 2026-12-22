import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadModelSettings } from '../../desktop/model-settings.ts';
import { MAGPIE_DEFAULT_BASE_URL, PRESET_IDS } from '../model-providers.ts';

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

function providerTable(store: Awaited<ReturnType<typeof loadModelSettings>>): Record<string, any> {
  return JSON.parse(store.hostEnv().XIAOHEI_PROVIDERS) as Record<string, any>;
}

describe('model settings v3 storage', () => {
  it('fresh settings seed the 9 presets and a Magpie custom source, without writing the file', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    const view = store.view();
    assert.deepEqual(view.providers.filter((p) => p.kind === 'preset').map((p) => p.id), [...PRESET_IDS]);
    const magpie = view.providers.find((p) => p.id === 'magpie');
    assert.equal(magpie?.kind, 'custom');
    assert.equal(magpie?.name, '本机 Magpie 网关');
    assert.equal(magpie?.configured, false);
    const table = providerTable(store);
    assert.equal(table.magpie.baseUrl, MAGPIE_DEFAULT_BASE_URL);
    assert.equal(table.magpie.apiKey, '');
    assert.equal(table.anthropic.api, 'anthropic-messages');
    assert.equal(table.openai.api, 'openai-responses');
    assert.equal(table.gemini.api, 'openai-completions');
    await assert.rejects(stat(file), { code: 'ENOENT' });
  });

  it('migrates v2 api provider into the seeded Magpie custom source and normalizes refs', async () => {
    await writeFile(
      file,
      JSON.stringify({
        version: 2,
        providers: {
          legacy1: { baseUrl: 'https://old-gateway.example', apiKey: 'old-key' },
          legacy2: { apiKey: 'old-key-2' },
          api: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-keep-1234' },
        },
        model: 'api/claude-opus-5.5',
        quickModel: 'claude-sonnet-5',
        enabledModels: ['api/claude-opus-5.5', 'api/claude-sonnet-5'],
        efforts: { 'api/claude-opus-5.5': 'max' },
        contextLimits: { 'api/claude-opus-5.5': 200_000 },
      }),
    );
    const store = await loadModelSettings({ file, packaged: true });
    const view = store.view();
    assert.equal(view.model, 'magpie/claude-opus-5.5');
    assert.equal(view.quickModel, 'magpie/claude-sonnet-5');
    assert.deepEqual(view.efforts['magpie/claude-opus-5.5'], 'max');
    assert.equal(view.contextLimits['magpie/claude-opus-5.5'], 200_000);
    const custom = view.providers.filter((p) => p.kind === 'custom');
    assert.deepEqual(custom.map((p) => p.id), ['magpie']);
    assert.equal(custom[0]?.baseUrl, 'https://api.deepseek.com/v1');
    assert.equal(custom[0]?.apiKeyHint, '1234');
    assert.equal(store.hostEnv().XIAOHEI_BASE_URL, 'https://api.deepseek.com/v1');
    assert.equal(store.hostEnv().XIAOHEI_API_KEY, 'sk-keep-1234');
    assert.equal(providerTable(store).magpie.apiKey, 'sk-keep-1234');

    // 真正写盘后是 v3 格式。
    await store.update({ maxTokens: 16000 });
    const saved = await readJson();
    assert.equal(saved.version, 3);
    assert.deepEqual(saved.customProviders.map((item: any) => item.id), ['magpie']);
    assert.equal(saved.providers.api, undefined);
  });

  it('ignores model refs from other sources', async () => {
    await writeFile(
      file,
      JSON.stringify({ version: 2, providers: {}, model: 'legacy/model-a', enabledModels: ['legacy/model-a', 'other/model-b'] }),
    );
    const store = await loadModelSettings({ file, packaged: true });
    assert.equal(store.view().model, 'magpie/auto/deepseek-v4.1-flash');
    assert.deepEqual(store.view().enabledModels, ['magpie/auto/deepseek-v4.1-flash', 'magpie/trae-cn/minimax-m4']);
  });

  it('saves a custom key as plaintext readable only by the owner', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    const view = await store.update({ providers: { magpie: { apiKey: '  magpie-new-9999  ' } } });
    const magpie = view.providers.find((item) => item.id === 'magpie');
    assert.equal(magpie?.apiKeyHint, '9999');
    assert.equal(magpie?.configured, true);
    assert.equal(providerTable(store).magpie.apiKey, 'magpie-new-9999');
    const saved = await readJson();
    assert.equal(saved.version, 3);
    assert.equal(saved.customProviders[0].apiKey, 'magpie-new-9999');
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const cleared = await store.update({ providers: { magpie: { apiKey: '' } } });
    assert.equal(cleared.providers.find((item) => item.id === 'magpie')?.configured, false);
    assert.equal(providerTable(store).magpie.apiKey, '');
    assert.equal(store.hostEnv().XIAOHEI_API_KEY, '');
  });

  it('normalizes preset urls by protocol: openai gets /v1, anthropic strips /v1, empty restores default', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    let view = await store.update({ providers: { deepseek: { baseUrl: 'https://gateway.example.com' } } });
    assert.equal(view.providers.find((item) => item.id === 'deepseek')?.baseUrl, 'https://gateway.example.com/v1');
    assert.equal(providerTable(store).deepseek.baseUrl, 'https://gateway.example.com/v1');

    view = await store.update({ providers: { anthropic: { baseUrl: 'https://relay.example.com/v1' } } });
    assert.equal(view.providers.find((item) => item.id === 'anthropic')?.baseUrl, 'https://relay.example.com');
    assert.equal(providerTable(store).anthropic.baseUrl, 'https://relay.example.com');

    view = await store.update({ providers: { deepseek: { baseUrl: '' } } });
    assert.equal(view.providers.find((item) => item.id === 'deepseek')?.baseUrl, 'https://api.deepseek.com/v1');
  });

  it('adds, edits, and removes custom providers with stable ids', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    let view = await store.update({ customProviders: { add: { name: '公司中转站', api: 'openai-completions' } } });
    const added = view.providers.find((item) => item.id === 'custom-1');
    assert.equal(added?.kind, 'custom');
    assert.equal(added?.name, '公司中转站');
    assert.equal(added?.configured, false);

    view = await store.update({
      providers: { 'custom-1': { baseUrl: 'https://relay.example.com', apiKey: 'sk-relay-1234', name: '我的中转', api: 'anthropic-messages' } },
    });
    const edited = view.providers.find((item) => item.id === 'custom-1');
    // 改协议成 Anthropic 时，已有地址按新协议规整（去掉 /v1）；填的是裸域名时不再补 /v1。
    assert.equal(edited?.baseUrl, 'https://relay.example.com');
    assert.equal(edited?.api, 'anthropic-messages');
    assert.equal(edited?.name, '我的中转');
    assert.equal(edited?.configured, true);
    const table = providerTable(store);
    assert.equal(table['custom-1'].api, 'anthropic-messages');
    assert.equal(table['custom-1'].baseUrl, 'https://relay.example.com');
    assert.equal(table['custom-1'].apiKey, 'sk-relay-1234');

    // 删掉 custom-1 后，再加一条用的是下一个编号，不复用。
    view = await store.update({ customProviders: { remove: 'custom-1' } });
    assert.equal(view.providers.some((item) => item.id === 'custom-1'), false);
    view = await store.update({ customProviders: { add: { name: '第二条' } } });
    assert.ok(view.providers.some((item) => item.id === 'custom-2'));
  });

  it('deleting a custom source unchecks its models and falls back to the first remaining enabled model', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    await store.update({ customProviders: { add: { name: '中转', api: 'openai-completions' } } });
    await store.update({ providers: { 'custom-1': { baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' } } });
    await store.update({
      model: 'custom-1/gpt-6.2-sol',
      quickModel: 'custom-1/gpt-6.2-sol',
      enabledModels: ['magpie/auto/deepseek-v4.1-flash', 'custom-1/gpt-6.2-sol'],
      contextLimits: { 'custom-1/gpt-6.2-sol': 200_000 },
    });
    const view = await store.update({ customProviders: { remove: 'custom-1' } });
    assert.equal(view.model, 'magpie/auto/deepseek-v4.1-flash');
    assert.equal(view.quickModel, 'magpie/auto/deepseek-v4.1-flash');
    assert.equal(view.enabledModels.includes('custom-1/gpt-6.2-sol'), false);
    assert.equal(view.contextLimits['custom-1/gpt-6.2-sol'], undefined);
    assert.equal(providerTable(store)['custom-1'], undefined);
  });

  it('refuses to delete the last enabled model source', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    await store.update({ customProviders: { add: { name: '中转' } } });
    await store.update({ providers: { 'custom-1': { baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' } } });
    await store.update({
      model: 'custom-1/gpt-6.2-sol',
      quickModel: 'custom-1/gpt-6.2-sol',
      enabledModels: ['custom-1/gpt-6.2-sol'],
    });
    await assert.rejects(store.update({ customProviders: { remove: 'custom-1' } }), /至少保留一个勾选模型/);
  });

  it('rejects renaming or re-typing a built-in preset', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    await assert.rejects(store.update({ providers: { deepseek: { name: 'x' } } }), /内置预设/);
    await assert.rejects(store.update({ providers: { deepseek: { api: 'anthropic-messages' } } }), /内置预设/);
  });

  it('falls back to legacy env vars for the Magpie connection only in dev mode', async () => {
    const env = { XIAOHEI_BASE_URL: 'https://env-magpie.example/v1', XIAOHEI_API_KEY: 'env-key-1234' };
    const dev = await loadModelSettings({ file, packaged: false, fallbackEnv: env });
    const magpie = dev.view().providers.find((item) => item.id === 'magpie');
    assert.equal(magpie?.baseUrl, 'https://env-magpie.example/v1');
    assert.equal(magpie?.apiKeySource, 'env');
    assert.equal(magpie?.apiKeyHint, '1234');
    assert.equal(providerTable(dev).magpie.apiKey, 'env-key-1234');
    assert.equal(dev.hostEnv().XIAOHEI_BASE_URL, 'https://env-magpie.example/v1');

    const packaged = await loadModelSettings({ file: `${file}.packaged`, packaged: true, fallbackEnv: env });
    const packagedMagpie = packaged.view().providers.find((item) => item.id === 'magpie');
    assert.equal(packagedMagpie?.baseUrl, MAGPIE_DEFAULT_BASE_URL);
    assert.equal(packagedMagpie?.apiKeySource, 'none');
  });

  it('pushes the enabled model list to the Host so the phone picker can list them', async () => {
    const store = await loadModelSettings({ file, packaged: true });
    const quick = store.hostEnv().XIAOHEI_QUICK_MODEL;
    await store.update({
      model: 'glm/glm-5.4',
      enabledModels: ['glm/glm-5.4', 'deepseek/deepseek-v4.1-flash', quick],
    });
    const pushed = JSON.parse(store.hostEnv().XIAOHEI_ENABLED_MODELS) as string[];
    assert.deepEqual(pushed, ['glm/glm-5.4', 'deepseek/deepseek-v4.1-flash', quick]);
    assert.ok(pushed.includes(store.hostEnv().XIAOHEI_MODEL));
  });
});
