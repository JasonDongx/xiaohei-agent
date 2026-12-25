import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  AppearancePrefs,
  AppUpdateCheck,
  ModelSettingsPatch,
  ModelSettingsView,
  ProviderCatalogView,
  ProviderSettingsPatch,
  ProviderSettingsView,
  SessionView,
  WorkspaceView,
} from '../../../src/desktop/protocol.ts';
import {
  effortLabel,
  effortLevelsFor,
  isEffortLevel,
  parseModelRef,
  resolveEffort,
  shortModelName,
  type EffortLevel,
  type ProviderId,
} from '../../../src/model-config.ts';
import { apiLabel } from '../../../src/model-providers.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { Icon } from './Icon.tsx';
import { ApprovalRulesSettings } from './ApprovalRulesSettings.tsx';
import { RemoteSettings } from './RemoteSettings.tsx';
import { McpSettings } from './McpSettings.tsx';
import { ModelCatalog } from './ModelCatalog.tsx';
import { ModelSelect } from './ModelSelect.tsx';
import { costRatios, useModelCatalog } from './model-store.ts';
import { ProviderLogo } from './ProviderLogo.tsx';
import { ProviderSettings, type ProviderDraft } from './ProviderSettings.tsx';
import { SelectionSettings } from './SelectionSettings.tsx';
import { CaptureSettings } from './CaptureSettings.tsx';
import { GeneralSettings } from './GeneralSettings.tsx';
import { SettingsBlock } from './SettingsBlock.tsx';
import { ShortcutsSettings } from './ShortcutsSettings.tsx';
import { SettingsGroups, settingsPanelId, settingsTabId, type SettingsGroupId } from './SettingsGroups.tsx';
import { UpdateSettings } from './UpdateSettings.tsx';
import { fullTime } from './session-time.ts';
import { workspaceLabels } from './workspace-labels.ts';
import {
  STYLE_PRESETS,
  STYLE_PRESET_IDS,
  STYLE_TEXT_LIMIT,
  type StylePresetId,
  type StyleSettings,
} from '../../../src/style-config.ts';

type ModelSettingsProps = {
  /** 第一次打开、还没配置时显示的引导语。 */
  needsSetup: boolean;
  /** 当前停在哪个分组。App 记着，切走再回来还在那一组。 */
  group: SettingsGroupId;
  onGroupChange(group: SettingsGroupId): void;
  /** 外观：三种字体和代码配色。改了马上生效，由 App 存盘。 */
  appearance: AppearancePrefs;
  onAppearance(patch: Partial<AppearancePrefs>): void;
  /** 每次保存成功后通知 App 刷新输入框的模型下拉。 */
  onSaved(): void;
  /** 侧边栏里收起来的会话，设置页给个入口找回来。 */
  archivedSessions: SessionView[];
  /** 看仓库名用：归档会话原本属于哪个仓库，或者自由对话。 */
  workspaces: WorkspaceView[];
  /** 恢复回侧边栏，不离开设置页。 */
  onRestoreArchived(id: string): void;
  /** 打开归档的会话（顺手恢复），会切回会话页。 */
  onOpenArchived(id: string): void;
  /** 删除归档的会话。 */
  onDeleteArchived(id: string): void;
  /** 左下角「更新并重启」的请求序号；UpdateSettings 收到新序号会自动开始。 */
  appUpdateRequest?: number;
  /** 本地或远端更新检查完成，同步给侧栏提示。 */
  onAppUpdateCheck?: (check: AppUpdateCheck) => void;
  /** Host 的构建时刻和启动时刻，页尾用来判断跑的是不是最新构建。 */
  buildInfo?: { builtAt: string; startedAt: string };
};

type Draft = {
  providers: Record<string, ProviderDraft>;
  model: string;
  quickModel: string;
  maxTokens: string;
  /** 每个模型的思考强度，只含改过或记过的。 */
  efforts: Record<string, EffortLevel>;
  enabledModels: string[];
  style: StyleSettings;
};

/** 自动保存的偏好项，和 ModelSettingsPatch 里的同名字段对应。key 和地址不在这里，失焦时单独保存。 */
type PreferenceKey = 'model' | 'quickModel' | 'maxTokens' | 'efforts' | 'enabledModels' | 'style';
const PREFERENCE_KEYS: PreferenceKey[] = ['model', 'quickModel', 'maxTokens', 'efforts', 'enabledModels', 'style'];

/** 停手这么久才保存，连着勾选、打字时合成一次。 */
const AUTOSAVE_DELAY_MS = 600;
const SAVED_NOTICE = '已自动保存，下一次提问开始生效';
/** 供应商卡片默认最多展示两行（3 列 × 2 个）。 */
const MAX_VISIBLE_PROVIDERS = 6;

export function ModelSettings({ needsSetup, group, onGroupChange, appearance, onAppearance, onSaved, archivedSessions, workspaces, onRestoreArchived, onOpenArchived, onDeleteArchived, appUpdateRequest, onAppUpdateCheck, buildInfo }: ModelSettingsProps) {
  const bridge = window.xiaoheiDesktop;
  const [view, setView] = useState<ModelSettingsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  /** 地址或 key 保存后加一，让模型列表用新配置重新拉。 */
  const [catalogVersion, setCatalogVersion] = useState(0);
  /** 当前选中的供应商、卡片展开状态、删除确认框。 */
  const [selectedProvider, setSelectedProvider] = useState('');
  const [providersExpanded, setProvidersExpanded] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ProviderSettingsView | null>(null);
  /** 可用模型的共享缓存：倍率给下拉，配置状态给供应商卡片，加载态给详情面板。 */
  const catalogState = useModelCatalog();
  const catalog = catalogState.catalog;
  const ratios = costRatios(catalog);
  // 当前打开的分组由 App 记着：离开设置页、从导航回来，还停在之前那一组。
  // 保存排队执行，轮到时才拿最新的已保存状态和草稿算差异；离开页面时也要读，所以放 ref。
  const latest = useRef({ view, draft, onSaved });
  const queue = useRef(Promise.resolve());
  const pageRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    latest.current = { view, draft, onSaved };
  });

  // 换分组就是换了一屏内容，滚动位置回到这一组的开头。
  useEffect(() => {
    pageRef.current?.scrollTo({ top: 0 });
  }, [group]);

  useEffect(() => {
    if (!bridge) return;
    void bridge.getModelSettings().then(load).catch(showError);
  }, [bridge]);

  // 偏好项改完停一会儿就保存。
  useEffect(() => {
    if (!view || !draft || !preferencePatch(view, draft)) return;
    const timer = window.setTimeout(savePreferences, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [view, draft]);

  // 离开设置页时补存还没来得及保存的改动，包括没失焦的 key 和地址。
  useEffect(
    () => () => {
      savePreferences();
      for (const provider of latest.current.view?.providers ?? []) saveConnection(provider.id);
    },
    [],
  );

  function load(next: ModelSettingsView) {
    setView(next);
    setDraft(draftFromView(next));
    setSelectedProvider((current) => (next.providers.some((item) => item.id === current) ? current : defaultSelectedProvider(next)));
  }

  function showError(caught: unknown) {
    setNotice('');
    setError(caught instanceof Error ? caught.message : String(caught));
  }

  function change(field: 'model' | 'quickModel' | 'maxTokens', value: string) {
    setNotice('');
    setDraft((current) => (current ? { ...current, [field]: value } : current));
  }

  function changeProvider(id: string, field: keyof ProviderDraft, value: string) {
    setNotice('');
    setDraft((current) => {
      if (!current) return current;
      const previous = current.providers[id];
      if (!previous) return current;
      return {
        ...current,
        providers: { ...current.providers, [id]: { ...previous, [field]: value } as ProviderDraft },
      };
    });
  }

  /** 取消勾选正在用的模型时，下拉自动换成第一个还勾着的。 */
  function toggleModel(ref: string, on: boolean) {
    setNotice('');
    setDraft((current) => {
      if (!current) return current;
      const enabledModels = on
        ? [...current.enabledModels.filter((item) => item !== ref), ref]
        : current.enabledModels.filter((item) => item !== ref);
      const fallback = enabledModels[0];
      const keep = (value: string) => (enabledModels.includes(value) || !fallback ? value : fallback);
      return { ...current, enabledModels, model: keep(current.model), quickModel: keep(current.quickModel) };
    });
  }

  function selectStylePreset(preset: StylePresetId) {
    setNotice('');
    setDraft((current) => (current ? { ...current, style: { ...current.style, preset } } : current));
  }

  /** 改哪个预设的文案就存到哪个预设名下，切走再切回来还在。 */
  function changeStyleText(text: string) {
    setNotice('');
    setDraft((current) =>
      current
        ? { ...current, style: { ...current.style, texts: { ...current.style.texts, [current.style.preset]: text } } }
        : current,
    );
  }

  function resetStyleText() {
    setNotice('');
    setDraft((current) => {
      if (!current) return current;
      const texts = { ...current.style.texts };
      delete texts[current.style.preset];
      return { ...current, style: { ...current.style, texts } };
    });
  }

  /** 排进保存队列。轮到时才算差异，前一次保存期间又改的内容会一起带上。 */
  function persist(
    build: (view: ModelSettingsView, draft: Draft) => ModelSettingsPatch | undefined,
    done: string,
    reloadCatalog: boolean,
    revealCatalog = false,
  ) {
    queue.current = queue.current.then(async () => {
      const { view: before, draft: snapshot } = latest.current;
      if (!bridge || !before || !snapshot) return;
      const patch = build(before, snapshot);
      if (!patch) return;
      setSaving(true);
      setError('');
      try {
        const next = await bridge.updateModelSettings(patch);
        const sync = (current: Draft) => rebase(current, snapshot, patch, before, next);
        // 队列里的下一次保存可能在重新渲染前就开始，先把 ref 也更新掉。
        latest.current = { ...latest.current, view: next, draft: latest.current.draft && sync(latest.current.draft) };
        setView(next);
        setDraft((current) => (current ? sync(current) : current));
        setNotice(done);
        if (reloadCatalog) setCatalogVersion((version) => version + 1);
        if (revealCatalog) revealModels();
        latest.current.onSaved();
      } catch (caught) {
        showError(caught);
      } finally {
        setSaving(false);
      }
    });
  }

  function savePreferences() {
    persist(preferencePatch, SAVED_NOTICE, false);
  }

  /** key 和地址填到一半不保存，失焦或回车时才存。 */
  function saveConnection(id: string, reveal = true) {
    persist(
      (saved, current) => {
        const patch = connectionPatch(saved, current, id);
        return patch ? { providers: { [id]: patch } } : undefined;
      },
      SAVED_NOTICE,
      true,
      reveal,
    );
  }

  /** 刚填完 key / 地址：把「可用模型」这块滚到眼前，接下来就是勾模型。 */
  function revealModels() {
    pageRef.current?.querySelector('#settings-model-catalog')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function clearKey(provider: ProviderSettingsView) {
    persist(() => ({ providers: { [provider.id]: { apiKey: '' } } }), `已清除 ${provider.name} API Key`, true);
  }

  /** 内置预设的地址恢复默认：清掉保存的覆盖值，草稿同步回默认地址。 */
  function resetBaseUrl(provider: ProviderSettingsView) {
    persist(() => ({ providers: { [provider.id]: { baseUrl: '' } } }), '地址已恢复默认', true, true);
  }

  /** 添加自定义来源：排进队列，返回后选中新加的那条。 */
  function addCustomProvider() {
    setNotice('');
    setError('');
    savePreferences();
    queue.current = queue.current.then(async () => {
      if (!bridge) return;
      const before = latest.current.view;
      setSaving(true);
      try {
        const next = await bridge.updateModelSettings({ customProviders: { add: { name: '自定义来源', api: 'openai-completions' } } });
        const created = next.providers.find((item) => item.kind === 'custom' && !before?.providers.some((old) => old.id === item.id));
        const nextDraft = draftFromView(next);
        latest.current = { ...latest.current, view: next, draft: nextDraft };
        setView(next);
        setDraft(nextDraft);
        if (created) setSelectedProvider(created.id);
        setNotice('已添加自定义来源，填好名称、地址和 Key 后会自动拉取模型列表');
        setCatalogVersion((version) => version + 1);
        latest.current.onSaved();
      } catch (caught) {
        showError(caught);
      } finally {
        setSaving(false);
      }
    });
  }

  /** 确认后删除自定义来源；来自它的已勾选模型由主进程一起取消勾选并回退当前模型。 */
  function confirmDeleteProvider(provider: ProviderSettingsView) {
    setPendingDelete(null);
    setNotice('');
    setError('');
    savePreferences();
    queue.current = queue.current.then(async () => {
      if (!bridge) return;
      setSaving(true);
      try {
        const next = await bridge.updateModelSettings({ customProviders: { remove: provider.id } });
        const nextDraft = draftFromView(next);
        latest.current = { ...latest.current, view: next, draft: nextDraft };
        setView(next);
        setDraft(nextDraft);
        setSelectedProvider((current) => (next.providers.some((item) => item.id === current) ? current : defaultSelectedProvider(next)));
        setNotice(`已删除自定义来源「${provider.name}」`);
        setCatalogVersion((version) => version + 1);
        latest.current.onSaved();
      } catch (caught) {
        showError(caught);
      } finally {
        setSaving(false);
      }
    });
  }

  /** 从「可用模型」底部的未配置胶囊或错误里的「去修改」跳过来：选中供应商并把卡片区滚到眼前。 */
  function selectProviderFromCatalog(id: string) {
    setSelectedProvider(id);
    window.requestAnimationFrame(() => {
      pageRef.current?.querySelector('#block-providers')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  const issue = view && draft ? draftIssue(view, draft) : '';
  const styleText = draft ? (draft.style.texts[draft.style.preset] ?? STYLE_PRESETS[draft.style.preset].prompt) : '';
  const canResetStyle = Boolean(
    draft && STYLE_PRESETS[draft.style.preset].prompt && draft.style.texts[draft.style.preset] !== undefined,
  );
  const currentProvider = view ? parseModelRef(view.model)?.provider : undefined;
  const configured = Boolean(view?.providers.some((item) => item.id === currentProvider && item.configured));
  const orderedProviders = view ? [...view.providers.filter((item) => item.kind === 'custom'), ...view.providers.filter((item) => item.kind === 'preset')] : [];
  const visibleProviders = visibleProviderList(orderedProviders, selectedProvider, providersExpanded);
  const hiddenProviderCount = orderedProviders.length - visibleProviders.length;
  const selectedProviderView = view?.providers.find((item) => item.id === selectedProvider);
  const catalogById = new Map((catalog?.providers ?? []).map((item) => [item.provider, item]));
  const providerNames = draft
    ? Object.fromEntries(Object.entries(draft.providers).map(([id, item]) => [id, item.name]))
    : undefined;

  return (
    <section className="workspace-shell">
      <header className="content-header">
        <h1>设置</h1>
        <div className="content-header-spacer" />
        <span className={issue ? 'settings-saved settings-danger' : 'settings-saved'} role="status">
          {issue || (saving ? '正在保存…' : notice)}
        </span>
        {view ? (
          <span className={`permission-badge${configured ? ' is-ok' : ''}`}>
            <Icon name={configured ? 'check' : 'alert'} />
            {configured ? '已配置' : '当前模型的来源未配置'}
          </span>
        ) : null}
      </header>

      <div className="settings-page" ref={pageRef}>
        <div className="settings-frame">
          {error ? (
            <div className="error-banner settings-error settings-frame-wide" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError('')}>关闭</button>
            </div>
          ) : null}

          <SettingsGroups value={group} onChange={onGroupChange} />

          <div className="settings-panels">
            {/* 通用：开机启动。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('general')}
              role="tabpanel"
              aria-labelledby={settingsTabId('general')}
              hidden={group !== 'general'}
            >
              <header className="settings-group-head">
                <h2>通用</h2>
                <p>跟整个应用有关的开关，改了马上生效，重启后也记得。</p>
              </header>
              <GeneralSettings />
            </section>

            {/* 模型：来源、可用模型、默认模型与生成参数、回答风格。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('model')}
              role="tabpanel"
              aria-labelledby={settingsTabId('model')}
              hidden={group !== 'model'}
            >
              <header className="settings-group-head">
                <h2>模型</h2>
                <p>
                  {needsSetup ? '先给当前模型的来源填好 API Key，小黑才能回答问题。' : ''}
                  可以同时配置多个模型供应商，会话里随时切换。Claude、OpenAI 用官方原生协议，其余内置和自定义来源走
                  OpenAI 兼容接口；卡片默认只展示两行，点「查看更多」看全部。Key 只保存在本机、只有你的账户能读，
                  不会写进安装包，也不会显示在页面上。改动会自动保存；Key 和地址在按回车或点到别处时保存。
                </p>
              </header>

              {!bridge ? (
                <p className="settings-notice">浏览器预览用的是启动时读到的模型设置；在这里修改只在小黑桌面客户端里可用。</p>
              ) : null}

              {bridge && view && draft ? (
                <>
                  <SettingsBlock
                    id="block-providers"
                    title="模型供应商"
                    hint="填好 Key 和地址的供应商会出现在下面的「可用模型」里。自定义来源排在最前面，其余按已配置优先展示，最多两行；点「查看更多」展开全部。"
                    aside={
                      <button type="button" className="settings-button is-quiet" disabled={saving} onClick={addCustomProvider}>
                        ＋ 自定义来源
                      </button>
                    }
                  >
                    <div className="provider-grid">
                      {visibleProviders.map((provider) => {
                        const status = tileStatus(provider, catalogById.get(provider.id));
                        return (
                          <button
                            key={provider.id}
                            type="button"
                            className={`provider-tile${provider.id === selectedProvider ? ' is-selected' : ''}`}
                            aria-pressed={provider.id === selectedProvider}
                            onClick={() => setSelectedProvider(provider.id)}
                          >
                            <ProviderLogo id={provider.id} kind={provider.kind} />
                            <span className="tile-body">
                              <span className="tile-name-row">
                                <span className="tile-name">{provider.name}</span>
                                <span className={`tile-status ${status.cls}`}>
                                  <i />
                                  {status.label}
                                </span>
                              </span>
                              <span className="tile-api">
                                {provider.kind === 'custom' ? '自定义 · ' : ''}
                                {apiLabel(provider.api)}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {orderedProviders.length > MAX_VISIBLE_PROVIDERS ? (
                      <div className="provider-more-row">
                        <button
                          type="button"
                          className="provider-more"
                          aria-expanded={providersExpanded}
                          onClick={() => setProvidersExpanded((value) => !value)}
                        >
                          {providersExpanded ? '收起' : `查看更多（还有 ${hiddenProviderCount} 个）`}
                          <Icon name="chevron" className="provider-more-chevron" />
                        </button>
                      </div>
                    ) : null}
                    {selectedProviderView && draft.providers[selectedProviderView.id] ? (
                      <ProviderSettings
                        provider={selectedProviderView}
                        draft={draft.providers[selectedProviderView.id]!}
                        catalog={catalogById.get(selectedProviderView.id)}
                        catalogLoading={catalogState.loading}
                        saving={saving}
                        onChange={(field, value) => changeProvider(selectedProviderView.id, field, value)}
                        onCommit={(reveal = true) => saveConnection(selectedProviderView.id, reveal)}
                        onClear={() => clearKey(selectedProviderView)}
                        onResetBase={() => resetBaseUrl(selectedProviderView)}
                        onDelete={
                          selectedProviderView.kind === 'custom' ? () => setPendingDelete(selectedProviderView) : undefined
                        }
                      />
                    ) : null}
                  </SettingsBlock>

                  <ModelCatalog
                    checked={draft.enabledModels}
                    onToggle={toggleModel}
                    onSelectProvider={selectProviderFromCatalog}
                    reloadKey={catalogVersion}
                  />

                  <SettingsBlock
                    title="默认模型与生成参数"
                    hint="新会话默认用哪个模型、想多深、一次最多回多少字。每个会话各自记住自己的模型，输入框里换只影响当前会话。"
                  >
                    <div className="settings-card">
                      <label className="settings-row">
                        <span className="settings-text">
                          <strong>会话模型</strong>
                          <span>新会话默认用哪个。只能从勾选的模型里选。</span>
                        </span>
                        <ModelSelect
                          value={draft.model}
                          options={draft.enabledModels}
                          costRatios={ratios}
                          providerNames={providerNames}
                          onChange={(value) => change('model', value)}
                        />
                      </label>

                      <label className="settings-row">
                        <span className="settings-text">
                          <strong>思考强度</strong>
                          <span>
                            {shortModelName(draft.model)} 回答前想多久。每个模型分别记住，档位按模型自己的规则列（比如 GLM / Kimi 只有 low / high / max，Claude Opus 没有「不思考」）。越高越慢、越费 token；只影响会话模型，划词模型不用这个档位。
                          </span>
                        </span>
                        <select
                          className="settings-select"
                          value={resolveEffort(draft.model, draft.efforts[draft.model])}
                          onChange={(event) => {
                            const value = event.target.value;
                            if (!isEffortLevel(value)) return;
                            setNotice('');
                            setDraft((current) =>
                              current ? { ...current, efforts: { ...current.efforts, [current.model]: value } } : current,
                            );
                          }}
                        >
                          {effortLevelsFor(draft.model).map((level) => (
                            <option key={level} value={level}>{effortLabel(level)}</option>
                          ))}
                        </select>
                      </label>

                      <label className="settings-row">
                        <span className="settings-text">
                          <strong>单次回复上限</strong>
                          <span>
                            max_tokens，thinking 也计入，别给太小。范围 {view.maxTokensRange.min}～{view.maxTokensRange.max}，超过来源上限时按来源上限发。
                          </span>
                        </span>
                        <input
                          className="settings-input is-number"
                          type="number"
                          min={view.maxTokensRange.min}
                          max={view.maxTokensRange.max}
                          step={1024}
                          value={draft.maxTokens}
                          onChange={(event) => change('maxTokens', event.target.value)}
                        />
                      </label>
                    </div>
                  </SettingsBlock>

                  <SettingsBlock
                    title="回答风格"
                    hint="只影响措辞和语气，不改变工具调用和确认规则。预设文案可以直接改，改完自动保存，下一次提问生效。"
                    aside={
                      canResetStyle ? (
                        <button type="button" className="style-reset" onClick={resetStyleText}>
                          恢复默认文案
                        </button>
                      ) : null
                    }
                  >
                    <div className="settings-card">
                      <div className="settings-row is-stacked">
                        <div className="style-presets" role="group" aria-label="回答风格预设">
                          {STYLE_PRESET_IDS.map((id) => (
                            <button
                              key={id}
                              type="button"
                              className={id === draft.style.preset ? 'style-preset is-active' : 'style-preset'}
                              aria-pressed={id === draft.style.preset}
                              onClick={() => selectStylePreset(id)}
                            >
                              <strong>{STYLE_PRESETS[id].name}</strong>
                              <span>{STYLE_PRESETS[id].hint}</span>
                            </button>
                          ))}
                        </div>

                        <textarea
                          className="settings-textarea"
                          rows={7}
                          value={styleText}
                          maxLength={STYLE_TEXT_LIMIT}
                          disabled={draft.style.preset === 'default'}
                          placeholder={
                            draft.style.preset === 'custom'
                              ? '写下你想要的回答风格，例如：像产品经理一样，先说用户影响，再给方案。'
                              : ''
                          }
                          aria-label={`${STYLE_PRESETS[draft.style.preset].name}风格的文案`}
                          onChange={(event) => changeStyleText(event.target.value)}
                        />

                        <span className="style-foot">
                          {draft.style.preset === 'default'
                            ? '默认不额外加要求；想调整就选「自定义」。'
                            : `${styleText.length} 字 · 最多 ${STYLE_TEXT_LIMIT} 字`}
                        </span>
                      </div>
                    </div>
                  </SettingsBlock>
                </>
              ) : bridge ? (
                <p className="settings-notice">正在读取模型设置…</p>
              ) : null}
            </section>

            {/* 划词：工具栏开关、权限、取词方式、划词模型和使用方法。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('selection')}
              role="tabpanel"
              aria-labelledby={settingsTabId('selection')}
              hidden={group !== 'selection'}
            >
              <header className="settings-group-head">
                <h2>划词</h2>
                <p>
                  在任意应用里选中一段文字，旁边会出现小黑的工具栏，不用切窗口，也不用复制粘贴。
                  翻译、解释和追问都在那块小卡片里完成；需要读代码或动手时，一键转到小黑的完整会话。
                </p>
              </header>
              <SelectionSettings
                quickModel={
                  draft
                    ? {
                        value: draft.quickModel,
                        options: draft.enabledModels,
                        costRatios: ratios,
                        providerNames,
                        onChange: (value: string) => change('quickModel', value),
                      }
                    : undefined
                }
              />
            </section>

            {/* 截图：总开关、快捷键、识别方式、OCR 引擎和使用方法。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('capture')}
              role="tabpanel"
              aria-labelledby={settingsTabId('capture')}
              hidden={group !== 'capture'}
            >
              <header className="settings-group-head">
                <h2>截图</h2>
                <p>
                  按快捷键冻结整屏画面，自动框出窗口和窗口里的控件，截完可以复制、存成文件、贴到屏幕上，
                  或者把图里的文字识别出来。
                </p>
              </header>
              <CaptureSettings />
            </section>

            {/* 外观：字体和代码配色，存在 Host 的 ui-prefs.json，浏览器预览里也能用。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('appearance')}
              role="tabpanel"
              aria-labelledby={settingsTabId('appearance')}
              hidden={group !== 'appearance'}
            >
              <header className="settings-group-head">
                <h2>外观</h2>
                <p>外观模式、字体和代码配色，改了马上生效。字号以像素计，调大应用字号时问答和代码保持各自的大小。</p>
              </header>
              <AppearanceSettings appearance={appearance} onAppearance={onAppearance} />
            </section>

            {/* 扩展：MCP 服务、命令白名单、手机远程访问。状态都在 Host，浏览器预览里也能用。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('extend')}
              role="tabpanel"
              aria-labelledby={settingsTabId('extend')}
              hidden={group !== 'extend'}
            >
              <header className="settings-group-head">
                <h2>扩展</h2>
                <p>接入外部 MCP 服务、用手机远程看小黑，以及确认卡片里「以后都允许」存下的命令白名单。都只在这台电脑上生效。</p>
              </header>
              <McpSettings />
              <ApprovalRulesSettings />
              <RemoteSettings />
            </section>

            {/* 会话：归档的会话不在侧栏显示了，只能从这里找回来。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('session')}
              role="tabpanel"
              aria-labelledby={settingsTabId('session')}
              hidden={group !== 'session'}
            >
              <header className="settings-group-head">
                <h2>会话</h2>
                <p>侧边栏不显示归档的会话，在这里可以找回来。点开会话会顺手恢复，回到侧栏原来的分组里；只点「恢复」就不切走。</p>
              </header>
              <div className="settings-card">
                {archivedSessions.length === 0 ? (
                  <p className="archive-empty">还没有归档的会话。在侧边栏的会话菜单里点「归档」，会话就会收到这里。</p>
                ) : (
                  <ul className="archive-list">
                    {archivedSessions.map((item) => (
                      <li className="archive-row" key={item.id}>
                        <button
                          type="button"
                          className="archive-open"
                          title={`打开“${item.title}”`}
                          onClick={() => onOpenArchived(item.id)}
                        >
                          <strong>{item.title}</strong>
                          <span>
                            {workspaceLabel(workspaces, item.workspaceId)} · 更新于 {fullTime(item.updatedAt)}
                          </span>
                        </button>
                        <div className="archive-actions">
                          <button type="button" className="settings-button is-quiet" onClick={() => onRestoreArchived(item.id)}>
                            恢复
                          </button>
                          <button
                            type="button"
                            className="archive-remove"
                            title={`删除“${item.title}”`}
                            onClick={() => onDeleteArchived(item.id)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            {/* 快捷键：照着列出来方便查；改快捷键时记得同步 ShortcutsSettings。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('keys')}
              role="tabpanel"
              aria-labelledby={settingsTabId('keys')}
              hidden={group !== 'keys'}
            >
              <header className="settings-group-head">
                <h2>快捷键</h2>
                <p>应用里能用的键盘快捷键都列在这。macOS 上修饰键是 ⌘ / ⌥，Windows / Linux 上对应 Ctrl / Alt，上面按当前系统显示。</p>
              </header>
              <ShortcutsSettings />
            </section>

            {/* 关于：应用内检查更新、重新打包并替换安装包（Windows 换当前 Xiaohei.exe 所在目录，macOS 换 /Applications/小黑.app）。 */}
            <section
              className="settings-panel"
              id={settingsPanelId('about')}
              role="tabpanel"
              aria-labelledby={settingsTabId('about')}
              hidden={group !== 'about'}
            >
              <header className="settings-group-head">
                <h2>关于</h2>
                <p>小黑从本机仓库的代码构建而来。可以从这里拉最新代码、重新打包并安装，更新完应用会自己重启。</p>
              </header>
              <UpdateSettings
                active={group === 'about'}
                autoStart={appUpdateRequest}
                onCheck={onAppUpdateCheck}
                {...(buildInfo ? { buildInfo } : {})}
              />
            </section>
          </div>
        </div>
      </div>
      {pendingDelete && draft ? (
        <DeleteProviderDialog
          provider={pendingDelete}
          enabledModels={draft.enabledModels}
          model={draft.model}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => confirmDeleteProvider(pendingDelete)}
        />
      ) : null}
    </section>
  );
}

function DeleteProviderDialog({
  provider,
  enabledModels,
  model,
  onCancel,
  onConfirm,
}: {
  provider: ProviderSettingsView;
  enabledModels: string[];
  model: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  const affected = enabledModels.filter((ref) => parseModelRef(ref)?.provider === provider.id);
  const currentAffected = parseModelRef(model)?.provider === provider.id;
  const remaining = enabledModels.filter((ref) => parseModelRef(ref)?.provider !== provider.id);
  const blocked = remaining.length === 0;
  const body = blocked
    ? '至少保留一个勾选模型：请先在上面勾选别的模型，再回来删除这个来源。'
    : affected.length === 0 && !currentAffected
      ? '删除后它的地址和 Key 会一起清掉，已经写进会话的模型引用会失效。'
      : `来自它的 ${affected.length} 个已勾选模型会一起取消勾选${currentAffected ? '；当前会话模型是它，会切到第一个还勾着的模型' : ''}。已经写进会话的模型引用会失效。`;
  return (
    <div className="model-confirm-scrim" onClick={onCancel}>
      <div
        className="model-confirm-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="model-confirm-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="model-confirm-title">删除「{provider.name}」？</h2>
        <p>{body}</p>
        <div className="model-confirm-actions">
          <button type="button" className="settings-button is-quiet" onClick={onCancel}>
            {blocked ? '知道了' : '取消'}
          </button>
          {!blocked ? (
            <button type="button" className="settings-button is-danger" onClick={onConfirm}>
              删除来源
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function sameEfforts(a: Record<string, EffortLevel>, b: Record<string, EffortLevel>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
}

/** 主进程存文案时会去掉首尾空白、丢掉空文案，这里按同样的规则比，免得打字时的空格和换行被当成没保存。 */
function sameStyle(a: StyleSettings, b: StyleSettings): boolean {
  if (a.preset !== b.preset) return false;
  const keys = new Set([...Object.keys(a.texts), ...Object.keys(b.texts)]) as Set<StylePresetId>;
  return [...keys].every((key) => (a.texts[key] ?? '').trim() === (b.texts[key] ?? '').trim());
}

function styleIncomplete(style: StyleSettings): boolean {
  return style.preset === 'custom' && !(style.texts.custom ?? '').trim();
}

function parseMaxTokens(text: string, range: ModelSettingsView['maxTokensRange']): number | undefined {
  const value = Number(text.trim());
  return text.trim() && Number.isInteger(value) && value >= range.min && value <= range.max ? value : undefined;
}

function draftFromView(view: ModelSettingsView): Draft {
  return {
    providers: Object.fromEntries(
      view.providers.map((provider) => [
        provider.id,
        { name: provider.name, api: provider.api, baseUrl: provider.baseUrl, apiKey: '' },
      ]),
    ) as Record<string, ProviderDraft>,
    model: view.model,
    quickModel: view.quickModel,
    maxTokens: String(view.maxTokens),
    efforts: { ...view.efforts },
    enabledModels: [...view.enabledModels],
    style: { preset: view.style.preset, texts: { ...view.style.texts } },
  };
}

function samePreference(key: PreferenceKey, a: Draft, b: Draft): boolean {
  switch (key) {
    case 'efforts':
      return sameEfforts(a.efforts, b.efforts);
    case 'enabledModels':
      return a.enabledModels.join('\n') === b.enabledModels.join('\n');
    case 'style':
      return sameStyle(a.style, b.style);
    default:
      return a[key] === b[key];
  }
}

/** 草稿里还存不了的地方。对应的项先不发，其他项照常自动保存。 */
function draftIssue(view: ModelSettingsView, draft: Draft): string {
  if (draft.enabledModels.length === 0) return '至少勾选一个模型';
  if (parseMaxTokens(draft.maxTokens, view.maxTokensRange) === undefined) {
    return `单次回复上限要是 ${view.maxTokensRange.min}～${view.maxTokensRange.max} 之间的整数`;
  }
  if (styleIncomplete(draft.style)) return '自定义风格还没写内容';
  return '';
}

/** 改过且填完整的偏好项；没有要存的返回 undefined。 */
function preferencePatch(view: ModelSettingsView, draft: Draft): ModelSettingsPatch | undefined {
  const saved = draftFromView(view);
  const patch: ModelSettingsPatch = {};
  // 会话模型和划词模型必须在勾选列表里，主进程一起校验，所以三项整组发。
  const modelsChanged = (['model', 'quickModel', 'enabledModels'] as const).some(
    (key) => !samePreference(key, draft, saved),
  );
  if (modelsChanged && draft.enabledModels.length > 0) {
    patch.model = draft.model;
    patch.quickModel = draft.quickModel;
    patch.enabledModels = draft.enabledModels;
  }
  const maxTokens = parseMaxTokens(draft.maxTokens, view.maxTokensRange);
  if (maxTokens !== undefined && maxTokens !== view.maxTokens) patch.maxTokens = maxTokens;
  if (!samePreference('efforts', draft, saved)) patch.efforts = draft.efforts;
  if (!samePreference('style', draft, saved) && !styleIncomplete(draft.style)) patch.style = draft.style;
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** 只发改过的连接字段：没动的地址不落盘，默认地址以后变了也能跟上；key 留空表示不改已保存的。 */
function connectionPatch(view: ModelSettingsView, draft: Draft, id: ProviderId): ProviderSettingsPatch | undefined {
  const saved = view.providers.find((provider) => provider.id === id);
  const current = draft.providers[id];
  if (!saved || !current) return undefined;
  const patch: ProviderSettingsPatch = {};
  if (current.baseUrl !== saved.baseUrl) patch.baseUrl = current.baseUrl;
  if (current.apiKey.trim()) patch.apiKey = current.apiKey;
  if (saved.kind === 'custom') {
    if (current.name !== saved.name) patch.name = current.name;
    if (current.api !== saved.api) patch.api = current.api;
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** 第一次打开时停在哪家：当前会话模型的来源，没有就选第一家。 */
function defaultSelectedProvider(view: ModelSettingsView): string {
  const current = parseModelRef(view.model)?.provider;
  if (current && view.providers.some((provider) => provider.id === current)) return current;
  return view.providers[0]?.id ?? '';
}

/** 供应商卡片默认最多两行：自定义来源永远排前，再放已配置的预设，不够 6 个按预设顺序补；当前选中的保证在里面。 */
function visibleProviderList(
  ordered: ProviderSettingsView[],
  selected: string,
  expanded: boolean,
): ProviderSettingsView[] {
  if (expanded) return ordered;
  const chosen = new Set<string>();
  if (selected) chosen.add(selected);
  const customs = ordered.filter((provider) => provider.kind === 'custom');
  const presets = ordered.filter((provider) => provider.kind === 'preset');
  for (const provider of customs) {
    if (chosen.size >= MAX_VISIBLE_PROVIDERS) break;
    chosen.add(provider.id);
  }
  for (const provider of presets) {
    if (chosen.size >= MAX_VISIBLE_PROVIDERS) break;
    if (provider.configured) chosen.add(provider.id);
  }
  for (const provider of presets) {
    if (chosen.size >= MAX_VISIBLE_PROVIDERS) break;
    chosen.add(provider.id);
  }
  return ordered.filter((provider) => chosen.has(provider.id));
}

function tileStatus(
  provider: ProviderSettingsView,
  catalog: ProviderCatalogView | undefined,
): { cls: string; label: string } {
  if (!provider.configured) return { cls: 'is-idle', label: '未配置' };
  if (catalog?.error) return { cls: 'is-err', label: '连接失败' };
  if (catalog?.configured) return { cls: 'is-ok', label: '已连接' };
  return { cls: 'is-ok', label: '已配置' };
}

/**
 * 保存回来后同步草稿：这次发出去的、或者原本就没改过的字段，换成主进程规整后的值
 * （比如思考强度会删掉取消勾选的模型、补上新会话模型的档位）。
 * 保存期间又改过的、没填完整这次没发的，留着草稿；和保存结果等价的也不动，免得打断正在输入的文字。
 */
function rebase(
  current: Draft,
  snapshot: Draft,
  patch: ModelSettingsPatch,
  before: ModelSettingsView,
  next: ModelSettingsView,
): Draft {
  const saved = draftFromView(next);
  const clean = draftFromView(before);
  const result: Draft = { ...current, providers: { ...current.providers } };
  for (const key of PREFERENCE_KEYS) {
    const settled = key in patch || samePreference(key, snapshot, clean);
    if (current[key] === snapshot[key] && settled && !samePreference(key, current, saved)) {
      copyField(result, saved, key);
    }
  }
  for (const id of Object.keys(patch.providers ?? {})) {
    if (current.providers[id] === snapshot.providers[id]) result.providers[id] = saved.providers[id];
  }
  return result;
}

function copyField<K extends keyof Draft>(target: Draft, source: Draft, key: K) {
  target[key] = source[key];
}

/** 归档会话属于哪个仓库；自由对话单独说一声。仓库已经不在了也给个说法。 */
function workspaceLabel(workspaces: WorkspaceView[], workspaceId: string | null): string {
  if (!workspaceId) return '自由对话';
  const workspace = workspaces.find((item) => item.id === workspaceId);
  return workspace ? (workspaceLabels(workspaces).get(workspace.id) ?? workspace.name) : '未知仓库';
}

