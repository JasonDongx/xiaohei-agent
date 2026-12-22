import { useEffect, type ReactElement } from 'react';
import type { ProviderCatalogView } from '../../../src/desktop/protocol.ts';
import { parseModelRef, shortModelName } from '../../../src/model-config.ts';
import { apiLabel, isPresetId } from '../../../src/model-providers.ts';
import { Icon } from './Icon.tsx';
import { ProviderLogo } from './ProviderLogo.tsx';
import { useModelCatalog } from './model-store.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

type ModelCatalogProps = {
  /** 草稿里勾选的模型。 */
  checked: string[];
  onToggle(ref: string, on: boolean): void;
  /** 点到未配置的供应商或错误里的「去修改」时，选中对应的供应商卡片。 */
  onSelectProvider(id: string): void;
  /** 变了就重新拉列表，比如刚保存了新的 key 或地址。 */
  reloadKey: number;
};

/** 从各来源拉到的全部模型，勾选的会出现在输入框的模型下拉里。 */
export function ModelCatalog({ checked, onToggle, onSelectProvider, reloadKey }: ModelCatalogProps) {
  const { catalog, loading, error, reload } = useModelCatalog();

  // 首次挂载的拉取由 store 负责；这里只在保存了新的地址或 key 之后重新拉。
  useEffect(() => {
    if (reloadKey > 0) reload();
  }, [reloadKey, reload]);

  const selected = new Set(checked);
  const providers = catalog?.providers ?? [];
  const listed = new Set(providers.flatMap((provider) => provider.models.map((model) => model.ref)));
  // 勾选了但这次没拉到的（来源连不上、模型下架），也列出来，方便取消勾选。
  const missing = catalog ? checked.filter((ref) => !listed.has(ref)) : [];
  const configured = providers.filter((provider) => provider.configured);
  const unconfigured = providers.filter((provider) => !provider.configured);

  const option = (ref: string, name: string, id: string) => (
    <li key={ref}>
      <label className={`model-option${selected.has(ref) ? ' is-checked' : ''}`}>
        <input type="checkbox" checked={selected.has(ref)} onChange={(event) => onToggle(ref, event.target.checked)} />
        <span className="model-option-text">
          <span className="model-option-name">{name}</span>
          {name !== id ? <code>{id}</code> : null}
        </span>
      </label>
    </li>
  );

  return (
    <SettingsBlock
      id="settings-model-catalog"
      title="可用模型"
      hint={`勾选的模型会出现在输入框的模型下拉里，也是会话模型和划词模型的可选范围。列表用已保存的地址和 Key 从各供应商现拉，按供应商分组；已勾选 ${checked.length} 个。`}
      aside={
        <button type="button" className="settings-button is-quiet" disabled={loading} onClick={reload}>
          {loading ? '正在拉取' : '刷新'}
        </button>
      }
    >
      <div className="settings-card catalog-card">
        {error ? <p className="model-catalog-error catalog-pad">模型列表拉取失败：{error}</p> : null}
        {!catalog && loading ? <p className="model-catalog-empty catalog-pad">正在拉取模型列表…</p> : null}

        {configured.map((provider) => (
          <ProviderGroup key={provider.provider} provider={provider} option={option} onSelectProvider={onSelectProvider} />
        ))}

        {unconfigured.length > 0 ? (
          <div className="catalog-unconfigured-list">
            <span className="unconfigured-label">还没配置：</span>
            {unconfigured.map((provider) => (
              <button
                key={provider.provider}
                type="button"
                className="unconfigured-chip"
                title={`去填写 ${provider.name} 的 Key 和地址`}
                onClick={() => onSelectProvider(provider.provider)}
              >
                <ProviderLogo id={provider.provider} kind={providerKind(provider.provider)} size="sm" />
                {provider.name}
              </button>
            ))}
          </div>
        ) : null}

        {missing.length > 0 ? (
          <section className="catalog-group">
            <div className="catalog-group-head">
              <strong>已勾选但这次没拉到</strong>
              <span className="catalog-count">{missing.length} 个</span>
            </div>
            <p className="group-note">来源连不上、Key 不对，或者模型已下架。可以先取消勾选；来源恢复后会重新出现在上面的分组里。</p>
            <ul className="model-list">
              {missing.map((ref) => option(ref, shortModelName(parseModelRef(ref)?.id ?? ref), ref))}
            </ul>
          </section>
        ) : null}

        {catalog && configured.length === 0 && unconfigured.length === 0 ? (
          <p className="model-catalog-empty catalog-pad">还没有配置好的供应商。</p>
        ) : null}
      </div>
    </SettingsBlock>
  );
}

function ProviderGroup({
  provider,
  option,
  onSelectProvider,
}: {
  provider: ProviderCatalogView;
  option: (ref: string, name: string, id: string) => ReactElement;
  onSelectProvider(id: string): void;
}) {
  const kind = providerKind(provider.provider);
  return (
    <section className="catalog-group">
      <div className="catalog-group-head">
        <ProviderLogo id={provider.provider} kind={kind} size="sm" />
        <strong>{provider.name}</strong>
        <span className="api-pill">{apiLabel(provider.api)}</span>
        <span className="catalog-count">{provider.error ? '' : `${provider.models.length} 个`}</span>
      </div>
      {provider.error ? (
        <div className="catalog-group-error">
          <span className="err-text">
            <Icon name="alert" />
            <span>{provider.error}</span>
          </span>
          <button type="button" className="text-button" onClick={() => onSelectProvider(provider.provider)}>
            去修改
          </button>
        </div>
      ) : provider.models.length === 0 ? (
        <p className="group-note">接口没有返回模型。</p>
      ) : (
        <ul className="model-list">
          {provider.models.map((model) => option(model.ref, model.name, model.id))}
        </ul>
      )}
    </section>
  );
}

function providerKind(id: string): 'preset' | 'custom' {
  return isPresetId(id) ? 'preset' : 'custom';
}
