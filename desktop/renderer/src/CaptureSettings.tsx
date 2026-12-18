import { useEffect, useState } from 'react';
import type {
  CaptureOcrEngine,
  CaptureSettings as Settings,
  CaptureState,
  CaptureStatus,
} from '../../../src/desktop/protocol.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

const STATE_LABEL: Record<CaptureState, string> = {
  unsupported: '不可用',
  off: '已关闭',
  ready: '就绪',
  capturing: '截图中',
  failed: '出错了',
};

/** 状态点借划词那套样式：就绪是绿的，出错是红的。 */
const STATE_DOT: Record<CaptureState, string> = {
  unsupported: '',
  off: '',
  ready: ' is-running',
  capturing: ' is-loading',
  failed: ' is-failed',
};

const ENGINE_OPTIONS: { value: CaptureOcrEngine; label: string }[] = [
  { value: 'auto', label: '自动：先用 PP-OCR，失败回退系统 OCR' },
  { value: 'paddle', label: 'PP-OCR（离线模型，中英混排更准）' },
  { value: 'windows', label: '系统自带 OCR（零依赖，小字和灰字差一些）' },
];

/**
 * 设置页的「截图」分组：总开关、快捷键、识别方式和 OCR 引擎，外加一段使用说明。
 * 状态来自主进程；浏览器预览里只显示一句说明。
 */
export function CaptureSettings() {
  const bridge = window.xiaoheiDesktop;
  const [status, setStatus] = useState<CaptureStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!bridge) return;
    void bridge.getCaptureStatus().then(setStatus).catch(showError);
    return bridge.onCaptureStatus(setStatus);
  }, [bridge]);

  function showError(caught: unknown) {
    setError(caught instanceof Error ? caught.message : String(caught));
  }

  async function update(patch: Partial<Settings>) {
    if (!bridge) return;
    setSaving(true);
    setError('');
    try {
      setStatus(await bridge.updateCaptureSettings(patch));
    } catch (caught) {
      showError(caught);
    } finally {
      setSaving(false);
    }
  }

  const supported = Boolean(bridge) && status?.state !== 'unsupported';

  return (
    <>
      {!bridge ? <p className="settings-notice">截图只在小黑桌面客户端里可用。</p> : null}

      {error ? (
        <div className="error-banner settings-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>关闭</button>
        </div>
      ) : null}

      <SettingsBlock
        title="截图"
        hint="按快捷键冻结整屏画面，鼠标移动时自动框出窗口和窗口里的控件，点一下选中；也可以直接拖一个框。截图只在本机处理，不上传。"
        aside={
          status ? (
            <span className={`selection-state${STATE_DOT[status.state]}`}>
              <i aria-hidden="true" />
              {STATE_LABEL[status.state]}
            </span>
          ) : null
        }
      >
        {bridge && status ? (
          <div className="settings-card" aria-label="截图设置">
            <div className="settings-row">
              <div className="settings-text">
                <strong>启用截图</strong>
                <span>{enabledHint(status)}</span>
                {status.error ? <span className="settings-danger">{status.error}</span> : null}
              </div>
              <Toggle
                label="启用截图"
                checked={status.enabled}
                disabled={!supported || saving}
                onChange={(enabled) => void update({ enabled })}
              />
            </div>

            <label className="settings-row is-field">
              <span className="settings-text">
                <strong>全局快捷键</strong>
                <span>Electron 的写法：CommandOrControl / Alt / Shift 加字母或数字。默认 Alt + A。改完按回车或点别处生效。</span>
              </span>
              <input
                className="settings-input"
                type="text"
                value={status.shortcut}
                disabled={!supported || saving}
                aria-label="截图快捷键"
                onChange={(event) => setStatus({ ...status, shortcut: event.target.value })}
                onBlur={(event) => {
                  const next = event.target.value.trim();
                  if (next && next !== status.shortcut) void update({ shortcut: next });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </label>

            <div className="settings-row">
              <div className="settings-text">
                <strong>自动识别窗口和控件</strong>
                <span>
                  鼠标移动时高亮窗口、面板和控件，点一下就选中。关掉后只能手动拖框。控件级识别靠系统的无障碍接口，只读，不碰别的应用。
                </span>
              </div>
              <Toggle
                label="自动识别窗口和控件"
                checked={status.snap}
                disabled={!supported || saving}
                onChange={(snap) => void update({ snap })}
              />
            </div>

            <div className="settings-row">
              <div className="settings-text">
                <strong>截图时隐藏小黑的窗口</strong>
                <span>
                  默认不藏：截图是全局的，在小黑自己的页面上也能截。打开后抓屏前会把主窗口、划词浮窗和贴图先藏起来，
                  截完再放回去（这时就截不到小黑自己了）。
                </span>
              </div>
              <Toggle
                label="截图时隐藏小黑的窗口"
                checked={status.hideSelf}
                disabled={!supported || saving}
                onChange={(hideSelf) => void update({ hideSelf })}
              />
            </div>

            <label className="settings-row is-field">
              <span className="settings-text">
                <strong>OCR 引擎</strong>
                <span>
                  当前可用：{status.ocr === 'paddle' ? 'PP-OCR' : status.ocr === 'windows' ? '系统 OCR' : '还没有可用的引擎'}。
                  两个引擎都在本机跑，图片不会离开这台电脑。
                </span>
              </span>
              <select
                className="settings-select"
                value={status.ocrEngine}
                disabled={!supported || saving}
                aria-label="OCR 引擎"
                onChange={(event) => void update({ ocrEngine: event.target.value as CaptureOcrEngine })}
              >
                {ENGINE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="settings-row">
              <div className="settings-text">
                <strong>现在就截一张</strong>
                <span>和按快捷键一样。截图期间小黑窗口会先藏起来，截完自动回来。</span>
              </div>
              <button
                type="button"
                className="settings-button"
                disabled={!supported || status.state === 'capturing'}
                onClick={() => void bridge?.startCapture().catch(showError)}
              >
                开始截图
              </button>
            </div>
          </div>
        ) : bridge ? (
          <p className="settings-notice">正在读取截图状态…</p>
        ) : null}
      </SettingsBlock>

      <SettingsBlock title="使用方法">
        <div className="settings-card settings-usage">
          <ol>
            <li>按快捷键：整屏冻结，鼠标移动时自动高亮窗口或窗口里的一块，滚轮换一层，Tab 也能换。</li>
            <li>单击选中高亮的那块，或者直接拖一个框；方向键微调 1 像素，Shift + 方向键 10 像素。</li>
            <li>工具条：复制（Enter）、保存（Ctrl + S）、贴图、OCR、发给小黑；Esc 取消。</li>
            <li>贴图钉在屏幕上：拖动移动、拖右下角缩放、滚轮放大到原始像素；「最前」能盖住全屏应用。</li>
            <li>OCR 出来的文字可以直接复制、贴成便签，或者发给小黑。</li>
          </ol>
        </div>
      </SettingsBlock>
    </>
  );
}

function enabledHint(status: CaptureStatus): string {
  switch (status.state) {
    case 'unsupported':
      return '截图模块没能加载，检查一下安装是否完整。';
    case 'off':
      return '已关闭，快捷键不注册。';
    case 'ready':
      return status.shortcutRegistered
        ? `就绪，按 ${status.shortcut} 开始截图。`
        : '就绪，但快捷键没注册上（多半被别的应用占了）。';
    case 'capturing':
      return '正在截图：选好区域后用工具条，或者按 Esc 取消。';
    case 'failed':
      return '上一次截图没成功，看看下面的原因。';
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
