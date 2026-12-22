// 供应商预设、来源表解析和三种协议的模型定义：设置里配的协议要真的传到 pi-ai 的模型上。
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { DEFAULT_MODEL_ID, normalizeModelRef, parseModelRef } from './model-config.ts';
import {
  PROVIDER_PRESETS,
  apiLabel,
  catalogFormatFor,
  isConnectionUsable,
  normalizeProviderId,
  providersFromEnv,
} from './model-providers.ts';
import { requireModel } from './provider.ts';

const savedEnv = process.env.XIAOHEI_PROVIDERS;

afterEach(() => {
  if (savedEnv === undefined) delete process.env.XIAOHEI_PROVIDERS;
  else process.env.XIAOHEI_PROVIDERS = savedEnv;
});

function setProviders(table: Record<string, unknown>): void {
  process.env.XIAOHEI_PROVIDERS = JSON.stringify(table);
}

describe('provider presets and env table', () => {
  it('ships the 9 vendor presets with the agreed protocols', () => {
    assert.deepEqual(PROVIDER_PRESETS.map((p) => p.id), ['anthropic', 'openai', 'deepseek', 'glm', 'kimi', 'qwen', 'gemini', 'minimax', 'hunyuan']);
    const byId = Object.fromEntries(PROVIDER_PRESETS.map((p) => [p.id, p]));
    assert.equal(byId.anthropic.api, 'anthropic-messages');
    assert.equal(byId.openai.api, 'openai-responses');
    assert.equal(byId.deepseek.api, 'openai-completions');
    assert.equal(byId.gemini.catalog, 'google');
    assert.equal(catalogFormatFor('anthropic-messages'), 'anthropic');
    assert.equal(catalogFormatFor('openai-completions'), 'openai');
    assert.equal(apiLabel('openai-responses'), 'OpenAI Responses');
  });

  it('normalizes the legacy api alias and recognizes custom / reserved ids only', () => {
    assert.equal(normalizeProviderId('api'), 'magpie');
    assert.equal(normalizeProviderId('custom-1'), 'custom-1');
    assert.equal(normalizeProviderId('magpie'), 'magpie');
    assert.equal(normalizeProviderId('gemini'), 'gemini');
    assert.equal(normalizeProviderId('custom-0'), undefined);
    assert.equal(normalizeProviderId('legacy'), undefined);
    assert.deepEqual(parseModelRef('api/auto/deepseek-v4.1-flash'), { provider: 'magpie', id: 'auto/deepseek-v4.1-flash' });
    assert.equal(normalizeModelRef(DEFAULT_MODEL_ID), 'magpie/auto/deepseek-v4.1-flash');
  });

  it('parses XIAOHEI_PROVIDERS JSON and falls back to legacy env vars for magpie', () => {
    const parsed = providersFromEnv({
      XIAOHEI_PROVIDERS: JSON.stringify({
        anthropic: { api: 'anthropic-messages', name: 'Claude', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-1' },
        'custom-1': { api: 'openai-completions', name: '公司中转', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-r' },
        legacy: { api: 'openai-completions', name: 'drop', baseUrl: 'x', apiKey: 'x' },
      }),
    });
    assert.deepEqual(Object.keys(parsed).sort(), ['anthropic', 'custom-1']);
    assert.equal(parsed.anthropic.api, 'anthropic-messages');
    assert.equal(parsed['custom-1'].name, '公司中转');
    assert.equal(isConnectionUsable(parsed.anthropic), true);
    assert.equal(isConnectionUsable({ baseUrl: 'x', apiKey: '' }), false);

    const legacy = providersFromEnv({ XIAOHEI_BASE_URL: 'http://127.0.0.1:3425/v1', XIAOHEI_API_KEY: 'magpie-xiaohei' });
    assert.deepEqual(Object.keys(legacy), ['magpie']);
    assert.equal(legacy.magpie.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.deepEqual(providersFromEnv({ XIAOHEI_PROVIDERS: '{bad json' }), {});
  });
});

describe('requireModel protocol selection', () => {
  it('builds Anthropic Messages models with the provider baseUrl and no openai compat', () => {
    setProviders({
      anthropic: { api: 'anthropic-messages', name: 'Claude', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-1' },
    });
    const model = requireModel('anthropic/claude-opus-5-5', 'XIAOHEI_MODEL');
    assert.equal(model.api, 'anthropic-messages');
    assert.equal(model.provider, 'anthropic');
    assert.equal(model.baseUrl, 'https://api.anthropic.com');
    assert.equal(model.compat, undefined);
    assert.equal(model.reasoning, true);
  });

  it('builds OpenAI Responses models for the OpenAI preset', () => {
    setProviders({
      openai: { api: 'openai-responses', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-openai-1' },
    });
    const model = requireModel('openai/gpt-6.2-sol', 'XIAOHEI_MODEL');
    assert.equal(model.api, 'openai-responses');
    assert.equal(model.compat, undefined);
  });

  it('keeps DeepSeek thinking compat on the DeepSeek preset even through a relay baseUrl', () => {
    setProviders({
      deepseek: { api: 'openai-completions', name: 'DeepSeek', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-ds-1' },
    });
    const model = requireModel('deepseek/deepseek-v4.1-flash', 'XIAOHEI_MODEL');
    assert.equal(model.api, 'openai-completions');
    assert.equal((model.compat as { thinkingFormat?: string } | undefined)?.thinkingFormat, 'deepseek');
  });

  it('reports which provider is missing its key or address', () => {
    setProviders({
      anthropic: { api: 'anthropic-messages', name: 'Claude', baseUrl: 'https://api.anthropic.com', apiKey: '' },
      'custom-1': { api: 'openai-completions', name: '公司中转', baseUrl: '', apiKey: 'sk-1' },
    });
    assert.throws(() => requireModel('anthropic/claude-opus-5-5', 'XIAOHEI_MODEL'), /缺少 Claude 的 API Key/);
    assert.throws(() => requireModel('custom-1/gpt-6.2-sol', 'XIAOHEI_MODEL'), /缺少 公司中转 的地址/);
    assert.throws(() => requireModel('custom-9/gpt-6.2-sol', 'XIAOHEI_MODEL'), /缺少模型来源/);
    assert.throws(() => requireModel('legacy/model-a', 'XIAOHEI_MODEL'), /格式不对/);
  });
});
