import { useEffect, useRef, useState, type FormEvent } from 'react';
import { logoUrl } from '../brand.ts';
import { pairDevice } from './api.ts';
import { cleanPairingCode, guessDeviceName } from './logic.ts';

type PairScreenProps = {
  /** 地址里 #pair= 带来的配对码（扫二维码进来的）。有就自动配对。 */
  initialCode: string;
  /** 为什么回到了这一页：被移除了、第一次打开…… */
  notice?: string;
  onPaired(): void;
};

export function PairScreen({ initialCode, notice, onPaired }: PairScreenProps) {
  const [code, setCode] = useState(initialCode);
  const [name, setName] = useState(() => guessDeviceName(navigator.userAgent));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const autoTried = useRef('');

  async function submit(value: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await pairDevice(value, name.trim());
      onPaired();
    } catch (caught) {
      setError(caught instanceof TypeError ? '连不上电脑上的小黑。电脑开着吗？手机上的 Tailscale 开了吗？' : (caught as Error).message);
      setBusy(false);
    }
  }

  // 扫码进来的：码已经在地址里，直接配对，不让人再点一次。
  // 页面已经开着时再扫一次，地址只是换了 # 后面的部分，页面不会重新加载，所以码变了也要接着试。
  // 同一个码只试一次（StrictMode 下 effect 会跑两遍；失败了也别循环重试，让人看到原因）。
  useEffect(() => {
    if (initialCode.length === 8 && autoTried.current !== initialCode) {
      autoTried.current = initialCode;
      setCode(initialCode);
      void submit(initialCode);
    }
    // submit 每次渲染都是新函数，只看码本身。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCode]);

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (code.length === 8) void submit(code);
  }

  return (
    <main className="m-pair">
      <img className="m-pair-logo" src={logoUrl} alt="" width={72} height={72} />
      <h1>连接电脑上的小黑</h1>
      {notice ? <p className="m-pair-notice">{notice}</p> : null}
      <p className="m-pair-help">
        在电脑上打开小黑：设置 → 手机 → 添加手机，用手机扫二维码。扫不了的话，在下面输入配对码。
      </p>
      <form className="m-pair-form" onSubmit={onSubmit}>
        <label className="m-field">
          <span>配对码</span>
          <input
            className="m-code-input"
            value={code}
            onChange={(event) => setCode(cleanPairingCode(event.target.value))}
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode="text"
            placeholder="8 位字母和数字"
            maxLength={9}
            disabled={busy}
          />
        </label>
        <label className="m-field">
          <span>这台设备叫</span>
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={40} autoComplete="off" disabled={busy} />
        </label>
        {error ? (
          <p className="m-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" className="m-primary" disabled={busy || code.length !== 8}>
          {busy ? '正在连接…' : '连接'}
        </button>
      </form>
    </main>
  );
}
