import { useEffect, useState } from 'react';
import type { LaunchAtLoginStatus } from '../../../src/desktop/protocol.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

/**
 * 设置页的「通用」分组：开机启动开关。默认打开；改了马上写系统启动项并存进 ui-prefs.json。
 * 状态来自主进程；浏览器预览里只显示一句说明。
 */
export function GeneralSettings() {
  const bridge = window.xiaoheiDesktop;
  const [status, setStatus] = useState<LaunchAtLoginStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!bridge) return;
    void bridge.getLaunchAtLogin().then(setStatus).catch(showError);
  }, [bridge]);

  function showError(caught: unknown) {
    setError(caught instanceof Error ? caught.message : String(caught));
  }

  async function update(enabled: boolean) {
    if (!bridge) return;
    setSaving(true);
    setError('');
    try {
      setStatus(await bridge.setLaunchAtLogin(enabled));
    } catch (caught) {
      showError(caught);
    } finally {
      setSaving(false);
    }
  }

  const supported = Boolean(bridge) && status?.supported !== false;

  return (
    <>
      {!bridge ? <p className="settings-notice">开机启动只在小黑桌面客户端里可用。</p> : null}

      {error ? (
        <div className="error-banner settings-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>关闭</button>
        </div>
      ) : null}

      <SettingsBlock
        title="启动"
        hint="开机启动会在登录系统后自动打开小黑，不用每次手动点图标。默认打开；不想开机就自己起来，在这里关掉，马上生效。"
      >
        {bridge && status ? (
          <div className="settings-card" aria-label="启动设置">
            <div className="settings-row">
              <div className="settings-text">
                <strong>开机启动</strong>
                <span>{launchHint(status)}</span>
              </div>
              <Toggle
                label="开机启动"
                checked={status.enabled}
                disabled={!supported || saving}
                onChange={(enabled) => void update(enabled)}
              />
            </div>
          </div>
        ) : bridge ? (
          <p className="settings-notice">正在读取启动设置…</p>
        ) : null}
      </SettingsBlock>
    </>
  );
}

function launchHint(status: LaunchAtLoginStatus): string {
  if (!status.supported) return '当前系统不支持在设置里管理开机启动，需要的话手动把小黑加进启动项。';
  if (!status.enabled) return '已关闭：登录系统后不会自动打开小黑，需要时手动启动。';
  return status.packaged
    ? '已开启：登录系统后会自动打开小黑。'
    : '已开启：开发模式下启动项指向 Electron 和当前项目目录，打包后指向小黑自己。';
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