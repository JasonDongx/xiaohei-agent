import { useEffect, useState } from 'react';
import type { SelectionSettings as Settings, SelectionState, SelectionStatus } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';
import { ModelSelect } from './ModelSelect.tsx';
import { IS_MAC, MOD_KEY } from './platform-keys.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

const STATE_LABEL: Record<SelectionState, string> = {
  unsupported: '暂不支持',
  off: '已关闭',
  loading: '正在启动',
  'waiting-permission': '等待授权',
  running: '运行中',
  failed: '启动失败',
};

/** 划词模型下拉的数据。模型设置还没读到时没有这一项。 */
export type SelectionQuickModel = {
  value: string;
  options: string[];
  /** 「来源/模型 id」→ 模型倍率，显示在模型名后面。 */
  costRatios?: Record<string, string>;
  /** 供应商 id → 显示名，模型下拉按供应商分组。 */
  providerNames?: Record<string, string>;
  onChange(value: string): void;
};

type SelectionSettingsProps = {
  quickModel?: SelectionQuickModel;
};

/**
 * 设置页的「划词」分组：工具栏开关、辅助功能权限、取词方式、划词模型，和一段使用说明。
 * 状态来自主进程；浏览器预览里只显示一句说明。
 */
export function SelectionSettings({ quickModel }: SelectionSettingsProps) {
  const bridge = window.xiaoheiDesktop;
  const [status, setStatus] = useState<SelectionStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!bridge) return;
    const refresh = () => {
      void bridge.getSelectionStatus().then(setStatus).catch(showError);
    };
    refresh();
    const off = bridge.onSelectionStatus(setStatus);
    // 从系统设置授权回来时窗口会重新拿到焦点，顺手刷新一次权限状态。
    window.addEventListener('focus', refresh);
    return () => {
      off();
      window.removeEventListener('focus', refresh);
    };
  }, [bridge]);

  function showError(caught: unknown) {
    setError(caught instanceof Error ? caught.message : String(caught));
  }

  async function update(patch: Partial<Settings>) {
    if (!bridge) return;
    setSaving(true);
    setError('');
    try {
      setStatus(await bridge.updateSelectionSettings(patch));
    } catch (caught) {
      showError(caught);
    } finally {
      setSaving(false);
    }
  }

  const supported = Boolean(bridge) && status?.state !== 'unsupported';
  const holder = status?.permissionApp || '小黑';

  return (
    <>
      {!bridge ? (
        <p className="settings-notice">划词只在小黑桌面客户端（macOS / Windows）里可用。</p>
      ) : null}

      {error ? (
        <div className="error-banner settings-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>关闭</button>
        </div>
      ) : null}

      <SettingsBlock
        title="划词工具栏"
        hint="翻译：中文译成英文，其他语言译成中文，只选一个单词时附上音标和常见义项。解释：一两句话讲清一个名词或一句话，按选中文字所在的应用判断领域。追问：基于选中文字连续提问。"
        aside={
          status ? (
            <span className={`selection-state is-${status.state}`}>
              <i aria-hidden="true" />
              {STATE_LABEL[status.state]}
            </span>
          ) : null
        }
      >
        {bridge && status ? (
          <div className="settings-card" aria-label="划词设置">
            <div className="settings-row">
              <div className="settings-text">
                <strong>启用划词工具栏</strong>
                <span>{enabledHint(status)}</span>
                {status.error ? <span className="settings-danger">{status.error}</span> : null}
              </div>
              <Toggle
                label="启用划词工具栏"
                checked={status.enabled}
                disabled={!supported || saving}
                onChange={(enabled) => void update({ enabled })}
              />
            </div>

            {quickModel ? (
              <label className="settings-row">
                <span className="settings-text">
                  <strong>划词模型</strong>
                  <span>翻译、解释和「问小黑」都用它，跟会话模型分开配。首字越快越好，别选 claude-kr-*。</span>
                </span>
                <ModelSelect
                  value={quickModel.value}
                  options={quickModel.options}
                  costRatios={quickModel.costRatios}
                  providerNames={quickModel.providerNames}
                  onChange={quickModel.onChange}
                />
              </label>
            ) : null}

            {IS_MAC ? (
              <div className="settings-row is-stacked">
                <div className="settings-row-head">
                  <div className="settings-text">
                    <strong>辅助功能权限</strong>
                    <span>读取其他应用里选中的文字需要这个权限。选中的文字只有在你点翻译、解释或提问时才会发给模型。</span>
                  </div>
                  <span className={`permission-badge${status.trusted ? ' is-ok' : ''}`}>
                    <Icon name={status.trusted ? 'check' : 'alert'} />
                    {status.trusted ? '已授权' : '未授权'}
                  </span>
                </div>
                {supported ? (
                  <div className="permission-help">
                    {status.packaged ? (
                      <p>
                        在 <b>系统设置 › 隐私与安全性 › 辅助功能</b> 里打开「小黑」。授权后不用重启。
                        {status.trusted
                          ? null
                          : ' 如果列表里「小黑」已经是打开的，这里仍显示未授权，说明那条授权属于签名不同的旧版本：选中它点 − 删掉，再点 + 把「应用程序」里的小黑加回来。'}
                      </p>
                    ) : (
                      <p>
                        开发模式下，权限记在启动小黑的应用上，当前是「<b>{holder}</b>」，所以列表里找不到「小黑」是正常的。
                        {status.trusted
                          ? `「${holder}」已经有权限，划词可以直接用。`
                          : `在 系统设置 › 隐私与安全性 › 辅助功能 里打开「${holder}」；列表里没有就点 + 把它加进去。授权后不用重启。`}
                      </p>
                    )}
                    <div className="permission-actions">
                      <button type="button" className="settings-button" onClick={() => void bridge.openAccessibilitySettings().catch(showError)}>
                        打开系统设置
                      </button>
                      <button type="button" className="settings-button is-quiet" onClick={() => void bridge.revealPermissionApp().catch(showError)}>
                        在访达中显示「{holder}」
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="settings-row is-stacked">
                <div className="settings-text">
                  <strong>系统限制</strong>
                  <span>
                    Windows 上读选中的文字不需要授权。但以管理员身份运行的窗口（任务管理器、部分启动器）里划词检测不到，这是系统限制。
                    选中的文字只有在你点翻译、解释或提问时才会发给模型。
                  </span>
                </div>
              </div>
            )}

            <div className="settings-row">
              <div className="settings-text">
                <strong>悬停翻译</strong>
                <span>
                  鼠标停在工具栏的翻译图标上就自动开始翻译，不用点。关掉后要点击才开始。
                </span>
              </div>
              <Toggle
                label="悬停翻译"
                checked={status.hoverTranslate}
                disabled={!supported || saving}
                onChange={(hoverTranslate) => void update({ hoverTranslate })}
              />
            </div>

            <div className="settings-row">
              <div className="settings-text">
                <strong>读不到时用 {MOD_KEY}C 取词</strong>
                <span>
                  {IS_MAC
                    ? '有些应用不提供选中文字，打开后会模拟 ⌘C 去取。代价是每次划词都可能覆盖剪贴板，默认关闭。'
                    : '有些应用读不到选中文字，打开后会模拟 Ctrl+C 去取。剪贴板会先存后还原，但中途可能被打断，默认关闭。'}
                </span>
              </div>
              <Toggle
                label={`读不到时用 ${MOD_KEY}C 取词`}
                checked={status.clipboardFallback}
                disabled={!supported || saving}
                onChange={(clipboardFallback) => void update({ clipboardFallback })}
              />
            </div>
          </div>
        ) : bridge ? (
          <p className="settings-notice">正在读取划词状态…</p>
        ) : null}
      </SettingsBlock>

      <SettingsBlock title="使用方法">
        <div className="settings-card settings-usage">
          <ol>
            <li>在任意应用里用鼠标选中文字，光标旁会出现工具栏：翻译、解释、问…、复制。</li>
            <li>鼠标停在「翻译」上会自动开始（可在上面关掉），点「解释」立刻展开，内容边生成边显示。</li>
            <li>卡片底部的输入框可以继续追问；按 Enter 发送，Shift + Enter 换行。</li>
            <li>需要读代码或动手时点「转到小黑」，选中文字和问答会填进会话输入框。</li>
            <li>按 Esc 或点卡片外面关闭。在小黑自己的窗口里选中文字不会弹出工具栏。</li>
          </ol>
        </div>
      </SettingsBlock>
    </>
  );
}

function enabledHint(status: SelectionStatus): string {
  switch (status.state) {
    case 'unsupported':
      return '划词目前只支持 macOS 和 Windows。';
    case 'off':
      return '已关闭，选中文字时不会弹出工具栏。';
    case 'loading':
      return '正在加载取词模块。';
    case 'waiting-permission':
      return '还没有辅助功能权限，授权后会自动启动。';
    case 'running':
      return '正在运行，去其他应用里选中一段文字试试。';
    case 'failed':
      return '取词模块没能启动，可以关掉再打开重试。';
  }
}

function Toggle(props: { label: string; checked: boolean; disabled?: boolean; onChange(checked: boolean): void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={props.label}
      aria-checked={props.checked}
      disabled={props.disabled}
      className={`toggle${props.checked ? ' is-on' : ''}`}
      onClick={() => props.onChange(!props.checked)}
    >
      <i aria-hidden="true" />
    </button>
  );
}
