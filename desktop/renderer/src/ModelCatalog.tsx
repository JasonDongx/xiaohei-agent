import { useEffect } from 'react';
import { parseModelRef } from '../../../src/model-config.ts';
import { useModelCatalog } from './model-store.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

type ModelCatalogProps = {
  /** 草稿里勾选的模型。 */
  checked: string[];
  onToggle(ref: string, on: boolean): void;
  /** 变了就重新拉列表，比如刚保存了新的 key 或地址。 */
  reloadKey: number;
};

/** 从接口的 /v1/models 拉到的全部模型，勾选的会出现在输入框的模型下拉里。 */
export function ModelCatalog({ checked, onToggle, reloadKey }: ModelCatalogProps) {
  const { catalog, loading, error, reload } = useModelCatalog();

  // 首次挂载的拉取由 store 负责；这里只在保存了新的地址或 key 之后重新拉。
  useEffect(() => {
    if (reloadKey > 0) reload();
  }, [reloadKey, reload]);

  const selected = new Set(checked);
  const listed = new Set(catalog?.providers.flatMap((provider) => provider.models.map((model) => model.ref)) ?? []);
  // 勾选了但这次没拉到的（来源连不上、模型下架），也列出来，方便取消勾选。
  const missing = catalog ? checked.filter((ref) => !listed.has(ref)) : [];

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
      hint={`勾选的模型会出现在输入框的模型下拉里，也是会话模型和划词模型的可选范围。列表用已保存的地址和 key 从接口的 /v1/models 现拉，已勾选 ${checked.length} 个。`}
      aside={
        <button
          type="button"
          className="settings-button is-quiet"
          disabled={loading}
          onClick={reload}
        >
          {loading ? '正在拉取' : '刷新'}
        </button>
      }
    >
      <div className="settings-card">
        {error ? <p className="model-catalog-error">模型列表拉取失败：{error}</p> : null}
        {!catalog && loading ? <p className="model-catalog-empty">正在拉取模型列表…</p> : null}

        {catalog?.providers.map((provider) => (
          <section key={provider.provider} className="model-group">
            <h3>
              {provider.name}
              {provider.error ? null : <span>{provider.models.length} 个</span>}
            </h3>
            {provider.error ? (
              <p className="model-catalog-error">{provider.error}</p>
            ) : provider.models.length === 0 ? (
              <p className="model-catalog-empty">接口没有返回模型。</p>
            ) : (
              <ul className="model-list">{provider.models.map((model) => option(model.ref, model.name, model.id))}</ul>
            )}
          </section>
        ))}

        {missing.length > 0 ? (
          <section className="model-group">
            <h3>
              已勾选但这次没拉到
              <span>{missing.length} 个</span>
            </h3>
            <ul className="model-list">{missing.map((ref) => option(ref, ref, parseModelRef(ref)?.id ?? ref))}</ul>
          </section>
        ) : null}
      </div>
    </SettingsBlock>
  );
}
