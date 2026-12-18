import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionView, WorkspaceView } from '../../../../src/desktop/protocol.ts';
import { createSession, getMe, getModels, listPhoneSessions, listWorkspaces, logout, setSessionModel, type MeView, type ModelsView } from './api.ts';
import { watchUnpaired } from './auth-watch.ts';
import { HomeScreen } from './HomeScreen.tsx';
import { isNetworkError, pairingCodeFromHash } from './logic.ts';
import { PairScreen } from './PairScreen.tsx';
import { SessionScreen } from './SessionScreen.tsx';
import { Sheet } from './Sheet.tsx';

/** 首页多久刷新一次会话列表（页面在前台时）。 */
const POLL_MS = 4000;

type Phase = 'booting' | 'unpaired' | 'ready';

/** 地址栏的 #/s/<id> 就是打开哪个会话；其余是首页。用 hash，手机的返回键自然就是回首页。 */
function sessionIdFromHash(hash: string): string | null {
  const match = /^#\/s\/([A-Za-z0-9_-]+)/.exec(hash);
  return match ? match[1]! : null;
}

export function MobileApp() {
  const [phase, setPhase] = useState<Phase>('booting');
  const [notice, setNotice] = useState('');
  const [me, setMe] = useState<MeView | null>(null);
  const [sessions, setSessions] = useState<SessionView[] | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceView[]>([]);
  const [models, setModels] = useState<ModelsView>({ defaultModel: '', enabled: [] });
  const [offline, setOffline] = useState(false);
  const [route, setRoute] = useState(() => sessionIdFromHash(location.hash));
  const [picking, setPicking] = useState(false);
  const [startError, setStartError] = useState('');
  // 扫码进来带的配对码。读到就从地址里抹掉：别留在历史记录和分享出去的链接里。
  const [pairCode, setPairCode] = useState(() => pairingCodeFromHash(location.hash));
  const phaseRef = useRef<Phase>('booting');
  phaseRef.current = phase;
  // 拉列表时要告诉电脑此刻打开着哪个会话：它可能不在手机首页会显示的那些里。
  const routeRef = useRef(route);
  routeRef.current = route;

  const refreshSessions = useCallback(async () => {
    try {
      const list = await listPhoneSessions(routeRef.current ?? undefined);
      setSessions(list);
      setOffline(false);
      // 有会话在等确认时顺带刷新设备状态：确认码刚在电脑上设好或解锁，抽屉里的提示要跟上。
      if (list.some((item) => item.activeRun?.waiting)) void getMe().then((status) => status && setMe(status), () => undefined);
    } catch (caught) {
      if (isNetworkError(caught)) setOffline(true);
    }
  }, []);

  const refreshMe = useCallback(() => {
    void getMe().then((status) => status && setMe(status), () => undefined);
  }, []);

  /** 看这台设备认不认得；认得就进首页。 */
  const boot = useCallback(async () => {
    try {
      const status = await getMe();
      if (!status) {
        setPhase('unpaired');
        return;
      }
      setMe(status);
      const [list, spaces, choices] = await Promise.all([listPhoneSessions(routeRef.current ?? undefined), listWorkspaces(), getModels().catch(() => undefined)]);
      setSessions(list);
      setWorkspaces(spaces);
      if (choices) setModels(choices);
      setOffline(false);
      setPhase('ready');
    } catch (caught) {
      // 连不上：进配对页让人看到原因，而不是白屏。
      setNotice(isNetworkError(caught) ? '连不上电脑上的小黑。电脑开着吗？手机上的 Tailscale 开了吗？' : (caught as Error).message);
      setPhase('unpaired');
    }
  }, []);

  useEffect(() => {
    if (pairCode) history.replaceState(null, '', location.pathname);
    void boot();
    // 只在第一次打开时看一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boot]);

  // 任何请求被告知「不认识你」（电脑上把这台手机移除了）：回到配对页。
  useEffect(
    () =>
      watchUnpaired(() => {
        if (phaseRef.current !== 'ready') return;
        setNotice('这台手机已经被移除，或者登录失效了。请重新配对');
        setPhase('unpaired');
      }),
    [],
  );

  useEffect(() => {
    const onHash = () => {
      const next = sessionIdFromHash(location.hash);
      routeRef.current = next;
      setRoute(next);
      // 换了打开的会话：马上按新的会话拉一次列表，别等下一次轮询。会话不在列表里时（比如从通知点进来）靠这次补上。
      if (phaseRef.current === 'ready') void refreshSessions();
      // 页面已经开着时又扫了一次码：只是 # 后面变了，页面不会重新加载，在这里接住。
      const code = pairingCodeFromHash(location.hash);
      if (code) {
        history.replaceState(null, '', location.pathname);
        if (phaseRef.current === 'unpaired') setPairCode(code);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [refreshSessions]);

  // 页面在前台时定时刷新列表；回到前台马上刷一次。
  useEffect(() => {
    if (phase !== 'ready') return;
    const tick = () => {
      if (document.visibilityState === 'visible') void refreshSessions();
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('online', tick);
    };
  }, [phase, refreshSessions]);

  const openSession = (id: string) => {
    location.hash = `#/s/${id}`;
  };
  const goHome = () => {
    // 从首页点进来的，返回就是退一步；直接从链接打开的没有上一步，换成首页。
    if (history.length > 1 && route) history.back();
    else location.hash = '#/';
  };

  async function startSession(workspaceId: string | null) {
    setStartError('');
    try {
      const created = await createSession(workspaceId);
      setPicking(false);
      await refreshSessions();
      openSession(created.id);
    } catch (caught) {
      setStartError(isNetworkError(caught) ? '连不上电脑上的小黑' : (caught as Error).message);
    }
  }

  async function leave() {
    try {
      await logout();
    } catch {
      // 退出失败（比如这会儿连不上）：本地照样退出，令牌在电脑上手动移除。
    }
    setNotice('已退出这台手机');
    setSessions(null);
    setPhase('unpaired');
  }

  if (phase === 'booting') return <p className="m-boot">正在连接…</p>;
  if (phase === 'unpaired') {
    return (
      <PairScreen
        initialCode={pairCode}
        {...(notice ? { notice } : {})}
        onPaired={() => {
          setNotice('');
          setPhase('booting');
          void boot();
        }}
      />
    );
  }
  if (!sessions) return <p className="m-boot">正在读取会话…</p>;

  return (
    <div className="m-app">
      {route ? (
        <SessionScreen
          key={route}
          sessionId={route}
          session={sessions.find((item) => item.id === route)}
          workspaces={workspaces}
          me={me}
          onBack={goHome}
          onChanged={() => void refreshSessions()}
          onMeChanged={refreshMe}
          models={models}
          onModelsNeeded={() => void getModels().then(setModels, () => undefined)}
          onPickModel={async (sessionId, ref) => {
            try {
              await setSessionModel(sessionId, ref);
              await refreshSessions();
              return null;
            } catch (caught) {
              return isNetworkError(caught) ? '连不上电脑上的小黑，稍后再试' : (caught as Error).message;
            }
          }}
        />
      ) : (
        <HomeScreen
          sessions={sessions}
          workspaces={workspaces}
          me={me}
          offline={offline}
          onOpen={openSession}
          onNew={() => {
            setStartError('');
            setPicking(true);
          }}
          onLogout={leave}
        />
      )}
      {picking ? (
        <Sheet title="在哪里开始" onClose={() => setPicking(false)}>
          <ul className="m-pick">
            <li>
              <button type="button" onClick={() => void startSession(null)}>
                <strong>自由对话</strong>
                <span>不读写本地文件，可以联网搜索</span>
              </button>
            </li>
            {workspaces.map((workspace) => (
              <li key={workspace.id}>
                <button type="button" onClick={() => void startSession(workspace.id)}>
                  <strong>{workspace.name}</strong>
                  <span>{workspace.path}</span>
                </button>
              </li>
            ))}
          </ul>
          {startError ? <p className="m-error">{startError}</p> : null}
          {workspaces.length === 0 ? <p className="m-hint">要在某个仓库里干活，先在电脑上的小黑里添加这个仓库。</p> : null}
        </Sheet>
      ) : null}
    </div>
  );
}
