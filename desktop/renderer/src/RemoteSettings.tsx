import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RemotePairingView, RemoteStatusView } from '../../../src/desktop/protocol.ts';
import { createPairing, getRemote, removeRemoteDevice, setConfirmCode, setRemoteEnabled, unlockRemote } from './remote-api.ts';
import { encodeQr } from './remote-qr.ts';
import { fullTime } from './session-time.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

/** 配对面板开着时多久刷新一次状态：手机一配上，面板要马上收起、设备列表马上多一行。 */
const FAST_POLL_MS = 2000;
const IDLE_POLL_MS = 10_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 设置页的「手机」一节：开关、添加手机（二维码）、已配对的设备、确认码。
 * 状态都在 Host 里（remote.json），所以浏览器预览里也能用。
 */
export function RemoteSettings() {
  const [status, setStatus] = useState<RemoteStatusView | null>(null);
  const [pairing, setPairing] = useState<RemotePairingView | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const knownDevices = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await getRemote();
      if (!alive.current) return;
      setStatus(next);
      setError('');
      // 配对面板开着时设备多了一台，说明手机配上了：收起面板。
      if (knownDevices.current !== null && next.devices.length > knownDevices.current) {
        const added = next.devices.at(-1);
        setPairing(null);
        setNotice(added ? `已添加「${added.name}」` : '已添加手机');
      }
      knownDevices.current = next.devices.length;
    } catch (caught) {
      if (alive.current) setError(errorText(caught));
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), pairing ? FAST_POLL_MS : IDLE_POLL_MS);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
    };
  }, [refresh, pairing]);

  async function run(action: () => Promise<RemoteStatusView | void>, done?: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await action();
      if (next && alive.current) {
        setStatus(next);
        knownDevices.current = next.devices.length;
      }
      if (done && alive.current) setNotice(done);
    } catch (caught) {
      if (alive.current) setError(errorText(caught));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  const toggle = () =>
    run(async () => {
      const next = await setRemoteEnabled(!status?.enabled);
      if (!next.enabled) setPairing(null);
      return next;
    });
  const startPairing = () =>
    run(async () => {
      knownDevices.current = status?.devices.length ?? 0;
      setPairing(await createPairing());
    });

  return (
    <SettingsBlock
      title="手机"
      hint="用手机看小黑在做什么、给它发话、批确认。手机和这台电脑要在同一个 Tailscale 网络里，电脑开着、小黑在运行时才连得上。手机发起的任务，确认模式最高到「自动」；带红色风险提示的确认要输下面设的确认码；「以后都允许」只能在电脑上点。"
    >
      <div className="settings-card">
        {error ? (
          <p className="remote-line is-bad" role="alert">
            {error}
          </p>
        ) : null}
        {!status && !error ? <p className="remote-line">正在读取…</p> : null}

        {status ? (
          <>
            <div className="remote-row">
              <div className="remote-main">
                <strong>允许手机连接</strong>
                <span className="remote-sub">
                  {status.listening && status.url ? (
                    <>
                      监听中：<code>{status.url}</code>
                    </>
                  ) : status.enabled ? (
                    status.error ?? '正在启动…'
                  ) : status.address ? (
                    <>已找到 Tailscale 地址 <code>{status.address}</code>，没有开启</>
                  ) : (
                    '没有开启。也没找到 Tailscale 地址，先在这台电脑上装好并登录 Tailscale'
                  )}
                </span>
              </div>
              <button
                type="button"
                className={`toggle${status.enabled ? ' is-on' : ''}`}
                role="switch"
                aria-checked={status.enabled}
                aria-label={status.enabled ? '关闭手机连接' : '开启手机连接'}
                disabled={busy}
                onClick={() => void toggle()}
              >
                <i />
              </button>
            </div>

            {status.enabled && status.listening ? (
              <>
                {status.appUrl ? (
                  <div className="remote-row">
                    <div className="remote-main">
                      <strong>手机 App（Android）</strong>
                      <span className="remote-sub">
                        在手机浏览器打开 <code>{status.appUrl}</code> 下载安装，安装时要允许「安装未知来源应用」。装好后打开，填上面的监听地址。
                      </span>
                    </div>
                  </div>
                ) : null}
                <div className="remote-row">
                  <div className="remote-main">
                    <strong>已连接的手机</strong>
                    <span className="remote-sub">
                      {status.devices.length === 0 ? '还没有手机。点右边的按钮，用手机扫二维码。' : `${status.devices.length} 台`}
                    </span>
                  </div>
                  <button type="button" className="settings-button" disabled={busy} onClick={() => void startPairing()}>
                    {pairing ? '重新生成' : '添加手机'}
                  </button>
                </div>

                {pairing ? <PairingPanel pairing={pairing} onClose={() => setPairing(null)} /> : null}

                {status.devices.length > 0 ? (
                  <ul className="remote-devices">
                    {status.devices.map((device) => (
                      <li key={device.id}>
                        <div className="remote-main">
                          <strong>{device.name}</strong>
                          <span className="remote-sub" title={`配对于 ${fullTime(device.createdAt)}`}>
                            最近在线 {fullTime(device.lastSeenAt)}
                          </span>
                        </div>
                        <RemoveButton disabled={busy} onConfirm={() => void run(() => removeRemoteDevice(device.id), `已移除「${device.name}」`)} />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : null}

            <ConfirmCodeRow
              status={status}
              busy={busy}
              onSet={(code) => run(() => setConfirmCode(code), '确认码已设置')}
              onUnlock={() => run(() => unlockRemote(), '已解锁')}
            />
          </>
        ) : null}

        {notice ? (
          <p className="remote-line is-ok" role="status">
            {notice}
          </p>
        ) : null}
      </div>
    </SettingsBlock>
  );
}

/** 配对面板：二维码、配对码、倒计时。手机扫码直接配上；扫不了就在手机页面里输配对码。 */
function PairingPanel({ pairing, onClose }: { pairing: RemotePairingView; onClose(): void }) {
  const qr = useMemo(() => encodeQr(pairing.pairUrl), [pairing.pairUrl]);
  const [left, setLeft] = useState(() => secondsLeft(pairing.expiresAt));
  useEffect(() => {
    setLeft(secondsLeft(pairing.expiresAt));
    const timer = window.setInterval(() => setLeft(secondsLeft(pairing.expiresAt)), 1000);
    return () => window.clearInterval(timer);
  }, [pairing.expiresAt]);
  const expired = left <= 0;
  const quiet = 4;
  const side = qr.size + quiet * 2;

  return (
    <div className="remote-pairing">
      <svg
        className={`remote-qr${expired ? ' is-expired' : ''}`}
        viewBox={`0 0 ${side} ${side}`}
        role="img"
        aria-label="配对二维码"
        shapeRendering="crispEdges"
      >
        <rect width={side} height={side} fill="#fff" />
        <path d={qr.path} transform={`translate(${quiet} ${quiet})`} fill="#000" />
      </svg>
      <div className="remote-pairing-text">
        <p className="remote-code" aria-label="配对码">
          {pairing.code.slice(0, 4)} {pairing.code.slice(4)}
        </p>
        <p className="remote-sub">
          {expired ? '已过期，点「重新生成」。' : `用手机扫码，或者在手机打开 ${pairing.url} 输入配对码。${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 后过期，只能用一次。`}
        </p>
        <button type="button" className="mcp-link" onClick={onClose}>
          收起
        </button>
      </div>
    </div>
  );
}

function secondsLeft(expiresAt: string): number {
  return Math.max(0, Math.round((Date.parse(expiresAt) - Date.now()) / 1000));
}

/** 移除要点两下：设备令牌一删，那台手机马上被踢下线。 */
function RemoveButton({ onConfirm, disabled }: { onConfirm(): void; disabled: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      className={`mcp-link is-danger${armed ? ' is-armed' : ''}`}
      disabled={disabled}
      onClick={() => (armed ? onConfirm() : setArmed(true))}
    >
      {armed ? '再点一次移除' : '移除'}
    </button>
  );
}

function ConfirmCodeRow({
  status,
  busy,
  onSet,
  onUnlock,
}: {
  status: RemoteStatusView;
  busy: boolean;
  onSet(code: string): Promise<void>;
  onUnlock(): Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [code, setCode] = useState('');
  const showForm = editing || !status.confirmCodeSet;
  return (
    <div className="remote-row is-column">
      <div className="remote-main">
        <strong>确认码</strong>
        <span className={`remote-sub${status.locked ? ' is-bad' : ''}`}>
          {status.locked
            ? '连续输错太多次，已锁定：手机上放行不了带风险提示的确认。解锁后可以继续用原来的码。'
            : status.confirmCodeSet
              ? '已设置。手机上放行高风险操作时要输入，连续输错 5 次会锁定。'
              : '还没设置。没设之前，手机上放行不了带红色风险提示的确认（拒绝不受影响）。'}
        </span>
      </div>
      <div className="remote-code-actions">
        {status.locked ? (
          <button type="button" className="settings-button" disabled={busy} onClick={() => void onUnlock()}>
            解锁
          </button>
        ) : null}
        {showForm ? (
          <form
            className="remote-code-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (code.length !== 6) return;
              void onSet(code).then(() => {
                setCode('');
                setEditing(false);
              });
            }}
          >
            <input
              className="settings-input remote-code-input"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              inputMode="numeric"
              autoComplete="off"
              placeholder="6 位数字"
              aria-label="新的确认码"
              maxLength={6}
            />
            <button type="submit" className="settings-button" disabled={busy || code.length !== 6}>
              {status.confirmCodeSet ? '更换确认码' : '设置确认码'}
            </button>
            {status.confirmCodeSet ? (
              <button type="button" className="mcp-link" onClick={() => setEditing(false)}>
                取消
              </button>
            ) : null}
          </form>
        ) : (
          <button type="button" className="settings-button is-quiet" onClick={() => setEditing(true)}>
            更换
          </button>
        )}
      </div>
    </div>
  );
}
