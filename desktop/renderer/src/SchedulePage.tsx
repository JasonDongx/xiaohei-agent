import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionView, WorkspaceView } from '../../../src/desktop/protocol.ts';
import {
  dayLabel,
  describeWhen,
  MAX_SCHEDULED_TASKS,
  type ScheduleDraft,
  type ScheduledTaskView,
} from '../../../src/schedule.ts';
import { Icon } from './Icon.tsx';
import { ScheduleForm, initialForm } from './ScheduleForm.tsx';
import {
  createSchedule,
  deleteSchedule,
  listSchedules,
  setScheduleEnabled,
  startTrial,
  updateSchedule,
} from './schedule-api.ts';
import { deniedTitle, durationLabel, inboxEntries, resultLabel, runLine, runsOfTask, whenLabel, type InboxEntry } from './schedule-view.ts';

type Tab = 'inbox' | 'tasks';

/** 空状态里给的两个例子：点了直接在表单里「帮我填」。 */
const EXAMPLES = [
  '每个工作日早上 9 点看一眼 my-agent 的 CI 有没有红',
  '每周五下午 5 点汇总我这周的提交，写成周报草稿',
];

/** 任务列表自己刷新的间隔：到点开跑、跑完、被停用都要在页面上跟着变。 */
const REFRESH_MS = 15_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type SchedulePageProps = {
  active: boolean;
  sessions: readonly SessionView[];
  workspaces: readonly WorkspaceView[];
  enabledModels: readonly string[];
  /** 打开一个定时会话（收件箱里点「打开」）。App 负责标已读、切到对话视图。 */
  onOpenSession(sessionId: string): void;
  /** 试跑：App 切到这个新会话并把提示词发出去，走普通的确认流。 */
  onTrial(session: SessionView, prompt: string): void;
  /** 归档收件箱里的一条（只是收起来）。 */
  onArchive(sessionId: string): void;
  /** 任务列表刷新后告诉 App，让它重拉会话列表（新一轮运行出现了）。 */
  onTasksChanged?(tasks: readonly ScheduledTaskView[]): void;
};

export function SchedulePage(props: SchedulePageProps) {
  const { sessions } = props;
  const [tab, setTab] = useState<Tab>('inbox');
  const [tasks, setTasks] = useState<ScheduledTaskView[] | null>(null);
  const [error, setError] = useState('');
  const [openTask, setOpenTask] = useState<string | null>(null);
  /** taskId 是正在编辑的任务；复制时 copyOf 是来源任务，表单预填它的内容；nl 是空状态里点的示例。 */
  const [form, setForm] = useState<{ taskId: string | null; nl?: string; copyOf?: ScheduledTaskView } | null>(null);
  const [menu, setMenu] = useState<{ kind: 'task' | 'inbox'; id: string; x: number; y: number } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const alive = useRef(true);
  const onTasksChanged = useRef(props.onTasksChanged);
  onTasksChanged.current = props.onTasksChanged;

  const reload = useCallback(async () => {
    try {
      const next = await listSchedules();
      if (!alive.current) return;
      setTasks(next);
      setError('');
      onTasksChanged.current?.(next);
    } catch (caught) {
      if (alive.current) setError(errorText(caught));
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // 页面可见时才轮询，切走就停：定时页不在眼前时不用一直问 Host。
  useEffect(() => {
    if (!props.active) return;
    void reload();
    const timer = window.setInterval(() => void reload(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [props.active, reload]);

  // 点别处收起菜单；Esc 也收。
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const entries = inboxEntries(sessions);
  const unread = entries.filter((entry) => entry.unread).length;
  const editing = form?.taskId ? tasks?.find((task) => task.id === form.taskId) : undefined;

  async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
    setError('');
    try {
      return await action();
    } catch (caught) {
      setError(errorText(caught));
      return undefined;
    }
  }

  async function save(draft: ScheduleDraft, runNow: boolean): Promise<void> {
    // 保存失败要把错误交给表单显示（抽屉不关），所以这里不吞异常。
    const saved = form?.taskId ? await updateSchedule(form.taskId, draft) : await createSchedule(draft);
    setForm(null);
    setTab('tasks');
    setFlash(saved.id);
    window.setTimeout(() => alive.current && setFlash(null), 1600);
    await reload();
    if (runNow) await trial(saved.id);
  }

  async function trial(id: string) {
    const started = await run(() => startTrial(id));
    if (started) props.onTrial(started.session, started.prompt);
  }

  async function toggle(task: ScheduledTaskView) {
    await run(() => setScheduleEnabled(task.id, !task.enabled));
    await reload();
  }

  async function remove(task: ScheduledTaskView) {
    if (!window.confirm(`删除定时任务“${task.name}”？它已经跑出来的会话会留着。`)) return;
    await run(() => deleteSchedule(task.id));
    if (openTask === task.id) setOpenTask(null);
    await reload();
  }

  function openMenu(event: React.MouseEvent, kind: 'task' | 'inbox', id: string) {
    event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ kind, id, x: Math.max(8, box.right - 168), y: box.bottom + 4 });
  }

  const menuTask = menu?.kind === 'task' ? tasks?.find((task) => task.id === menu.id) : undefined;
  const menuEntry = menu?.kind === 'inbox' ? entries.find((entry) => entry.session.id === menu.id) : undefined;
  const now = new Date();

  return (
    <section className="schedule-page" hidden={!props.active} aria-label="定时">
      <div className="schedule-scroll">
        <div className="schedule-col">
          <header className="schedule-head">
            <h1>定时</h1>
            <button
              type="button"
              className="settings-button"
              disabled={Boolean(tasks && tasks.length >= MAX_SCHEDULED_TASKS)}
              title={tasks && tasks.length >= MAX_SCHEDULED_TASKS ? `最多 ${MAX_SCHEDULED_TASKS} 个定时任务` : undefined}
              onClick={() => setForm({ taskId: null })}
            >
              <Icon name="plus" />
              新建任务
            </button>
          </header>
          <p className="schedule-hint">
            <Icon name="clock" />
            小黑开着、电脑醒着才会按时跑。错过的，回来后补跑最近一次（24 小时内）。
          </p>

          {error ? <p className="schedule-banner-error" role="alert">{error}</p> : null}

          <div className="schedule-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'inbox'} onClick={() => setTab('inbox')}>
              收件箱
              <span className={`schedule-count${unread > 0 ? ' is-hot' : ''}`}>{unread > 0 ? unread : entries.length}</span>
            </button>
            <button type="button" role="tab" aria-selected={tab === 'tasks'} onClick={() => setTab('tasks')}>
              任务
              <span className="schedule-count">{tasks?.length ?? 0}</span>
            </button>
          </div>

          {tab === 'inbox' ? (
            entries.length === 0 ? (
              <div className="schedule-empty">
                <h3>收件箱是空的</h3>
                <p>有发现、失败或补跑的结果会出现在这里。设了「没有发现时自动归档」的任务，没事的时候不会来打扰你。</p>
              </div>
            ) : (
              <>
                <ul className="schedule-inbox">
                  {entries.map((entry) => (
                    <InboxRow key={entry.session.id} entry={entry} onOpen={() => props.onOpenSession(entry.session.id)} onMenu={(event) => openMenu(event, 'inbox', entry.session.id)} />
                  ))}
                </ul>
                <p className="schedule-note">「无发现」的运行已自动归档，不在这里；仍能在设置的「已归档会话」里找到。</p>
              </>
            )
          ) : !tasks ? (
            <p className="schedule-note">正在读取…</p>
          ) : tasks.length === 0 ? (
            <div className="schedule-empty">
              <h3>还没有定时任务</h3>
              <p>让小黑到点自己开一个新会话，把一段固定的提示词跑一遍。先从一句话开始：</p>
              <div className="schedule-examples">
                {EXAMPLES.map((text) => (
                  <button key={text} type="button" onClick={() => setForm({ taskId: null, nl: text })}>
                    {text}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <ul className="schedule-tasks">
              {tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  now={now}
                  workspaces={props.workspaces}
                  runs={runsOfTask(sessions, task.id)}
                  open={openTask === task.id}
                  flash={flash === task.id}
                  onToggleOpen={() => setOpenTask(openTask === task.id ? null : task.id)}
                  onToggleEnabled={() => void toggle(task)}
                  onTrial={() => void trial(task.id)}
                  onMenu={(event) => openMenu(event, 'task', task.id)}
                  onOpenRun={props.onOpenSession}
                />
              ))}
            </ul>
          )}
        </div>
      </div>

      {menu ? (
        <div className="schedule-menu" role="menu" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          {menuTask ? (
            <>
              <button type="button" role="menuitem" onClick={() => { setMenu(null); setForm({ taskId: menuTask.id }); }}>
                <Icon name="pencil" />编辑
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  setForm({ taskId: null, copyOf: menuTask });
                }}
              >
                <Icon name="copy" />复制
              </button>
              <hr />
              <button type="button" role="menuitem" className="is-danger" disabled={menuTask.running} title={menuTask.running ? '正在运行，等它跑完' : undefined} onClick={() => { setMenu(null); void remove(menuTask); }}>
                <Icon name="trash" />删除
              </button>
            </>
          ) : null}
          {menuEntry ? (
            <button type="button" role="menuitem" onClick={() => { setMenu(null); props.onArchive(menuEntry.session.id); }}>
              <Icon name="archive" />归档
            </button>
          ) : null}
        </div>
      ) : null}

      {form ? (
        <ScheduleForm
          // 换了编辑对象或新建要重置表单状态。
          key={`${form.taskId ?? 'new'}:${form.copyOf?.id ?? ''}:${form.nl ?? ''}`}
          open
          {...(editing ? { task: editing } : {})}
          {...(!editing && form.copyOf ? { preset: { ...initialForm(form.copyOf), name: `${form.copyOf.name} 副本` } } : {})}
          {...(form.nl ? { nl: form.nl } : {})}
          workspaces={props.workspaces}
          enabledModels={props.enabledModels}
          onSave={save}
          onClose={() => setForm(null)}
        />
      ) : null}
    </section>
  );
}

function InboxRow(props: { entry: InboxEntry; onOpen(): void; onMenu(event: React.MouseEvent): void }) {
  const { session, meta, unread } = props.entry;
  return (
    <li className={`schedule-inbox-row${unread ? ' is-unread' : ''}`}>
      <i className="schedule-dot" aria-label={unread ? '未读' : '已读'} />
      <button type="button" className="schedule-inbox-body" onClick={props.onOpen}>
        <span className="schedule-inbox-title">
          <b>{meta.taskName}</b>
          {meta.catchUp ? <span className="schedule-tag is-gate">补跑</span> : null}
          {meta.deniedCount ? <span className="schedule-tag is-gate" title={deniedTitle(meta)}>被拒 {meta.deniedCount} 次</span> : null}
          {meta.result === 'failed' ? <span className="schedule-tag is-bad">失败</span> : null}
          {meta.result === 'found' ? <span className="schedule-tag is-ok">有发现</span> : null}
        </span>
        <span className="schedule-inbox-sum">{runLine(meta)}</span>
      </button>
      <time className="schedule-time" dateTime={meta.plannedAt} title={`计划 ${whenLabel(meta.plannedAt)}`}>{whenLabel(meta.plannedAt)}</time>
      <span className="schedule-inbox-actions">
        <button type="button" className="settings-button is-quiet" onClick={props.onOpen}>打开</button>
        <button type="button" className="icon-button is-small" aria-label="更多" onClick={props.onMenu}>
          <Icon name="more" />
        </button>
      </span>
    </li>
  );
}

function TaskRow(props: {
  task: ScheduledTaskView;
  now: Date;
  workspaces: readonly WorkspaceView[];
  runs: SessionView[];
  open: boolean;
  flash: boolean;
  onToggleOpen(): void;
  onToggleEnabled(): void;
  onTrial(): void;
  onMenu(event: React.MouseEvent): void;
  onOpenRun(sessionId: string): void;
}) {
  const { task } = props;
  const repo = task.workspaceId ? (props.workspaces.find((item) => item.id === task.workspaceId)?.name ?? '仓库已不在') : '自由对话';
  const permission = task.permission === 'readonly' ? '只读' : '可改仓库内文件';
  const last = task.lastRun ? resultText(task.lastRun.result) : '';
  const next = task.nextRunAt ? dayLabel(new Date(task.nextRunAt), props.now) : '';
  const stoppedByFailures = !task.enabled && task.disabledReason === 'failures';

  return (
    <li className={`schedule-task${props.open ? ' is-open' : ''}${task.enabled ? '' : ' is-off'}${props.flash ? ' is-flash' : ''}`} id={`schedule-task-${task.id}`}>
      <div className="schedule-task-head">
        <button
          type="button"
          role="switch"
          aria-label={`启用 ${task.name}`}
          aria-checked={task.enabled}
          className={`toggle${task.enabled ? ' is-on' : ''}`}
          onClick={props.onToggleEnabled}
        >
          <i aria-hidden="true" />
        </button>
        <button type="button" className="schedule-task-main" aria-expanded={props.open} onClick={props.onToggleOpen}>
          <span className="schedule-task-name">
            {task.name}
            {task.running ? <span className="schedule-tag is-ok">正在运行</span> : null}
            {stoppedByFailures ? <span className="schedule-tag is-bad">已停用</span> : null}
          </span>
          <span className="schedule-task-meta">
            {repo} · {describeWhen(task.when)} · {permission}
            {last ? ` · 上次 ${last}` : ''}
            {task.enabled && task.failStreak > 0 ? ` · 连续失败 ${task.failStreak} 次` : ''}
          </span>
        </button>
        <span className="schedule-next">{task.enabled ? (next ? <>下次 <b>{next}</b></> : '仅手动') : '不会运行'}</span>
        <button type="button" className="settings-button is-quiet" onClick={props.onTrial}>
          <Icon name="reload" />
          立即运行
        </button>
        <button type="button" className="icon-button is-small" aria-label="更多" onClick={props.onMenu}>
          <Icon name="more" />
        </button>
        <span className={`schedule-chev${props.open ? ' is-open' : ''}`} aria-hidden="true">
          <Icon name="chevron" />
        </span>
      </div>

      {props.open ? (
        <div className="schedule-task-body">
          {!task.enabled ? <DisabledNote task={task} onEnable={props.onToggleEnabled} /> : null}
          <p className="schedule-label">最近运行（最多保留 30 次，更早的自动归档）</p>
          {props.runs.length === 0 ? (
            <p className="schedule-note">还没有运行过。可以先点「立即运行」试一次。</p>
          ) : (
            <ol className="schedule-rail">
              {props.runs.map((run) => {
                const meta = run.schedule!;
                return (
                  <li key={run.id} className={`is-${meta.result ?? 'running'}`}>
                    <time>{whenLabel(meta.plannedAt)}</time>
                    <span>
                      {runLine(meta)}
                      {meta.catchUp ? <span className="schedule-tag is-gate">补跑</span> : null}
                      {meta.deniedCount ? <span className="schedule-tag is-gate" title={deniedTitle(meta)}>被拒 {meta.deniedCount} 次</span> : null}
                    </span>
                    <time>{durationLabel(meta.durationMs)}</time>
                    <button type="button" className="schedule-link" onClick={() => props.onOpenRun(run.id)}>打开</button>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      ) : null}
    </li>
  );
}

function resultText(result: NonNullable<ScheduledTaskView['lastRun']>['result']): string {
  switch (result) {
    case 'found':
    case 'none':
    case 'done':
    case 'failed':
    case 'interrupted':
      return resultLabel(result);
    case 'missed':
      return '错过了';
    case 'skipped':
      return '跳过了';
  }
}

function DisabledNote(props: { task: ScheduledTaskView; onEnable(): void }) {
  const { task } = props;
  const text =
    task.disabledReason === 'failures'
      ? '连续失败 3 次，已自动停用，避免悄悄烧额度。先看一下失败原因，再重新启用。'
      : task.disabledReason === 'workspace-missing'
        ? '它绑定的仓库已经不在了。编辑任务换一个仓库后再启用。'
        : task.disabledReason === 'once-done'
          ? '这个一次性任务已经跑过了。编辑任务改一个之后的时间，才能再启用。'
          : '这个任务已关闭。';
  return (
    <div className="schedule-disabled" role="note">
      <Icon name="alert" />
      <span>{text}</span>
      {task.disabledReason !== 'once-done' && task.disabledReason !== 'workspace-missing' ? (
        <button type="button" className="settings-button is-quiet" onClick={props.onEnable}>重新启用</button>
      ) : null}
    </div>
  );
}
