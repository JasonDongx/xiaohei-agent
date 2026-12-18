import { useEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceView } from '../../../src/desktop/protocol.ts';
import {
  dayLabel,
  draftProblem,
  nextRunAfter,
  relativeFromNow,
  scheduledPrompt,
  whenProblem,
  MIN_INTERVAL_MINUTES,
  type ScheduleDraft,
  type ScheduledPermission,
  type ScheduledTask,
  type ScheduleWhen,
} from '../../../src/schedule.ts';
import { Icon } from './Icon.tsx';
import { Picker, type PickerOption } from './Picker.tsx';
import { parseScheduleText } from './schedule-api.ts';

type Kind = ScheduleWhen['kind'];
const KIND_OPTIONS: readonly PickerOption<Kind>[] = [
  { value: 'weekly', label: '每周几的几点' },
  { value: 'interval', label: '每隔一段时间' },
  { value: 'once', label: '只运行一次' },
  { value: 'manual', label: '仅手动' },
];
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_NAME = ['日', '一', '二', '三', '四', '五', '六'] as const;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORK_DAYS = [1, 2, 3, 4, 5];
const MODEL_FOLLOW = '';

/** 表单里的值：和后端的 ScheduleDraft 不同的是时间规则拆成了各自的小字段，切换频率时不丢已填的。 */
type FormState = {
  name: string;
  prompt: string;
  workspaceId: string | null;
  modelId: string;
  kind: Kind;
  days: number[];
  time: string;
  everyN: number;
  unit: '分钟' | '小时';
  onceAt: string;
  permission: ScheduledPermission;
  quiet: boolean;
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** datetime-local 要的 YYYY-MM-DDTHH:mm（本地时间）。 */
function localInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function tomorrowAtNine(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0);
}

export function initialForm(task?: ScheduledTask, preset?: Partial<FormState>): FormState {
  const base: FormState = {
    name: '',
    prompt: '',
    workspaceId: null,
    modelId: MODEL_FOLLOW,
    kind: 'weekly',
    days: [...ALL_DAYS],
    time: '09:00',
    everyN: 2,
    unit: '小时',
    onceAt: localInput(tomorrowAtNine(new Date())),
    permission: 'readonly',
    quiet: true,
  };
  if (!task) return { ...base, ...preset };
  const form: FormState = {
    ...base,
    name: task.name,
    prompt: task.prompt,
    workspaceId: task.workspaceId,
    modelId: task.modelId ?? MODEL_FOLLOW,
    permission: task.permission,
    quiet: task.quiet,
    kind: task.when.kind,
  };
  const when = task.when;
  if (when.kind === 'weekly') Object.assign(form, { days: [...when.days], time: when.time });
  if (when.kind === 'interval') {
    const hours = when.everyMinutes % 60 === 0;
    Object.assign(form, { everyN: hours ? when.everyMinutes / 60 : when.everyMinutes, unit: hours ? '小时' : '分钟' });
  }
  if (when.kind === 'once') form.onceAt = localInput(new Date(when.at));
  return form;
}

function whenOf(form: FormState): ScheduleWhen {
  switch (form.kind) {
    case 'manual':
      return { kind: 'manual' };
    case 'once': {
      const at = new Date(form.onceAt);
      // 没填或填坏了给个明显不合法的值，让校验说「请选择运行时间」。
      return { kind: 'once', at: Number.isNaN(at.getTime()) ? 'invalid' : at.toISOString() };
    }
    case 'interval':
      return { kind: 'interval', everyMinutes: Math.round(form.everyN * (form.unit === '小时' ? 60 : 1)) };
    case 'weekly':
      return { kind: 'weekly', days: [...form.days], time: form.time };
  }
}

function draftOf(form: FormState): ScheduleDraft {
  return {
    name: form.name.trim(),
    prompt: form.prompt.trim(),
    workspaceId: form.workspaceId,
    ...(form.modelId ? { modelId: form.modelId } : {}),
    when: whenOf(form),
    permission: form.permission,
    quiet: form.quiet,
  };
}

/** 「下次运行：周五 09:30（18 小时后）」。规则本身不合法时是错误提示。 */
function previewOf(when: ScheduleWhen, now: Date): { text: string; sub?: string; bad?: boolean } {
  const problem = whenProblem(when, now);
  if (problem) return { text: problem, bad: true };
  if (when.kind === 'manual') return { text: '不会自动运行', sub: '只能点「立即运行」。' };
  const next = nextRunAfter(when, now);
  if (!next) return { text: '没有下一次运行', bad: true };
  const at = `${dayLabel(next, now)}（${relativeFromNow(next, now)}）`;
  if (when.kind === 'once') return { text: `只运行一次：${at}`, sub: '跑完自动停用，不删除。' };
  if (when.kind === 'interval') return { text: `保存后每隔一段时间运行，第一次约在 ${at}`, sub: '上一次没跑完就跳过，不叠加。' };
  return { text: `下次运行：${at}`, sub: '到点时小黑没开，回来后会补跑最近一次，24 小时内有效。' };
}

export type ScheduleFormProps = {
  open: boolean;
  /** 编辑时传任务；新建传 undefined。 */
  task?: ScheduledTask;
  preset?: Partial<FormState>;
  /** 建立时顶部「用一句话描述」预填的话（空状态里点示例用）。 */
  nl?: string;
  workspaces: readonly WorkspaceView[];
  enabledModels: readonly string[];
  /** 保存。runNow 为真时保存后接着试跑。抛错的话错误显示在表单底部，抽屉不关。 */
  onSave(draft: ScheduleDraft, runNow: boolean): Promise<void>;
  onClose(): void;
};

export function ScheduleForm(props: ScheduleFormProps) {
  const [form, setForm] = useState<FormState>(() => initialForm(props.task, props.preset));
  const [nl, setNl] = useState(props.nl ?? '');
  const [nlNote, setNlNote] = useState('');
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [filled, setFilled] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const nlRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  // 每分钟刷新一次预览：「18 小时后」不该停在打开表单那一刻。
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    alive.current = true;
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
    };
  }, []);

  // 抽屉打开时把焦点放到该填的地方；Esc 关闭。
  useEffect(() => {
    if (!props.open) return;
    (props.task || form.name ? nameRef : nlRef).current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // 只在打开时跑一次；表单内容变化不该抢焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);

  // 空状态里点了示例：带着 nl 打开，自动帮填一次。
  const autoFilled = useRef(false);
  useEffect(() => {
    if (props.open && props.nl && !autoFilled.current) {
      autoFilled.current = true;
      void fillFromText(props.nl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, props.nl]);

  const draft = useMemo(() => draftOf(form), [form]);
  const preview = useMemo(() => previewOf(draft.when, now), [draft.when, now]);
  const problems = useMemo(() => {
    const out: { name?: string; prompt?: string; when?: string } = {};
    if (!draft.name) out.name = '给任务起个名字，收件箱里靠它认。';
    if (!draft.prompt) out.prompt = '提示词不能为空。';
    const whenIssue = whenProblem(draft.when, now);
    if (whenIssue) out.when = whenIssue;
    // 其余（长度之类）交给统一的校验，只在上面三项都没问题时再给。
    if (!out.name && !out.prompt && !out.when) {
      const other = draftProblem(draft, now);
      if (other) out.name = other;
    }
    return out;
  }, [draft, now]);
  const invalid = Boolean(problems.name || problems.prompt || problems.when);

  function patch(next: Partial<FormState>) {
    setForm((current) => ({ ...current, ...next }));
    setError('');
  }

  async function fillFromText(text: string) {
    const input = text.trim();
    if (!input) {
      setNlNote('先写一句话，例如「每个工作日早上 9 点看一眼 CI」。');
      return;
    }
    setParsing(true);
    setNlNote('');
    try {
      const fields = await parseScheduleText(input);
      if (!alive.current) return;
      setForm((current) => {
        const next: FormState = { ...current };
        if (fields.name) next.name = fields.name;
        if (fields.prompt) next.prompt = fields.prompt;
        if (fields.workspaceId !== undefined) next.workspaceId = fields.workspaceId;
        const when = fields.when;
        if (when) {
          next.kind = when.kind;
          if (when.kind === 'weekly') Object.assign(next, { days: [...when.days], time: when.time });
          if (when.kind === 'interval') {
            const hours = when.everyMinutes % 60 === 0;
            Object.assign(next, { everyN: hours ? when.everyMinutes / 60 : when.everyMinutes, unit: hours ? '小时' : '分钟' });
          }
          if (when.kind === 'once') next.onceAt = localInput(new Date(when.at));
        }
        // 权限、模型、静默都不会被一句话改动：这些要用户自己定。
        return next;
      });
      setFilled(true);
      window.setTimeout(() => alive.current && setFilled(false), 1400);
      setNlNote('已填好，请逐项核对。权限仍是只读，不会被一句话放宽。');
    } catch (caught) {
      if (alive.current) setNlNote(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (alive.current) setParsing(false);
    }
  }

  async function save(runNow: boolean) {
    setSubmitted(true);
    if (invalid) {
      (problems.name ? nameRef.current : document.getElementById('schedule-prompt'))?.focus();
      return;
    }
    setSaving(true);
    setError('');
    try {
      await props.onSave(draft, runNow);
    } catch (caught) {
      if (alive.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  const repoOptions: PickerOption<string>[] = [
    { value: '', label: '自由对话', hint: '没有仓库，在空目录里跑' },
    ...props.workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name, title: workspace.path })),
  ];
  const modelOptions: PickerOption<string>[] = [
    { value: MODEL_FOLLOW, label: '跟随输入框当前模型' },
    ...props.enabledModels.map((value) => ({ value, label: value })),
  ];
  const repoValid = form.workspaceId === null || props.workspaces.some((item) => item.id === form.workspaceId);
  const modelLabel = modelOptions.find((option) => option.value === form.modelId)?.label ?? form.modelId;
  const prefix = scheduledPrompt({ name: draft.name || '名称', prompt: '', quiet: form.quiet }, now, now, false).trim();

  return (
    <>
      <div className="schedule-scrim" hidden={!props.open} onClick={props.onClose} />
      <section
        className={`schedule-sheet${props.open ? ' is-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={props.task ? '编辑定时任务' : '新建定时任务'}
        aria-hidden={!props.open}
      >
        <header className="schedule-sheet-head">
          <h2>{props.task ? '编辑任务' : '新建任务'}</h2>
          <button type="button" className="icon-button" aria-label="关闭" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>

        <div className="schedule-sheet-body">
          <section className="schedule-nl">
            <label className="schedule-label" htmlFor="schedule-nl">
              用一句话描述<span>可选</span>
            </label>
            <div className="schedule-nl-row">
              <input
                id="schedule-nl"
                ref={nlRef}
                className="schedule-input"
                value={nl}
                placeholder="例如：每个工作日早上 9 点看一眼 my-agent 的 CI 有没有红"
                onChange={(event) => setNl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void fillFromText(nl);
                  }
                }}
              />
              <button type="button" className="settings-button is-quiet" disabled={parsing} onClick={() => void fillFromText(nl)}>
                {parsing ? '正在理解…' : '帮我填'}
              </button>
            </div>
            <p className="schedule-note" role="status">
              {nlNote || '小黑把这句话转成下面的表单，不会直接保存。权限始终默认只读，不会被一句话放宽。'}
            </p>
          </section>

          <div className={`schedule-field${submitted && problems.name ? ' is-bad' : ''}${filled ? ' is-filled' : ''}`}>
            <label className="schedule-label" htmlFor="schedule-name">名称</label>
            <input
              id="schedule-name"
              ref={nameRef}
              className="schedule-input"
              value={form.name}
              maxLength={40}
              placeholder="例如：每日 CI 巡检"
              onChange={(event) => patch({ name: event.target.value })}
            />
            {submitted && problems.name ? <p className="schedule-error" role="alert">{problems.name}</p> : null}
          </div>

          <div className={`schedule-field${submitted && problems.prompt ? ' is-bad' : ''}${filled ? ' is-filled' : ''}`}>
            <label className="schedule-label" htmlFor="schedule-prompt">提示词</label>
            <textarea
              id="schedule-prompt"
              className="schedule-input schedule-textarea"
              value={form.prompt}
              placeholder="每次运行时发给小黑的话。写清楚看什么、输出什么。"
              onChange={(event) => patch({ prompt: event.target.value })}
            />
            <details className="schedule-fold">
              <summary>运行时会自动加在前面的一句话</summary>
              <p>{prefix}</p>
            </details>
            {submitted && problems.prompt ? <p className="schedule-error" role="alert">{problems.prompt}</p> : null}
          </div>

          <div className="schedule-grid">
            <div className="schedule-field">
              <span className="schedule-label">仓库</span>
              <Picker
                label="选择仓库"
                className="schedule-pick"
                value={form.workspaceId ?? ''}
                options={repoOptions}
                onChange={(value) => patch({ workspaceId: value || null })}
              >
                <span>{repoValid ? (repoOptions.find((option) => option.value === (form.workspaceId ?? ''))?.label ?? '自由对话') : '仓库已不在'}</span>
                <Icon name="chevron" />
              </Picker>
            </div>
            <div className="schedule-field">
              <span className="schedule-label">模型</span>
              <Picker
                label="选择模型"
                className="schedule-pick"
                value={form.modelId}
                options={modelOptions}
                onChange={(value) => patch({ modelId: value })}
              >
                <span>{modelLabel}</span>
                <Icon name="chevron" />
              </Picker>
            </div>
          </div>
          <p className="schedule-note schedule-tight">巡检类任务用便宜的模型就够。</p>

          <div className={`schedule-field${submitted && problems.when ? ' is-bad' : ''}`}>
            <span className="schedule-label">什么时候跑</span>
            <Picker
              label="选择频率"
              className="schedule-pick schedule-kind"
              value={form.kind}
              options={KIND_OPTIONS}
              onChange={(value) => patch({ kind: value })}
            >
              <span>{KIND_OPTIONS.find((option) => option.value === form.kind)?.label}</span>
              <Icon name="chevron" />
            </Picker>

            {form.kind === 'weekly' ? (
              <div className="schedule-when">
                <div className="schedule-days" role="group" aria-label="星期">
                  {WEEKDAY_ORDER.map((day) => (
                    <button
                      key={day}
                      type="button"
                      className="schedule-day"
                      aria-pressed={form.days.includes(day)}
                      onClick={() => patch({ days: form.days.includes(day) ? form.days.filter((item) => item !== day) : [...form.days, day] })}
                    >
                      {WEEKDAY_NAME[day]}
                    </button>
                  ))}
                  <button type="button" className="schedule-quick" onClick={() => patch({ days: [...ALL_DAYS] })}>每天</button>
                  <button type="button" className="schedule-quick" onClick={() => patch({ days: [...WORK_DAYS] })}>工作日</button>
                </div>
                <label className="schedule-inline">
                  时间
                  <input type="time" className="schedule-input schedule-clock-input" value={form.time} onChange={(event) => patch({ time: event.target.value })} />
                </label>
              </div>
            ) : null}

            {form.kind === 'interval' ? (
              <div className="schedule-when schedule-inline">
                每隔
                <input
                  type="number"
                  min={1}
                  className="schedule-input schedule-number"
                  aria-label="间隔数值"
                  value={Number.isNaN(form.everyN) ? '' : form.everyN}
                  onChange={(event) => patch({ everyN: event.target.valueAsNumber })}
                />
                <Picker
                  label="间隔单位"
                  className="schedule-pick schedule-unit"
                  value={form.unit}
                  options={[{ value: '分钟', label: '分钟' }, { value: '小时', label: '小时' }]}
                  onChange={(value) => patch({ unit: value })}
                >
                  <span>{form.unit}</span>
                  <Icon name="chevron" />
                </Picker>
                <span className="schedule-note">最小 {MIN_INTERVAL_MINUTES} 分钟</span>
              </div>
            ) : null}

            {form.kind === 'once' ? (
              <div className="schedule-when">
                <input
                  type="datetime-local"
                  className="schedule-input schedule-once"
                  aria-label="运行时间"
                  value={form.onceAt}
                  onChange={(event) => patch({ onceAt: event.target.value })}
                />
              </div>
            ) : null}
            {submitted && problems.when ? <p className="schedule-error" role="alert">{problems.when}</p> : null}
          </div>

          <div className={`schedule-preview${preview.bad ? ' is-bad' : ''}`} role="status">
            <Icon name={preview.bad ? 'alert' : 'clock'} />
            <div>
              <strong>{preview.text}</strong>
              {preview.sub ? <p>{preview.sub}</p> : null}
            </div>
          </div>

          <div className="schedule-field">
            <span className="schedule-label">权限</span>
            <div className="schedule-seg" role="radiogroup" aria-label="权限档">
              <button type="button" role="radio" aria-checked={form.permission === 'readonly'} onClick={() => patch({ permission: 'readonly' })}>
                <b>只读</b>
                <span>读、搜、只读命令、联网搜索</span>
              </button>
              <button type="button" role="radio" aria-checked={form.permission === 'workspace'} onClick={() => patch({ permission: 'workspace' })}>
                <b>可改仓库内文件</b>
                <span>能改文件，其余仍被拒</span>
              </button>
            </div>
            {form.permission === 'workspace' ? (
              <div className="schedule-warn" role="note">
                <Icon name="alert" />
                <span>
                  会直接改你当前工作区里的文件，和你手上没提交的改动同时存在。要确认的操作仍然会被拒绝，所以 <code>git push</code>、装依赖不会执行。
                  {form.workspaceId === null ? '自由对话没有仓库，改文件只会发生在它自己的空目录里。' : ''}
                </span>
              </div>
            ) : (
              <p className="schedule-note">无人值守时，所有需要确认的操作都会被直接拒绝，不会弹卡片、也不会一直等。</p>
            )}
          </div>

          <div className="schedule-field schedule-switch-row">
            <button
              type="button"
              role="switch"
              aria-label="没有发现时自动归档"
              aria-checked={form.quiet}
              className={`toggle${form.quiet ? ' is-on' : ''}`}
              onClick={() => patch({ quiet: !form.quiet })}
            >
              <i aria-hidden="true" />
            </button>
            <div>
              <p>没有发现时自动归档</p>
              <p className="schedule-note">
                小黑最后只回复「无发现」时，会话自动归档，也不发通知。回复别的内容都会进收件箱，宁可多打扰也不吞结果。
              </p>
            </div>
          </div>
        </div>

        <footer className="schedule-sheet-foot">
          {error ? <p className="schedule-error schedule-foot-error" role="alert">{error}</p> : null}
          <button type="button" className="settings-button is-quiet" onClick={props.onClose}>取消</button>
          <button type="button" className="settings-button is-quiet" disabled={saving} onClick={() => void save(false)}>保存</button>
          <button type="button" className="settings-button" disabled={saving} onClick={() => void save(true)}>
            <Icon name="check" />
            保存并立即运行
          </button>
        </footer>
      </section>
    </>
  );
}
