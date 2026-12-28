import { useEffect, useRef, useState } from 'react';
import type {
  AppUpdateCheck,
  AppUpdateCommit,
  AppUpdateLastResult,
  AppUpdatePhase,
  AppUpdateProgress,
  AppUpdateView,
} from '../../../src/desktop/protocol.ts';
import { hasAppUpdate } from '../../../src/desktop/app-update-state.ts';
import { appVersionLabel } from '../../../src/desktop/app-version.ts';
import { Icon, type IconName } from './Icon.tsx';
import { SettingsBlock } from './SettingsBlock.tsx';

type UpdateSettingsProps = {
  /** 当前是不是正停在「关于」标签页；切进来时自动刷新本地与已有远端引用，不联网。 */
  active?: boolean;
  /** 左下角更新入口带过来的自增序号：进入本页并完成本地检查后，自动开始更新。 */
  autoStart?: number;
  /** 每次本地或远端检查完成都同步给 App，刷新左下角提示。 */
  onCheck?: (check: AppUpdateCheck) => void;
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
export function UpdateSettings({ active = true, autoStart = 0, onCheck, buildInfo }: UpdateSettingsProps) {
  const bridge = window.xiaoheiDesktop;
  const [view, setView] = useState<AppUpdateView | null>(null);
  const [repoDraft, setRepoDraft] = useState('');
  const [savingRepo, setSavingRepo] = useState(false);
  const [checking, setChecking] = useState(false);
  const [remoteChecking, setRemoteChecking] = useState(false);
  const [check, setCheck] = useState<AppUpdateCheck | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState('');

  const stateRef = useRef({ checking, preparing, installing, savingRepo, repoDraft, view });
  stateRef.current = { checking, preparing, installing, savingRepo, repoDraft, view };
  const onCheckRef = useRef(onCheck);
  onCheckRef.current = onCheck;
  const handledAutoStart = useRef(0);

  useEffect(() => {
    if (!bridge) return;
    const off = bridge.onAppUpdateProgress((progress) => {
      setSteps((current) => upsertStep(current, progress));
    });
    return off;
  }, [bridge]);

  useEffect(() => {
    if (!bridge || !active) return;
    const snap = stateRef.current;
    if (snap.preparing || snap.installing || snap.checking || snap.savingRepo) return;
    let mounted = true;
    const repoEdited = Boolean(snap.view && snap.repoDraft.trim() !== snap.view.repoPath);
    void bridge
      .getAppUpdate()
      .then(async (value) => {
        if (!mounted) return;
        setView(value);
        if (!repoEdited) setRepoDraft(value.repoPath);
        if (!value.repoValid || repoEdited) return;
        setChecking(true);
        setRemoteChecking(false);
        try {
          const checked = await bridge.checkLocalAppUpdate();
          if (mounted) {
            setCheck(checked);
            onCheckRef.current?.(checked);
            setError('');
          }
        } catch (caught) {
          if (mounted) setError(errorText(caught));
        } finally {
          if (mounted) setChecking(false);
        }
      })
      .catch((caught) => {
        if (mounted) setError(errorText(caught));
      });
    return () => {
      mounted = false;
    };
  }, [bridge, active]);

  useEffect(() => {
    if (!bridge || !active || autoStart <= handledAutoStart.current || !view) return;
    if (checking || preparing || installing || savingRepo) return;
    handledAutoStart.current = autoStart;
    const repoEdited = repoDraft.trim() !== view.repoPath;
    if (view.packaged && view.repoValid && !repoEdited) void updateAndRestart();
  }, [bridge, active, autoStart, view, checking, preparing, installing, savingRepo, repoDraft]);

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
  const behind = check ? check.behind : 0;
  const ahead = check ? check.ahead : 0;
  const appBehindLocal = check ? (check.appBehindLocal ?? 0) : (view?.appBehindLocal ?? 0);
  const appBehindUpstream = check ? (check.appBehindUpstream ?? 0) : 0;
  const appDiverged = check ? Boolean(check.appDiverged) : Boolean(view?.appDiverged);
  const dirty = check ? check.dirty : Boolean(view?.dirty);
  const dirtyFiles = check ? check.dirtyFiles : (view?.dirtyFiles ?? 0);
  const worktreeSameAsBuild = check ? check.worktreeSameAsBuild : view?.worktreeSameAsBuild;
  const hasUpdate = hasAppUpdate({
    behind,
    appBehindLocal,
    appBehindUpstream,
    appDiverged,
    dirty,
    worktreeSameAsBuild,
  });
  const diverged = Boolean(ahead > 0 && behind > 0);
  // 已是最新也可以重新打包；本地未提交的改动会自动 stash、分叉的提交会自动变基，都不拦。
  const canBuild = Boolean(view?.packaged && view.repoValid && !repoChanged && !busy);

  async function saveRepo(nextPath?: string) {
    if (!bridge) return;
    const valueToSave = nextPath ?? repoDraft;
    setSavingRepo(true);
    setError('');
    try {
      const value = await bridge.setAppUpdateRepo(valueToSave);
      setView(value);
      setRepoDraft(value.repoPath);
      const checked = await bridge.checkLocalAppUpdate();
      setCheck(checked);
      onCheckRef.current?.(checked);
    } catch (caught) {
      if (nextPath !== undefined) setRepoDraft(nextPath);
      setError(errorText(caught));
    } finally {
      setSavingRepo(false);
    }
  }

  async function pickRepo() {
    if (!bridge) return;
    setError('');
    try {
      const picked = await bridge.pickAppUpdateRepo();
      if (picked) await saveRepo(picked);
    } catch (caught) {
      setError(errorText(caught));
    }
  }

  async function runCheck() {
    if (!bridge) return;
    setChecking(true);
    setRemoteChecking(true);
    setError('');
    setSteps([]);
    setCheck(null);
    try {
      const [latestView, checked] = await Promise.all([bridge.getAppUpdate(), bridge.checkAppUpdate()]);
      setView(latestView);
      setCheck(checked);
      onCheckRef.current?.(checked);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setChecking(false);
      setRemoteChecking(false);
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

  const status = statusText({ checking, remoteChecking, preparing, installing, view, check, hasUpdate });
  const blockReason = stuckReason({ view, check, dirty, dirtyFiles, ahead, behind });
  const remoteCommits = check && check.behind > 0 ? check.commits : [];
  const localCommits = appBehindLocal > 0 ? (check?.appCommits ?? view?.appCommits ?? []) : [];

  return (
    <>
      <SettingsBlock
        title="应用更新"
        hint="进入本页只检查本地改动；远端每天自动检查一次，也可以手动立即检查。更新时会拉最新代码、重新构建并打包；替换安装包后自动重启。本地未提交的改动会先暂存、拉完再恢复，已提交没推送的提交会自动变基到远端后面，都不会丢。更新会打断正在跑的任务。"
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
              <span>小黑从这里取最新代码。点「选择…」挑 git 仓库目录，也可以直接填路径；子目录会自动归到仓库根。</span>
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
                disabled={savingRepo || busy}
                onClick={() => void pickRepo()}
              >
                选择…
              </button>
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
              <span>{versionSummary(view)}</span>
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
                {check?.targetVersion && hasUpdate ? (
                  <span>
                    目标版本：v{check.targetVersion}
                    {view?.appVersion && check.targetVersion === view.appVersion ? '（同一版本的新构建）' : ''}
                  </span>
                ) : null}
                {check ? <span>{remoteSummary(check)}</span> : null}
              </div>
              {view?.packaged && (check || view.repoValid) ? (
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

            {remoteCommits.length > 0 ? (
              <CommitList
                commits={remoteCommits}
                total={behind}
                title={localCommits.length > 0 ? '远端待拉取提交' : undefined}
              />
            ) : null}

            {localCommits.length > 0 ? (
              <CommitList
                commits={localCommits}
                total={appBehindLocal}
                title={remoteCommits.length > 0 ? '本地待更新提交' : undefined}
              />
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
              Host 启动于 {stamp(buildInfo.startedAt)}，代码构建于 {stamp(buildInfo.builtAt)}
              {view?.appCommit ? `（${view.appCommit}）` : ''}。
            </p>
          </div>
        </SettingsBlock>
      ) : null}
    </>
  );
}

function CommitList({ commits, total, title }: { commits: AppUpdateCommit[]; total: number; title?: string }) {
  return (
    <ul className="app-update-commits">
      {title ? <li className="app-update-commits-title">{title}</li> : null}
      {commits.slice(0, COMMITS_SHOWN).map((commit) => (
        <li key={commit.sha}>
          <code>{commit.sha}</code>
          <span>{commit.subject}</span>
        </li>
      ))}
      {total > COMMITS_SHOWN ? <li className="app-update-more">…还有 {total - COMMITS_SHOWN} 个提交</li> : null}
    </ul>
  );
}

function versionSummary(view: AppUpdateView | null): string {
  if (!view) return '正在读取仓库状态…';
  const devSuffix = !view.packaged ? '（开发模式）' : '';
  const running =
    appVersionLabel({
      ...(view.appVersion ? { version: view.appVersion } : {}),
      ...(view.appCommit ? { commit: view.appCommit } : {}),
      ...(view.appDirty ? { dirty: true } : {}),
    }) ?? view.appCommit;
  if (running) {
    if (view.branch && view.head) {
      if (view.appCommit && view.appCommit === view.head) {
        return `运行版本 ${running}（与仓库 ${view.branch} 一致）${devSuffix}`;
      }
      return `运行版本 ${running} · 本地仓库 ${view.branch} · ${view.head}${devSuffix}`;
    }
    return `运行版本 ${running}${devSuffix}`;
  }
  if (view.branch && view.head) return `${view.branch} · ${view.head}${devSuffix}`;
  return `还没有可用的仓库${devSuffix}`;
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
  remoteChecking: boolean;
  preparing: boolean;
  installing: boolean;
  view: AppUpdateView | null;
  check: AppUpdateCheck | null;
  hasUpdate: boolean;
}): string {
  const { checking, remoteChecking, preparing, installing, view, check, hasUpdate } = input;
  if (checking && !hasUpdate) return remoteChecking ? '正在连远端查最新提交…' : '正在检查本地改动…';
  if (preparing) return '正在准备新版本…';
  if (installing) return '打包完成，正在退出并重启小黑…';
  if (!view) return '正在读取仓库状态…';
  if (!view.repoValid) return '先选一个能用的仓库路径。';

  if (!check) {
    const parts: string[] = [];
    const localAhead = view.appBehindLocal ?? 0;
    const appCommit = view.appCommit ?? '旧版本';
    if (localAhead > 0) {
      parts.push(`本地已比当前运行的小黑（${appCommit}）领先 ${localAhead} 个提交，可以更新。`);
    } else if (view.appDiverged) {
      parts.push(`当前运行的小黑（${appCommit}）与本地 ${view.branch ?? '当前分支'} 不在同一提交线上，可以更新。`);
    }
    if (view.dirty) {
      const files = view.dirtyFiles ?? 0;
      if (view.worktreeSameAsBuild) {
        parts.push(
          `工作区有 ${files} 个未提交改动，已经包含在当前运行的小黑${view.appCommit ? `（${view.appCommit}）` : ''}里，不用重新打包。`,
        );
      } else {
        parts.push(
          parts.length > 0
            ? `另有 ${files} 个未提交改动。`
            : `工作区有 ${files} 个未提交改动，可以更新。`,
        );
      }
    }
    if (parts.length > 0) {
      if (checking) parts.push(remoteChecking ? '正在顺便检查远端…' : '正在检查本地…');
      return parts.join('');
    }
    return '每天自动检查一次远端；也可以点「检查更新」立即检查。';
  }

  if (!hasUpdate) {
    const parts: string[] = [];
    if (check.ahead > 0) {
      parts.push(`当前运行的小黑已是最新本地代码（${check.head}，比 ${check.upstream} 多 ${check.ahead} 个未推送提交）。`);
    } else {
      parts.push(`本地与 ${check.upstream} 的现有记录一致（${check.head}）。`);
    }
    if (check.dirty && check.worktreeSameAsBuild) {
      parts.push(
        `工作区有 ${check.dirtyFiles} 个未提交改动，已经包含在当前运行的小黑（${check.appCommit ?? '当前版本'}）里，不用重新打包。`,
      );
    }
    return parts.join('');
  }

  const parts: string[] = [];
  const localAhead = check.appBehindLocal ?? 0;
  const upstreamAhead = check.appBehindUpstream ?? 0;
  const appCommit = check.appCommit ?? '旧版本';

  if (check.behind > 0 && check.ahead > 0) {
    parts.push(`本地和 ${check.upstream} 分叉了：领先 ${check.ahead} 个、落后 ${check.behind} 个提交。`);
    if (localAhead > 0) {
      parts.push(`当前运行的小黑（${appCommit}）还落后本地 ${localAhead} 个提交。`);
    } else if (check.appDiverged) {
      parts.push(`当前运行的小黑（${appCommit}）与当前分支不在同一提交线上。`);
    }
  } else if (check.behind > 0) {
    parts.push(`落后 ${check.upstream} ${check.behind} 个提交。`);
    if (localAhead > 0) {
      parts.push(`本地也比当前运行的小黑（${appCommit}）领先 ${localAhead} 个提交。`);
    } else if (check.appDiverged) {
      parts.push(`当前运行的小黑（${appCommit}）与当前分支不在同一提交线上。`);
    }
  } else if (localAhead > 0) {
    if (check.ahead === 0) {
      parts.push(`本地与 ${check.upstream} 已比当前运行的小黑（${appCommit}）领先 ${localAhead} 个提交，可以更新。`);
    } else {
      parts.push(
        `本地已比当前运行的小黑（${appCommit}）领先 ${localAhead} 个提交（本地共有 ${check.ahead} 个提交未推送），可以更新。`,
      );
    }
  } else if (upstreamAhead > 0) {
    parts.push(`${check.upstream} 已比当前运行的小黑（${appCommit}）领先 ${upstreamAhead} 个提交，可以更新。`);
  } else if (check.appDiverged) {
    parts.push(`当前运行的小黑（${appCommit}）与当前 ${check.branch}（${check.head}）不在同一提交线上，可以更新。`);
  }

  if (check.dirty) {
    if (parts.length > 0) {
      parts.push(`另有 ${check.dirtyFiles} 个未提交改动。`);
    } else {
      parts.push(`工作区有 ${check.dirtyFiles} 个未提交改动，可以更新。`);
      if (check.ahead > 0) parts.push(`（本地另有 ${check.ahead} 个未推送提交）`);
    }
  }
  return parts.join('');
}

function remoteSummary(check: AppUpdateCheck): string {
  return check.remoteCheckedAt
    ? `远端最后成功检查：${stamp(check.remoteCheckedAt)}`
    : '今天还没有成功检查远端；可点右上角「检查更新」。';
}

/** 补充说明自动 stash / rebase 的处理方式；无特殊情况时返回空字符串。 */
function stuckReason(input: {
  view: AppUpdateView | null;
  check: AppUpdateCheck | null;
  dirty: boolean;
  dirtyFiles: number;
  ahead: number;
  behind: number;
}): string {
  const { view, check, dirty, dirtyFiles, ahead, behind } = input;
  if (!view) return '';
  const parts: string[] = [];
  if (!view.packaged && (check || dirty || (view.appBehindLocal ?? 0) > 0 || view.appDiverged)) {
    parts.push('开发模式不走安装包更新：直接用 npm run desktop 或 npm run desktop:pack。');
  }
  if (dirty) {
    parts.push(
      `本地有 ${dirtyFiles} 个文件未提交：更新时会先自动 git stash，再恢复并和最新代码一起打包；冲突会停下来提示。`,
    );
  }
  if (check && ahead > 0 && behind > 0) {
    parts.push(
      `本地有 ${ahead} 个未推送的提交：更新时会先变基到 ${check.upstream} 后面再打包（会重写这些本地提交的哈希）；冲突会停下来提示。`,
    );
  }
  return parts.join(' ');
}

function lastUpdateText(last: AppUpdateLastResult): string {
  if (last.status === 'installed') {
    const label = appVersionLabel({
      ...(last.version ? { version: last.version } : {}),
      ...(last.commit ? { commit: last.commit } : {}),
    });
    return `已于 ${stamp(last.at)} 更新并重启${label ? `（${label}）` : last.commit ? `（${last.commit}）` : ''}。`;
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
