// 「记忆」页：左边一列像文件列表一样的导航（更新记录、小黑、长期记忆、日记），
// 右边只看选中的那一条——夜里整理改了什么、为什么，不满意可以撤回。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  changeSource,
  itemPlace,
  itemTag,
  itemTitle,
  memoryRecheckReason,
  pendingOf,
  reportScope,
  reportTitle,
  sentenceDiff,
  shortDay,
  stamp,
} from '../../../src/desktop/dream-view.ts';
import type { DiaryDayView, DreamItemView, DreamReportView, MemoryEntryView, MemoryOverviewView, MemoryUsageView } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';
import {
  clearMood,
  decideItem,
  fetchDiary,
  mergePersonaItem,
  fetchMemoryOverview,
  savePersona,
  startDream,
  undoItem,
  undoPersonaChange,
} from './memory-api.ts';

/** 右边现在看的是哪一条。report 的 id 为 null 时是「还没有更新记录」的空态。 */
type Selection =
  | { kind: 'report'; id: string | null }
  | { kind: 'mood' }
  | { kind: 'persona' }
  | { kind: 'memory'; bucket: 'global' | 'project'; key: string; entry: string }
  | { kind: 'diary'; place: string | null };

/** 正在改的性格草稿：提到页面这一层，切到别处再回来还在。 */
type PersonaDraft = { text: string; basis: string | null };

/** 长期记忆的一个目录：全局或某个仓库。 */
type ScopeView = {
  bucket: 'global' | 'project';
  key: string;
  name: string;
  hint: string;
  entries: readonly MemoryEntryView[];
  usage: MemoryUsageView;
};

type DiaryPlace = { place: string | null; name: string; latest: string };

/** 页面开着时多久刷新一次；正在整理时勤一点，整理完马上看得到更新记录。 */
const REFRESH_MS = 30_000;
const RUNNING_REFRESH_MS = 2_000;

const GLOBAL_SCOPE = 'global';

function scopeId(bucket: 'global' | 'project', key: string): string {
  return bucket === 'global' ? GLOBAL_SCOPE : `project:${key}`;
}

function memoryScopes(data: MemoryOverviewView): ScopeView[] {
  return [
    { bucket: 'global', key: '', name: '全局', hint: '适用于所有会话', entries: data.global.entries, usage: data.global.usage },
    ...data.projects
      .filter((project) => project.entries.length > 0)
      .map((project) => ({
        bucket: 'project' as const,
        key: project.key,
        name: project.name,
        hint: '只在这个仓库的会话里',
        entries: project.entries,
        usage: project.usage,
      })),
  ];
}

function diaryPlaces(data: MemoryOverviewView): DiaryPlace[] {
  return [
    ...(data.freeLatestDiary ? [{ place: null as string | null, name: '自由对话', latest: data.freeLatestDiary }] : []),
    ...data.projects
      .filter((project) => project.latestDiary)
      .map((project) => ({ place: project.key as string | null, name: project.name, latest: project.latestDiary })),
  ].sort((a, b) => b.latest.localeCompare(a.latest));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type MemoryPageProps = {
  active: boolean;
  /** 等主人看的条数变了（自动没更新成的、被撤回的）：侧栏按钮上的数字跟着变。 */
  onPendingChange(count: number): void;
  /** 点记忆底部的文件地址：在预览页里打开这条记忆的原文（仓库外的文件）。 */
  onOpenFile(path: string): void;
};

export function MemoryPage(props: MemoryPageProps) {
  const [data, setData] = useState<MemoryOverviewView | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  /** 长期记忆里哪些目录展开着；没写过的按默认（全局展开、仓库收起）。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [personaDraft, setPersonaDraft] = useState<PersonaDraft | null>(null);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const detailRef = useRef<HTMLElement>(null);
  const onPendingChange = useRef(props.onPendingChange);
  onPendingChange.current = props.onPendingChange;

  const show = useCallback((next: MemoryOverviewView) => {
    if (!alive.current) return;
    setData(next);
    onPendingChange.current(next.pendingCount);
  }, []);

  const reload = useCallback(async () => {
    try {
      show(await fetchMemoryOverview());
      if (alive.current) setError('');
    } catch (caught) {
      if (alive.current) setError(errorText(caught));
    }
  }, [show]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const running = Boolean(data?.status.running);
  // 页面可见时才轮询，切走就停。
  useEffect(() => {
    if (!props.active) return;
    void reload();
    const timer = window.setInterval(() => void reload(), running ? RUNNING_REFRESH_MS : REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [props.active, running, reload]);

  // 第一次拿到数据时落在最新一期更新记录上；还没有记录时看「更新记录」的空态。
  useEffect(() => {
    if (!data || selection) return;
    setSelection({ kind: 'report', id: data.reports[0]?.id ?? null });
  }, [data, selection]);

  // 换了一条：右栏回到顶部再读。
  useEffect(() => {
    detailRef.current?.scrollTo({ top: 0 });
  }, [selection]);

  async function dreamNow() {
    setError('');
    try {
      await startDream();
      await reload();
    } catch (caught) {
      setError(errorText(caught));
    }
  }

  function pick(next: Selection) {
    setSelection(next);
    if (next.kind === 'memory') {
      const id = scopeId(next.bucket, next.key);
      setExpanded((current) => ((current[id] ?? id === GLOBAL_SCOPE) ? current : { ...current, [id]: true }));
    }
  }

  function toggleScope(id: string) {
    setExpanded((current) => ({ ...current, [id]: !(current[id] ?? id === GLOBAL_SCOPE) }));
  }

  const scopes = data ? memoryScopes(data) : [];
  const places = data ? diaryPlaces(data) : [];

  return (
    <section className="memory-page" hidden={!props.active} aria-label="记忆">
      <div className="memory-frame">
        <header className="memory-head">
          <h1>记忆</h1>
          <button type="button" className="settings-button is-quiet" disabled={running || !data} onClick={() => void dreamNow()}>
            <Icon name={running ? 'loader' : 'memory'} className={running ? 'is-spinning' : undefined} />
            {running ? '正在整理…' : '现在整理'}
          </button>
        </header>
        <p className="memory-hint">
          每天凌晨 4 点后，小黑把前一天的对话整理完直接更新：长期记忆怎么改、性格怎么长、今天什么心情，新会话开始时带上。每次更新了什么、为什么都记在这里，不满意可以撤回。
        </p>
        {data ? <StatusLine data={data} /> : null}
        {error ? <p className="memory-banner-error" role="alert">{error}</p> : null}

        <div className="memory-body">
          <aside className="memory-nav">
            {data ? (
              <MemoryNav
                data={data}
                selection={selection}
                scopes={scopes}
                places={places}
                expanded={expanded}
                onPick={pick}
                onToggleScope={toggleScope}
              />
            ) : null}
          </aside>
          <main className="memory-detail" ref={detailRef} aria-label="记忆内容">
            <div className="memory-detail-col">
              {!data || !selection ? (
                <p className="memory-quiet">正在读取…</p>
              ) : (
                <DetailBody
                  data={data}
                  selection={selection}
                  scopes={scopes}
                  places={places}
                  onChange={show}
                  onDream={() => void dreamNow()}
                  running={running}
                  onOpenFile={props.onOpenFile}
                  personaDraft={personaDraft}
                  onPersonaDraft={setPersonaDraft}
                />
              )}
            </div>
          </main>
        </div>
      </div>
    </section>
  );
}

function StatusLine({ data }: { data: MemoryOverviewView }) {
  const { status } = data;
  const parts = [
    status.processedUntil ? `已经整理到 ${stamp(new Date(status.processedUntil))}` : '还没有整理过',
    ...(status.lastRunAt ? [`上次在 ${stamp(new Date(status.lastRunAt))}`] : []),
  ];
  return (
    <p className="memory-status">
      <Icon name="clock" />
      <span>{parts.join(' · ')}</span>
      {status.lastError ? (
        <span className="memory-status-error" title={status.lastErrorAt ? `${stamp(new Date(status.lastErrorAt))} 失败` : undefined}>
          上次没整理成：{status.lastError}
        </span>
      ) : null}
    </p>
  );
}

// ---- 左边导航 ----

function MemoryNav(props: {
  data: MemoryOverviewView;
  selection: Selection | null;
  scopes: readonly ScopeView[];
  places: readonly DiaryPlace[];
  expanded: Record<string, boolean>;
  onPick(next: Selection): void;
  onToggleScope(id: string): void;
}) {
  const { data, selection } = props;
  const [search, setSearch] = useState('');
  const query = search.normalize('NFKC').trim().toLowerCase();
  const match = (text: string) => text.normalize('NFKC').toLowerCase().includes(query);
  const filtered = query ? props.scopes.map((scope) => ({ ...scope, entries: scope.entries.filter((entry) =>
    match([scope.name, entry.name, entry.description, entry.rule, entry.content, ...(entry.aliases ?? []), loadingLabel(entry.mode)].join(' ')),
  ) })).filter((scope) => scope.entries.length > 0) : props.scopes;
  const entryCount = filtered.reduce((sum, scope) => sum + scope.entries.length, 0);

  return (
    <nav className="memory-nav-tree" aria-label="记忆导航">
      <section className="memory-nav-group">
        <h2 className="memory-nav-heading">
          更新记录
          {data.pendingCount > 0 ? <span className="memory-nav-badge is-hot">{data.pendingCount}</span> : null}
        </h2>
        {data.reports.length === 0 ? (
          <p className="memory-nav-empty">还没有</p>
        ) : (
          <ul className="memory-nav-items">
            {data.reports.map((report) => {
              const pending = pendingOf(report).length;
              const active = selection?.kind === 'report' && selection.id === report.id;
              return (
                <li key={report.id}>
                  <button
                    type="button"
                    className="memory-nav-item"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => props.onPick({ kind: 'report', id: report.id })}
                  >
                    <span className="memory-nav-label">{reportTitle(report)}</span>
                    {pending > 0 ? (
                      <span className="memory-nav-meta is-hot">{pending} 条</span>
                    ) : report.items.length > 0 ? (
                      <span className="memory-nav-meta">{report.items.filter((item) => item.state === 'accepted').length} 条</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="memory-nav-group">
        <h2 className="memory-nav-heading">小黑</h2>
        <ul className="memory-nav-items">
          <li>
            <button
              type="button"
              className="memory-nav-item"
              aria-current={selection?.kind === 'mood' ? 'page' : undefined}
              onClick={() => props.onPick({ kind: 'mood' })}
            >
              <span className="memory-nav-label">心情</span>
              {data.mood ? <span className="memory-nav-meta">{data.mood.fresh ? shortDay(data.mood.day) : '已淡'}</span> : null}
            </button>
          </li>
          <li>
            <button
              type="button"
              className="memory-nav-item"
              aria-current={selection?.kind === 'persona' ? 'page' : undefined}
              onClick={() => props.onPick({ kind: 'persona' })}
            >
              <span className="memory-nav-label">性格</span>
              {data.persona.builtin ? <span className="memory-nav-meta">默认</span> : null}
            </button>
          </li>
        </ul>
      </section>

      <section className="memory-nav-group">
        <h2 className="memory-nav-heading">
          长期记忆
          <span className="memory-nav-meta">{entryCount}</span>
        </h2>
        <input className="memory-search" type="search" aria-label="搜索长期记忆" placeholder="搜索长期记忆" value={search} onChange={(event) => setSearch(event.target.value)} />
        {query && !entryCount ? <p className="memory-nav-empty">没有匹配的记忆</p> : null}
        <div className="memory-nav-scopes">
          {filtered.map((scope) => {
            const id = scopeId(scope.bucket, scope.key);
            const open = Boolean(query) || (props.expanded[id] ?? scope.bucket === 'global');
            return (
              <div key={id} className="memory-nav-scope">
                <button type="button" className="memory-nav-scope-head" aria-expanded={open} disabled={Boolean(query)} onClick={() => props.onToggleScope(id)}>
                  <span className={`memory-nav-chev${open ? ' is-open' : ''}`} aria-hidden="true">
                    <Icon name="chevronRight" />
                  </span>
                  <span className="memory-nav-label">{scope.name}</span>
                  <span className="memory-nav-meta">{scope.entries.length}</span>
                </button>
                {open ? (
                  scope.entries.length === 0 ? (
                    <p className="memory-nav-empty">还没有</p>
                  ) : (
                    <ul className="memory-nav-items is-entries">
                      {scope.entries.map((entry) => {
                        const active =
                          selection?.kind === 'memory' &&
                          selection.bucket === scope.bucket &&
                          selection.key === scope.key &&
                          selection.entry === entry.name;
                        return (
                          <li key={entry.name}>
                            <button
                              type="button"
                              className="memory-nav-item"
                              aria-current={active ? 'page' : undefined}
                              title={entry.description}
                              onClick={() =>
                                props.onPick({ kind: 'memory', bucket: scope.bucket, key: scope.key, entry: entry.name })
                              }
                            >
                              <span className="memory-nav-label">{entry.description}</span>
                              <span className={`memory-nav-meta${entry.mode === 'always' ? ' is-always' : ''}`}>{loadingLabel(entry.mode)}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <section className="memory-nav-group">
        <h2 className="memory-nav-heading">日记</h2>
        {props.places.length === 0 ? (
          <p className="memory-nav-empty">还没有</p>
        ) : (
          <ul className="memory-nav-items">
            {props.places.map((place) => {
              const active = selection?.kind === 'diary' && selection.place === place.place;
              return (
                <li key={place.place ?? 'free'}>
                  <button
                    type="button"
                    className="memory-nav-item"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => props.onPick({ kind: 'diary', place: place.place })}
                  >
                    <span className="memory-nav-label">{place.name}</span>
                    <span className="memory-nav-meta">{shortDay(place.latest)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </nav>
  );
}

// ---- 右边详情 ----

function DetailBody(props: {
  data: MemoryOverviewView;
  selection: Selection;
  scopes: readonly ScopeView[];
  places: readonly DiaryPlace[];
  onChange(next: MemoryOverviewView): void;
  onDream(): void;
  running: boolean;
  onOpenFile(path: string): void;
  personaDraft: PersonaDraft | null;
  onPersonaDraft(draft: PersonaDraft | null): void;
}) {
  const { data, selection } = props;
  if (selection.kind === 'report') {
    const report = (selection.id ? data.reports.find((item) => item.id === selection.id) : undefined) ?? data.reports[0] ?? null;
    return <ReportDetail key={report?.id ?? 'empty'} report={report} onChange={props.onChange} onDream={props.onDream} running={props.running} />;
  }
  if (selection.kind === 'mood') return <MoodDetail data={data} onChange={props.onChange} />;
  if (selection.kind === 'persona') {
    return <PersonaDetail data={data} onChange={props.onChange} draft={props.personaDraft} onDraft={props.onPersonaDraft} />;
  }
  if (selection.kind === 'memory') {
    const scope = props.scopes.find((item) => item.bucket === selection.bucket && item.key === selection.key);
    const entry = scope?.entries.find((item) => item.name === selection.entry);
    if (!scope || !entry) {
      return (
        <div className="memory-empty">
          <h3>这条记忆不在了</h3>
          <p>可能被夜里的整理合并或删掉了，看看同目录里的其他条目吧。</p>
        </div>
      );
    }
    return <MemoryDetail scope={scope} entry={entry} onOpenFile={props.onOpenFile} />;
  }
  return <DiaryDetail place={selection.place} places={props.places} />;
}

// ---- 更新记录 ----

function ReportDetail(props: { report: DreamReportView | null; onChange(next: MemoryOverviewView): void; onDream(): void; running: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  /** 正在 AI 合并的那条：要调模型，慢一点，按钮上写清楚。 */
  const [merging, setMerging] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { report } = props;

  async function act(item: DreamItemView, action: () => Promise<MemoryOverviewView>): Promise<boolean> {
    setBusy(item.id);
    setErrors((current) => ({ ...current, [item.id]: '' }));
    try {
      props.onChange(await action());
      return true;
    } catch (caught) {
      setErrors((current) => ({ ...current, [item.id]: errorText(caught) }));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function merge(itemId: string, action: () => Promise<MemoryOverviewView>) {
    setBusy(itemId);
    setMerging(itemId);
    setErrors((current) => ({ ...current, [itemId]: '' }));
    try {
      props.onChange(await action());
    } catch (caught) {
      setErrors((current) => ({ ...current, [itemId]: errorText(caught) }));
    } finally {
      setBusy(null);
      setMerging(null);
    }
  }

  if (!report) {
    return (
      <div className="memory-empty">
        <h3>还没有更新记录</h3>
        <p>今晚 4 点后会整理今天的对话，直接更新长期记忆、性格和心情。等不及的话，可以先点「现在整理」看看。</p>
        <button type="button" className="settings-button" disabled={props.running} onClick={props.onDream}>
          现在整理
        </button>
      </div>
    );
  }

  const pending = pendingOf(report);
  const batch = pending.filter((item) => !memoryRecheckReason(item) && !(item.kind === 'mood' && moodStale(item.day)));
  const accepted = report.items.filter((item) => item.state === 'accepted').length;

  async function acceptAll() {
    if (!report) return;
    // 一条一条来：前一条失败（比如目录满了）就停下，让人看清楚是哪条。
    for (const item of batch) {
      if (!(await act(item, () => decideItem(report.id, item.id, 'accept')))) return;
    }
  }

  return (
    <article className="memory-report">
      <header className="memory-detail-head">
        <div className="memory-detail-title">
          <h2>{reportTitle(report)}</h2>
          <p className="memory-detail-sub">{reportScope(report)}</p>
        </div>
        {pending.length > 0 ? (
          <span className="memory-tag is-hot">{pending.length} 条没更新上</span>
        ) : report.items.length > 0 ? (
          <span className="memory-tag">更新了 {accepted} 条</span>
        ) : null}
      </header>
      {report.summary ? <p className="memory-summary">{report.summary}</p> : null}
      {report.notes?.map((note) => (
        <p key={note} className="memory-note">
          <Icon name="alert" />
          {note}
        </p>
      ))}
      {report.items.length === 0 ? (
        <p className="memory-quiet">这次没有要改的。</p>
      ) : (
        <ol className="memory-items">
          {report.items.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              busy={busy === item.id}
              error={errors[item.id] || (item.autoError ?? '')}
              onAccept={() => void act(item, () => decideItem(report.id, item.id, 'accept'))}
              onOverwrite={() => {
                if (!window.confirm('会用这条替换现在的性格，之后可以在「小黑」里撤回。继续？')) return;
                void act(item, () => decideItem(report.id, item.id, 'accept', { overwrite: true }));
              }}
              onMerge={() => void merge(item.id, () => mergePersonaItem(report.id, item.id))}
              merging={merging === item.id}
              onReject={() => void act(item, () => decideItem(report.id, item.id, 'reject'))}
              onUndo={() => void act(item, () => undoItem(report.id, item.id))}
            />
          ))}
        </ol>
      )}
      {batch.length > 1 ? (
        <footer className="memory-report-foot">
          <button type="button" className="settings-button is-quiet" disabled={busy !== null} onClick={() => void acceptAll()}>
            <Icon name="check" />
            采用这 {batch.length} 条
          </button>
        </footer>
      ) : null}
    </article>
  );
}

/** 心情写给的那天已经过去了（今天和昨天还算数，和 Host 的口径一致）。 */
function moodStale(day: string): boolean {
  const now = new Date(Date.now() - 4 * 3_600_000);
  const yesterday = new Date(now.getTime() - 86_400_000);
  const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return day < iso(yesterday);
}

function ItemCard(props: {
  item: DreamItemView;
  busy: boolean;
  /** 正在 AI 合并：可能十几秒，按钮上单独说一句。 */
  merging: boolean;
  error: string;
  onAccept(): void;
  onOverwrite(): void;
  onMerge(): void;
  onReject(): void;
  onUndo(): void;
}) {
  const { item } = props;
  const tag = itemTag(item);
  const place = itemPlace(item);
  const stale = item.kind === 'mood' && moodStale(item.day);
  /** 性格提议和现在的性格对不上：Host 会提示可以「以现在为准」，这时候多给一个覆盖按钮。 */
  const canOverwrite = item.kind === 'persona' && props.error.includes('以现在为准');
  const recheck = memoryRecheckReason(item);
  const readOnly = item.state === 'covered' || item.state === 'superseded';
  return (
    <li className={`memory-item is-${item.state}`}>
      <div className="memory-item-head">
        <span className={`memory-tag is-${tag.tone}`}>{tag.label}</span>
        {place ? <span className="memory-tag is-scope">{place.scope}</span> : null}
        {item.kind === 'memory' && item.mode ? <span className={`memory-tag ${item.mode === 'always' ? 'is-self' : 'is-scope'}`}>{loadingLabel(item.mode)}</span> : null}
        <b className="memory-item-title">{itemTitle(item)}</b>
      </div>
      {place ? (
        <p className="memory-item-place">
          {place.project ? `${place.project} · ` : ''}
          {place.name}
        </p>
      ) : null}
      {item.kind === 'memory' && item.rule ? <p className="memory-rule"><b>常驻规则</b><span>{item.rule}</span></p> : null}
      <ItemBody item={item} />
      {item.reason ? <p className="memory-reason">{item.reason}</p> : null}
      {item.evidence.length > 0 ? (
        <ul className="memory-evidence" aria-label="主人的原话">
          {item.evidence.map((quote) => (
            <li key={quote}>{quote}</li>
          ))}
        </ul>
      ) : null}
      <div className="memory-item-actions">
        {item.state === 'pending' ? (
          <>
            <button type="button" className="settings-button" disabled={props.busy || stale || Boolean(recheck)} title={stale ? '写给的那天已经过去了' : recheck ? '点「现在整理」重新比对' : undefined} onClick={props.onAccept}>
              {props.busy && !props.merging ? '正在写…' : '采用'}
            </button>
            {canOverwrite ? (
              <>
                <button type="button" className="settings-button is-quiet" disabled={props.busy} onClick={props.onOverwrite}>
                  以现在为准覆盖
                </button>
                <button type="button" className="settings-button is-quiet" disabled={props.busy} onClick={props.onMerge}>
                  {props.merging ? '正在合并…' : 'AI 合并'}
                </button>
              </>
            ) : null}
            <button type="button" className="settings-button is-quiet" disabled={props.busy} onClick={props.onReject}>
              不要
            </button>
            {stale ? <span className="memory-quiet">写给的那天已经过去了</span> : null}
          </>
        ) : (
          <>
            <span className={`memory-decided${item.state === 'accepted' ? ' is-ok' : ''}`}>
              {item.state === 'accepted' ? <Icon name="check" /> : null}
              {item.state === 'covered' ? '已有记忆覆盖' : item.state === 'superseded' ? '已重新整理' : item.state === 'accepted' ? (item.auto ? '已更新' : '已采用') : item.auto ? '已撤回' : '不要了'}
            </span>
            {!readOnly ? <button type="button" className="memory-link" disabled={props.busy} onClick={props.onUndo}>
              <Icon name="undo" />
              撤回
            </button> : null}
          </>
        )}
        {recheck ? <span className="memory-quiet">{recheck}；下次整理会重新比对。</span> : props.error ? <span className="memory-item-error" role="alert">{props.error}</span> : null}
      </div>
    </li>
  );
}

function ItemBody({ item }: { item: DreamItemView }) {
  if (item.kind === 'mood') return <p className="memory-prose">{item.text}</p>;
  if (item.kind === 'persona') return item.before === null ? <p className="memory-prose">{item.text}</p> : <Diff before={item.before} after={item.text} />;
  if (item.op === 'delete') return <p className="memory-prose is-removed">{item.before?.content}</p>;
  if (item.op === 'merge') {
    return (
      <>
        <p className="memory-merge">
          并掉：{item.remove?.map((entry) => entry.description || entry.name).join('；')}
        </p>
        <p className="memory-prose">{item.content}</p>
      </>
    );
  }
  if (!item.before) return <p className="memory-prose">{item.content}</p>;
  return (
    <>
      {item.before.description !== item.description ? <p className="memory-merge">摘要原来是：{item.before.description}</p> : null}
      <Diff before={item.before.content} after={item.content ?? ''} />
    </>
  );
}

function Diff({ before, after }: { before: string; after: string }) {
  return (
    <p className="memory-prose memory-diff">
      {sentenceDiff(before, after).map((part, index) =>
        part.kind === 'add' ? <ins key={index}>{part.text}</ins> : part.kind === 'del' ? <del key={index}>{part.text}</del> : <span key={index}>{part.text}</span>,
      )}
    </p>
  );
}

// ---- 小黑：心情和性格 ----

function MoodDetail(props: { data: MemoryOverviewView; onChange(next: MemoryOverviewView): void }) {
  const { mood } = props.data;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function clear() {
    setSaving(true);
    setError('');
    try {
      props.onChange(await clearMood());
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="memory-self">
      <header className="memory-detail-head">
        <div className="memory-detail-title">
          <h2>今天的心情</h2>
          {mood ? <p className="memory-detail-sub">写给 {shortDay(mood.day)}{mood.fresh ? '' : ' · 已经淡了，新会话不再带'}</p> : null}
        </div>
        {mood ? (
          <button type="button" className="settings-button is-quiet" disabled={saving} onClick={() => void clear()}>
            清掉心情
          </button>
        ) : null}
      </header>
      {mood ? (
        <p className={`memory-prose memory-mood${mood.fresh ? '' : ' is-faded'}`}>{mood.text}</p>
      ) : (
        <p className="memory-quiet">还没有心情。夜里整理时会按前一天的相处写一份，更新后新会话就会带上。</p>
      )}
      {error ? <p className="memory-item-error" role="alert">{error}</p> : null}
    </div>
  );
}

function PersonaDetail(props: {
  data: MemoryOverviewView;
  onChange(next: MemoryOverviewView): void;
  draft: PersonaDraft | null;
  onDraft(draft: PersonaDraft | null): void;
}) {
  const { persona, personaHistory, personaLimit } = props.data;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const editing = props.draft;

  async function run(action: () => Promise<MemoryOverviewView>): Promise<boolean> {
    setSaving(true);
    setError('');
    try {
      props.onChange(await action());
      return true;
    } catch (caught) {
      setError(errorText(caught));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    if (!editing) return;
    if (await run(() => savePersona(editing.text, editing.basis))) props.onDraft(null);
  }

  return (
    <div className="memory-self">
      <section className="memory-section">
        <header className="memory-detail-head">
          <div className="memory-detail-title">
            <h2>性格</h2>
            {!editing ? (
              <p className="memory-detail-sub">
                {persona.text.length}/{personaLimit} 字
                {persona.builtin ? ' · 内置的默认性格，还没改过' : persona.updated ? ` · ${stamp(new Date(persona.updated))} 更新` : ''}
              </p>
            ) : null}
          </div>
          {!editing ? (
            <button
              type="button"
              className="settings-button is-quiet"
              onClick={() => props.onDraft({ text: persona.text, basis: persona.builtin ? null : persona.text })}
            >
              <Icon name="pencil" />
              改一改
            </button>
          ) : null}
        </header>
        {editing ? (
          <div className="memory-editor">
            <textarea
              value={editing.text}
              maxLength={personaLimit}
              rows={12}
              aria-label="性格"
              placeholder="用第一人称写，写行为和相处方式：比如「主人方案有坑时，我先直说坑在哪，再给替代方案」。"
              onChange={(event) => props.onDraft({ ...editing, text: event.target.value })}
            />
            <footer>
              <span className="memory-card-meta">{editing.text.length}/{personaLimit} 字 · 新会话开始时生效</span>
              <button type="button" className="settings-button is-quiet" disabled={saving} onClick={() => props.onDraft(null)}>
                取消
              </button>
              <button type="button" className="settings-button" disabled={saving || !editing.text.trim() || editing.text === persona.text} onClick={() => void save()}>
                {saving ? '正在保存…' : '保存'}
              </button>
            </footer>
          </div>
        ) : (
          <p className={`memory-prose${persona.builtin ? ' is-builtin' : ''}`}>{persona.text}</p>
        )}
        {error ? <p className="memory-item-error" role="alert">{error}</p> : null}
      </section>

      {personaHistory.length > 0 ? (
        <section className="memory-section">
          <header className="memory-section-head">
            <h3>成长记录</h3>
            <span className="memory-card-meta">性格的每一次改动</span>
          </header>
          <ol className="memory-history">
            {personaHistory.map((change, index) => (
              <li key={change.id}>
                <details>
                  <summary>
                    <time>{stamp(new Date(change.at))}</time>
                    <span>{changeSource(change)}</span>
                  </summary>
                  <Diff before={change.before ?? ''} after={change.after ?? ''} />
                </details>
                {index === 0 ? (
                  <button type="button" className="memory-link" disabled={saving} onClick={() => void run(() => undoPersonaChange(change.id))}>
                    <Icon name="undo" />
                    撤回这次
                  </button>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}

// ---- 长期记忆 ----

function MemoryDetail({ scope, entry, onOpenFile }: { scope: ScopeView; entry: MemoryEntryView; onOpenFile(path: string): void }) {
  return (
    <div className="memory-entry-detail">
      <header className="memory-detail-head">
        <div className="memory-detail-title">
          <p className="memory-crumb">
            长期记忆 · {scope.name}
            <span>{scope.hint}</span>
          </p>
          <h2>{entry.description}</h2>
          <p className="memory-detail-sub">
            {entry.mode === 'always' ? '每轮带入完整规则；说明和依据不常驻' : '相关时自动召回，不占常驻预算'}
          </p>
        </div>
      </header>
      <div className="memory-entry-meta">
        <span className={`memory-tag ${entry.mode === 'always' ? 'is-self' : 'is-scope'}`}>{loadingLabel(entry.mode)}</span>
        <span className={`memory-tag is-type-${entry.type}`}>{typeLabel(entry.type)}</span>
        {entry.updated ? <time>{shortDay(entry.updated)} 更新</time> : null}
        <Usage usage={scope.usage} />
      </div>
      {entry.rule ? <p className="memory-rule"><b>常驻规则</b><span>{entry.rule}</span></p> : null}
      {!entry.rule || entry.content !== entry.rule ? <p className="memory-prose">{entry.content}</p> : null}
      {entry.aliases?.length ? <p className="memory-quiet">检索词：{entry.aliases.join('、')}</p> : null}
      <button type="button" className="memory-file" title="在预览页里打开这条记忆的原文" onClick={() => onOpenFile(entry.file)}>
        <Icon name="fileText" />
        {entry.path}
      </button>
    </div>
  );
}

function typeLabel(type: MemoryEntryView['type']): string {
  return type === 'user' ? '用户' : type === 'feedback' ? '做法' : type === 'project' ? '项目' : '资料';
}

function loadingLabel(mode: MemoryEntryView['mode']) {
  return mode === 'always' ? '常驻' : '按需';
}

function Usage({ usage }: { usage: MemoryUsageView }) {
  return <span className="memory-usage" title={`常驻 ${usage.alwaysEntries} 条、按需 ${usage.entries - usage.alwaysEntries} 条；按需不占常驻预算`}>
    <span>常驻 {usage.alwaysChars} / {usage.alwaysLimit} 字</span>
  </span>;
}

// ---- 日记 ----

function DiaryDetail({ place, places }: { place: string | null; places: readonly DiaryPlace[] }) {
  const current = places.find((item) => item.place === place) ?? null;
  const latest = current?.latest ?? '';
  const [days, setDays] = useState<DiaryDayView[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!current) return;
    let cancelled = false;
    setDays(null);
    setError('');
    fetchDiary(place)
      .then((next) => {
        if (!cancelled) setDays(next);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(errorText(caught));
      });
    return () => {
      cancelled = true;
    };
    // latest 变了（新记了一天）也重新取一次；按 place 切地点时同样会取。
  }, [place, latest]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!current) {
    return (
      <div className="memory-empty">
        <h3>这里还没有日记</h3>
        <p>每问跑完后会记一行，留 14 天。</p>
      </div>
    );
  }

  return (
    <div className="memory-diary">
      <header className="memory-detail-head">
        <div className="memory-detail-title">
          <h2>{current.name}</h2>
          <p className="memory-detail-sub">每问跑完后会记一行，留 14 天</p>
        </div>
      </header>
      {error ? <p className="memory-banner-error" role="alert">{error}</p> : null}
      {!days ? (
        <p className="memory-quiet">正在读取…</p>
      ) : days.length === 0 ? (
        <p className="memory-quiet">还没有日记。</p>
      ) : (
        days.map((day) => (
          <section key={day.day} className="memory-day">
            <h3>{day.day}</h3>
            <ul>
              {[...day.lines].reverse().map((line, index) => {
                const time = /^\d{2}:\d{2} /.test(line) ? line.slice(0, 5) : '';
                return (
                  <li key={index}>
                    {time ? <time>{time}</time> : null}
                    <span>{time ? line.slice(6) : line}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
