import type { KeyboardEvent } from 'react';
import type { ProviderCatalogView, ProviderSettingsView } from '../../../src/desktop/protocol.ts';
import { apiLabel, isPresetId, type ProviderApi } from '../../../src/model-providers.ts';
import { Icon } from './Icon.tsx';
import { ProviderLogo } from './ProviderLogo.tsx';

export type ProviderDraft = { name: string; api: ProviderApi; baseUrl: string; apiKey: string };

type ProviderSettingsProps = {
  provider: ProviderSettingsView;
  draft: ProviderDraft;
  /** 这个来源最近一次拉模型列表的结果（由 ModelSettings 从共享的 catalog 里取）。 */
  catalog?: ProviderCatalogView;
  catalogLoading: boolean;
  saving: boolean;
  onChange(field: keyof ProviderDraft, value: string): void;
  /** 输入框失焦或回车时保存，填到一半不存；reveal 为 true 时保存后把「可用模型」滚到眼前。 */
  onCommit(reveal?: boolean): void;
  /** 清除设置里保存的 key。 */
  onClear(): void;
  /** 恢复内置预设的默认地址（清空保存的覆盖）。 */
  onResetBase(): void;
  /** 删除自定义来源（内置预设不能删）。 */
  onDelete?(): void;
};

const CUSTOM_API_OPTIONS: { id: ProviderApi; label: string }[] = [
  { id: 'openai-completions', label: 'OpenAI 兼容（/chat/completions）' },
  { id: 'openai-responses', label: 'OpenAI Responses（/responses）' },
  { id: 'anthropic-messages', label: 'Anthropic Messages（/v1/messages）' },
];

const CUSTOM_API_HINTS: Record<ProviderApi, string> = {
  'openai-completions': '调 /chat/completions。绝大多数中转、vLLM、Ollama 都用这个；地址一般以 /v1 结尾，只填域名会自动补上 /v1。',
  'openai-responses': '调 /responses。OpenAI 官方的新接口，个别中转不支持；地址一般以 /v1 结尾，只填域名会自动补上 /v1。',
  'anthropic-messages': '调 /v1/messages。Claude 官方或 Anthropic 兼容中转；地址只填域名、不带 /v1，SDK 自己拼 /v1/messages。',
};

/** 当前选中的模型来源：API Key、地址，自定义来源还能改名称和接口类型。 */
export function ProviderSettings({
  provider,
  draft,
  catalog,
  catalogLoading,
  saving,
  onChange,
  onCommit,
  onClear,
  onResetBase,
  onDelete,
}: ProviderSettingsProps) {
  const isCustom = provider.kind === 'custom';
  const baseChanged = !isCustom && draft.baseUrl.trim() !== provider.defaultBaseUrl;
  const status = providerStatus(provider, catalog, catalogLoading);
  const customHint = CUSTOM_API_HINTS[draft.api] ?? '';

  return (
    <div className="settings-card provider-card">
      <div className="provider-detail-head">
        <div className="detail-ident">
          <ProviderLogo id={provider.id} kind={provider.kind} size="lg" />
          <div>
            <div className="detail-name-row">
              <strong>{isCustom ? draft.name.trim() || provider.name : provider.name}</strong>
              <span className="api-pill">{apiLabel(isCustom ? draft.api : provider.api)}</span>
            </div>
            <div className="detail-note">{detailNote(provider)}</div>
          </div>
        </div>
        {isCustom && onDelete ? (
          <button type="button" className="provider-delete" onClick={onDelete} disabled={saving}>
            <Icon name="trash" />
            删除来源
          </button>
        ) : null}
      </div>

      {isCustom ? (
        <>
          <div className="settings-row is-stacked is-field">
            <div className="field-label-row">
              <span className="settings-text">
                <strong>名称</strong>
                <span>只是显示名；来源 id 固定是 {provider.id}，改名不影响已经保存的模型引用。</span>
              </span>
            </div>
            <input
              className="settings-input is-text"
              type="text"
              maxLength={40}
              spellCheck={false}
              value={draft.name}
              placeholder="给这个来源起个名字"
              aria-label="自定义来源名称"
              onChange={(event) => onChange('name', event.target.value)}
              onBlur={() => onCommit(false)}
              onKeyDown={blurOnEnter}
            />
          </div>
          <div className="settings-row is-stacked is-field">
            <div className="field-label-row">
              <span className="settings-text">
                <strong>接口类型</strong>
                <span>{customHint}</span>
              </span>
            </div>
            <select
              className="settings-select"
              value={draft.api}
              aria-label="接口类型"
              onChange={(event) => onChange('api', event.target.value as ProviderApi)}
              onBlur={() => onCommit(false)}
            >
              {CUSTOM_API_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </div>
        </>
      ) : null}

      <div className="settings-row is-stacked is-field">
        <div className="field-label-row">
          <span className="settings-text">
            <strong>API Key</strong>
            <span>{keyHint(provider)}</span>
          </span>
          {provider.consoleUrl ? (
            <a className="subtle-link" href={provider.consoleUrl} target="_blank" rel="noreferrer noopener">
              获取 Key
              <Icon name="external" />
            </a>
          ) : null}
        </div>
        <span className="settings-field-row">
          <input
            className="settings-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={draft.apiKey}
            placeholder={provider.apiKeySource !== 'none' ? '留空表示不修改' : provider.keyPlaceholder}
            onChange={(event) => onChange('apiKey', event.target.value)}
            onBlur={() => onCommit(true)}
            onKeyDown={blurOnEnter}
          />
          {provider.apiKeySource === 'settings' ? (
            <button
              type="button"
              className="settings-button is-quiet"
              disabled={saving}
              onClick={() => {
                if (window.confirm(`清除保存的 ${provider.name} API Key？清除后这个来源的模型都用不了，直到重新填写。`)) {
                  onClear();
                }
              }}
            >
              清除
            </button>
          ) : null}
        </span>
      </div>

      <div className="settings-row is-stacked is-field">
        <div className="field-label-row">
          <span className="settings-text">
            <strong>地址</strong>
            <span>{baseHint(provider, draft.api)}</span>
          </span>
          {baseChanged ? (
            <button type="button" className="subtle-link" onClick={onResetBase}>
              恢复默认
            </button>
          ) : null}
        </div>
        <input
          className="settings-input"
          type="url"
          spellCheck={false}
          value={draft.baseUrl}
          placeholder={basePlaceholder(provider, draft.api)}
          onChange={(event) => onChange('baseUrl', event.target.value)}
          onBlur={() => onCommit(true)}
          onKeyDown={blurOnEnter}
        />
      </div>

      <div className={`provider-detail-foot ${status.cls}`}>
        <span className="foot-status">
          <span className="status-dot" />
          <span>{status.text}</span>
        </span>
      </div>
    </div>
  );
}

function providerStatus(
  provider: ProviderSettingsView,
  catalog: ProviderCatalogView | undefined,
  loading: boolean,
): { cls: string; text: string } {
  if (!provider.configured) return { cls: 'is-idle', text: '还没有配置，填好 Key 和地址后会自动拉取模型列表。' };
  if (loading && !catalog) return { cls: 'is-testing', text: '正在拉取模型列表…' };
  if (catalog?.error) return { cls: 'is-err', text: catalog.error };
  if (catalog?.configured) return { cls: 'is-ok', text: `已连接，拉到 ${catalog.models.length} 个模型` };
  return { cls: 'is-ok', text: '已配置；点下面的「刷新」拉取模型列表。' };
}

function detailNote(provider: ProviderSettingsView): string {
  if (provider.kind === 'custom') {
    const prefix = provider.note ? `${provider.note} ` : '';
    return `${prefix}模型引用前缀固定是 ${provider.id}/；名称和接口类型随时可改，引用不变。`;
  }
  return provider.note ?? '';
}

function keyHint(provider: ProviderSettingsView): string {
  switch (provider.apiKeySource) {
    case 'settings':
      return `已保存，末四位 ${provider.apiKeyHint}。填写新的 key 会替换它。`;
    case 'env':
      return `当前用的是环境变量里的 key（末四位 ${provider.apiKeyHint}，仅开发模式）。在这里填写后以设置为准。`;
    case 'none':
      if (provider.id === 'magpie') return '还没有填写。本机网关任意 Key 都收，例如 magpie-xiaohei。';
      return '还没有填写。';
  }
}

function baseHint(provider: ProviderSettingsView, api: ProviderApi): string {
  if (provider.kind === 'custom') return CUSTOM_API_HINTS[api] ?? '';
  if (provider.api === 'anthropic-messages') {
    return `Anthropic SDK 的 baseURL：只填域名、不带 /v1，SDK 自己拼 /v1/messages。清空后恢复默认地址 ${provider.defaultBaseUrl}。`;
  }
  return `OpenAI SDK 的 baseURL，一般以 /v1 结尾；只填域名会自动补上 /v1。清空后恢复默认地址 ${provider.defaultBaseUrl}。`;
}

function basePlaceholder(provider: ProviderSettingsView, api: ProviderApi): string {
  if (provider.kind === 'preset') return provider.defaultBaseUrl;
  return api === 'anthropic-messages' ? 'https://api.example.com' : 'https://api.example.com/v1';
}

/** 回车等于填完：移走焦点，由 onBlur 保存。 */
function blurOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur();
}
