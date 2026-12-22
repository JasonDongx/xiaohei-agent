import { useEffect, useState } from 'react';
import type {
  AppUpdateCheck,
  AppUpdateLastResult,
  AppUpdatePhase,
  AppUpdateProgress,
  AppUpdateView,
} from '../../../src/desktop/protocol.ts';
import { Icon, type IconName } from './Icon.tsx';
import { SettingsBlock } from './SettingsBlock.tsx';

type UpdateSettingsProps = {
  /** Host 的构建时刻和启动时刻，和版本信息一起显示在「关于」里。 */
  buildInfo?: { builtAt: string; startedAt: string };
};

type Step = {
  phase: AppUpdatePhase;
  state: AppUpdateProgress['state'];
  detail?: string;
  error?: string;
};

/** 更新过程的阶段顺序，步骤列表按这个排。stash / restore 只在有未提交改动时出现。 */
const PHASES: readonly AppUpdatePhase[] = ['stash', 'pull', 'restore', 'deps', 'build', 'pack', 'install'];
const PHASE_LABEL: Record<AppUpdatePhase, string> = {
  stash: '暂存本地改动',
  pull: '拉取最新代码',
  restore: '恢复本地改动',
  deps: '安装依赖',
  build: '构建',
  pack: '打包并签名',
  install: '替换安装包并重启',
};
const STEP_ICON: Record<AppUpdateProgress['state'], IconName> = {
  running: 'loader',
  done: 'check',
  skipped: 'minus',
  failed: 'alert',
};
/** 提交列表最多列这么多条，剩下的折成一句。 */
const COMMITS_SHOWN = 5;

/**
 * 设置页「关于」里的应用更新：检查本地仓库落后远端多少、一键拉代码构建打包，退出后替换安装包再重启。
 * 准备阶段的进度由主进程按阶段推过来（app-update:progress），步骤列表跟着亮。
 */
export function UpdateSettings({ buildInfo }: UpdateSettingsProps) {
  const bridge = window.xiaoheiDesktop;
  const [view, setView] = useState<AppUpdateView | null>(null);
  const [repoDraft, setRepoDraft] = useState('');
  const [savingRepo, setSavingRepo] = useState(false);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<AppUpdateCheck | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge
      .getAppUpdate()
      .then((value) => {
        if (!active) return;
        setView(value);
        setRepoDraft(value.repoPath);
      })
      .catch((caught) => {
        if (active) setError(errorText(caught));
      });
    const off = bridge.onAppUpdateProgress((progress) => {
      setSteps((current) => upsertStep(current, progress));
    });
    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  if (!bridge) {
    return (
      <SettingsBlock
        title="应用更新"
        hint="从本地仓库拉最新代码，重新构建并打包，再替换安装包。"
      >
        <div className="settings-card">
          <p className="app-update-note">应用更新只在小黑桌面客户端里可用。</p>
        </div>
      </SettingsBlock>
    );
  }

  const busy = checking || preparing || installing;
  const repoChanged = Boolean(view && repoDraft.trim() !== view.repoPath);
  const hasUpdate = Boolean(check && check.behind > 0);
  const diverged = Boolean(check && check.ahead > 0 && check.behind > 0);
  // 已是最新也可以重新打包；本地未提交的改动会自动 stash、分叉的提交会自动变基，都不拦。
  const canBuild = Boolean(view?.packaged && check && !busy);

  async function saveRepo() {
    if (!bridge) return;
    setSavingRepo(true);
    setError('');
    try {
      const value = await bridge.setAppUpdateRepo(repoDraft);
      setView(value);
      setRepoDraft(value.repoPath);
      setCheck(null);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSavingRepo(false);
    }
  }

  async function runCheck() {
    if (!bridge) return;
    setChecking(true);
    setError('');
    setSteps([]);
    setCheck(null);
    try {
      setCheck(await bridge.checkAppUpdate());
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setChecking(false);
    }
  }

  async function updateAndRestart() {
    if (!bridge) return;
    setPreparing(true);
    setError('');
    setSteps([]);
    try {
      await bridge.prepareAppUpdate();
      setPreparing(false);
      setInstalling(true);
      setSteps((current) => upsertStep(current, { phase: 'install', state: 'running' }));
      // 主进程启动安装进程后会退出小黑；新版本装好自动打开，这个调用可能等不到返回。
      await bridge.installAppUpdate();
    } catch (caught) {
      setPreparing(false);
      setInstalling(false);
      setError(errorText(caught));
      // 主进程记下了失败的「上次更新」，重新读一遍把结果行刷出来。
      void bridge
        .getAppUpdate()
        .then(setView)
        .catch(() => undefined);
    }
  }

  const status = statusText({ checking, preparing, installing, view, check });
  const blockReason = stuckReason(view, check);

  return (
    <>
      <SettingsBlock
        title="应用更新"
        hint="从本地仓库拉最新代码，重新构建并打包；替换安装包后自动重启。本地未提交的改动会先暂存、拉完再恢复，已提交没推送的提交会自动变基到远端后面，都不会丢。更新会打断正在跑的任务。"
        aside={
          <button
            type="button"
            className="settings-button is-quiet"
            disabled={busy || !view?.repoValid || repoChanged}
            onClick={() => void runCheck()}
          >
            {checking ? '检查中…' : '检查更新'}
          </button>
        }
      >
        <div className="settings-card">
          <div className="settings-row is-stacked is-field">
            <div className="settings-text">
              <strong>仓库路径</strong>
              <span>小黑从这里取最新代码。填 git 仓库目录，子目录会自动归到仓库根。</span>
            </div>
            <div className="settings-field-row">
              <input
                className="settings-input"
                spellCheck={false}
                value={repoDraft}
                aria-label="仓库路径"
                onChange={(event) => setRepoDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && repoChanged && !savingRepo && !busy) void saveRepo();
                }}
              />
              <button
                type="button"
                className="settings-button is-quiet"
                disabled={!repoChanged || savingRepo || busy}
                onClick={() => void saveRepo()}
              >
                {savingRepo ? '保存中…' : '保存'}
              </button>
            </div>
            {view?.repoProblem ? <span className="app-update-warn">{view.repoProblem}</span> : null}
          </div>

          <div className="settings-row">
            <div className="settings-text">
              <strong>当前版本</strong>
              <span>
                {view?.branch && view?.head ? `${view.branch} · ${view.head}` : '还没有可用的仓库'}
                {view && !view.packaged ? '（开发模式）' : ''}
              </span>
            </div>
            {view ? (
              <span className={`permission-badge${view.repoValid ? ' is-ok' : ''}`}>
                <Icon name={view.repoValid ? 'check' : 'alert'} />
                {view.repoValid ? '仓库可用' : '需要处理'}
              </span>
            ) : null}
          </div>

          <div className="settings-row is-stacked">
            <div className="settings-row-head">
              <div className="settings-text">
                <strong>更新状态</strong>
                <span>{status}</span>
              </div>
              {check && view?.packaged ? (
                <button
                  type="button"
                  className={`settings-button${hasUpdate ? '' : ' is-quiet'}`}
                  disabled={!canBuild}
                  onClick={() => void updateAndRestart()}
                >
                  {preparing
                    ? '更新中…'
                    : installing
                      ? '正在重启…'
                      : diverged
                        ? '变基并更新'
                        : hasUpdate
                          ? '更新并重启'
                          : '重新打包并重启'}
                </button>
              ) : null}
            </div>

            {check && check.behind > 0 && check.commits.length > 0 ? (
              <ul className="app-update-commits">
                {check.commits.slice(0, COMMITS_SHOWN).map((commit) => (
                  <li key={commit.sha}>
                    <code>{commit.sha}</code>
                    <span>{commit.subject}</span>
                  </li>
                ))}
                {check.behind > COMMITS_SHOWN ? (
                  <li className="app-update-more">…还有 {check.behind - COMMITS_SHOWN} 个提交</li>
                ) : null}
              </ul>
            ) : null}

            {blockReason ? <p className="app-update-warn">{blockReason}</p> : null}

            {steps.length > 0 ? (
              <ol className="app-update-steps" aria-label="更新进度">
                {steps.map((step) => (
                  <li key={step.phase} className={`app-update-step is-${step.state}`}>
                    <Icon name={STEP_ICON[step.state]} />
                    <span>{PHASE_LABEL[step.phase]}</span>
                    {step.detail ? <em>{step.detail}</em> : null}
                    {step.error ? <em className="app-update-step-error">{firstLine(step.error)}</em> : null}
                  </li>
                ))}
              </ol>
            ) : null}

            {error ? (
              <p className="app-update-error" role="alert">
                {error}
              </p>
            ) : null}
          </div>

          {view?.lastUpdate ? (
            <div className="settings-row">
              <div className="settings-text">
                <strong>上次更新</strong>
                <span className={view.lastUpdate.status === 'failed' ? 'app-update-warn' : undefined}>
                  {lastUpdateText(view.lastUpdate)}
                </span>
              </div>
            </div>
          ) : null}
        </div>
      </SettingsBlock>

      {buildInfo ? (
        <SettingsBlock title="运行信息" hint="改了代码没重新构建、或者构建了没重启应用，这里的构建时间不会变。">
          <div className="settings-card">
            <p className="app-update-run">
              Host 启动于 {stamp(buildInfo.startedAt)}，代码构建于 {stamp(buildInfo.builtAt)}。
            </p>
          </div>
        </SettingsBlock>
      ) : null}
    </>
  );
}

function upsertStep(current: Step[], progress: AppUpdateProgress): Step[] {
  const next = current.filter((step) => step.phase !== progress.phase);
  next.push({
    phase: progress.phase,
    state: progress.state,
    ...(progress.detail ? { detail: progress.detail } : {}),
    ...(progress.error ? { error: progress.error } : {}),
  });
  return next.sort((a, b) => PHASES.indexOf(a.phase) - PHASES.indexOf(b.phase));
}

function statusText(input: {
  checking: boolean;
  preparing: boolean;
  installing: boolean;
  view: AppUpdateView | null;
  check: AppUpdateCheck | null;
}): string {
  const { checking, preparing, installing, view, check } = input;
  if (checking) return '正在连远端查最新提交…';
  if (preparing) return '正在准备新版本…';
  if (installing) return '打包完成，正在退出并重启小黑…';
  if (!view) return '正在读取仓库状态…';
  if (!view.repoValid) return '先填一个能用的仓库路径。';
  if (!check) return '点「检查更新」看看远端有没有新提交。';
  const parts: string[] = [];
  if (check.behind === 0 && check.ahead === 0) {
    parts.push(`已经是最新代码（${check.upstream} · ${check.head}）。`);
  } else if (check.behind > 0 && check.ahead > 0) {
    parts.push(`本地和 ${check.upstream} 分叉了：领先 ${check.ahead} 个、落后 ${check.behind} 个提交。`);
  } else if (check.behind > 0) {
    parts.push(`落后 ${check.upstream} ${check.behind} 个提交。`);
  } else {
    parts.push(`本地比 ${check.upstream} 多 ${check.ahead} 个提交（还没推送）。`);
  }
  return parts.join('');
}

/** 检查完但还不能更新的原因；能更新、或检查出问题本身时是空字符串。 */
function stuckReason(view: AppUpdateView | null, check: AppUpdateCheck | null): string {
  if (!check) return '';
  const parts: string[] = [];
  if (!view?.packaged) parts.push('开发模式不走安装包更新：直接用 npm run desktop 或 npm run desktop:pack。');
  if (check.dirty) {
    parts.push(
      `本地有 ${check.dirtyFiles} 个文件未提交：更新时会先自动 git stash，拉完再恢复，并和上游改动一起打包；冲突会停下来提示。`,
    );
  }
  if (check.ahead > 0 && check.behind > 0) {
    parts.push(
      `本地有 ${check.ahead} 个未推送的提交：更新时会先变基到 ${check.upstream} 后面再打包（会重写这些本地提交的哈希）；冲突会停下来提示。`,
    );
  }
  return parts.join(' ');
}

function lastUpdateText(last: AppUpdateLastResult): string {
  if (last.status === 'installed') {
    return `已于 ${stamp(last.at)} 更新并重启${last.commit ? `（${last.commit}）` : ''}。`;
  }
  return `上次更新没成功：${last.message ?? '未知原因'}（${stamp(last.at)}）`;
}

/** 「12-22 18:30」。解析不了就原样显示。 */
function stamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || '未知';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function errorText(caught: unknown): string {
  const message = caught instanceof Error ? caught.message : String(caught);
  // ipcRenderer.invoke 会把主进程抛的错包一层「Error invoking remote method 'xx': Error:」，给用户看要拆掉。
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

/** 多行错误只取第一行塞进步骤行，完整内容在下面的错误块里。 */
function firstLine(text: string): string {
  const line = text.split('\n')[0]?.trim() ?? '';
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}
