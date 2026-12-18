import type { KeyboardEvent } from 'react';
import type { ProviderSettingsView } from '../../../src/desktop/protocol.ts';
import type { ProviderId } from '../../../src/model-config.ts';
import { Icon } from './Icon.tsx';

export type ProviderDraft = { baseUrl: string; apiKey: string };

type ProviderSettingsProps = {
  provider: ProviderSettingsView;
  draft: ProviderDraft;
  saving: boolean;
  onChange(field: keyof ProviderDraft, value: string): void;
  /** 输入框失焦或回车时保存，填到一半不存。 */
  onCommit(): void;
  /** 清除设置里保存的 key。 */
  onClear(): void;
};

const COPY: Record<ProviderId, { note: string; placeholder: string }> = {
  api: {
    note: '任意 OpenAI 兼容接口，默认是 DeepSeek 官方。换别的服务改下面的地址和 Key 就行。',
    placeholder: 'sk- 开头的 API Key',
  },
};

/** 一个模型来源的 API Key 和地址。 */
export function ProviderSettings({ provider, draft, saving, onChange, onCommit, onClear }: ProviderSettingsProps) {
  const copy = COPY[provider.id];
  const hasKey = provider.apiKeySource !== 'none';
  return (
    <div className="settings-card">
      <div className="settings-row">
        <span className="settings-text">
          <strong>{provider.name}</strong>
          <span>{copy.note}</span>
        </span>
        <span className={`permission-badge${hasKey ? ' is-ok' : ''}`}>
          <Icon name={hasKey ? 'check' : 'alert'} />
          {hasKey ? '已配置' : '未配置'}
        </span>
      </div>

      <label className="settings-row is-stacked is-field">
        <span className="settings-text">
          <strong>API Key</strong>
          <span>{keyHint(provider)}</span>
        </span>
        <span className="settings-field-row">
          <input
            className="settings-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={draft.apiKey}
            placeholder={hasKey ? '留空表示不修改' : copy.placeholder}
            onChange={(event) => onChange('apiKey', event.target.value)}
            onBlur={onCommit}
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
      </label>

      <label className="settings-row is-stacked is-field">
        <span className="settings-text">
          <strong>地址</strong>
          <span>OpenAI 兼容接口的地址，一般以 /v1 结尾；只填域名时会自动补上。清空后恢复默认地址 {provider.defaultBaseUrl}。</span>
        </span>
        <input
          className="settings-input"
          type="url"
          spellCheck={false}
          value={draft.baseUrl}
          placeholder={provider.defaultBaseUrl}
          onChange={(event) => onChange('baseUrl', event.target.value)}
          onBlur={onCommit}
          onKeyDown={blurOnEnter}
        />
      </label>
    </div>
  );
}

/** 回车等于填完：移走焦点，由 onBlur 保存。 */
function blurOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur();
}

function keyHint(provider: ProviderSettingsView): string {
  switch (provider.apiKeySource) {
    case 'settings':
      return `已保存，末四位 ${provider.apiKeyHint}。填写新的 key 会替换它。`;
    case 'env':
      return `当前用的是环境变量里的 key（末四位 ${provider.apiKeyHint}，仅开发模式）。在这里填写后以设置为准。`;
    case 'none':
      return '还没有填写。';
  }
}
