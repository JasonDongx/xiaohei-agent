// 指挥官队伍编排：右栏顶部的一行队伍条（谁在队里 + 调整入口），点「调整」在下方展开队伍卡。
// 三类角色（小黑 / Claude Code / Codex）每类 0–4 人、全队 1–12 人；显示名规则在 commander-squad.ts。
// 队伍卡跟着右栏的宽度（356px）排版：一类一行，上面是名字和加人，下面是成员和派单模型。
import { useEffect, useRef, useState } from 'react';
import {
  COMMANDER_KINDS,
  COMMANDER_KIND_NAMES,
  DEFAULT_COMMANDER_SQUAD,
  DEFAULT_DISPATCH_MODELS,
  MAX_PER_KIND,
  MAX_SQUAD,
  addSquadMember,
  countOfKind,
  dispatchModelOf,
  removeSquadMember,
  squadMembers,
  squadSize,
} from '../../../src/desktop/commander-squad.ts';
import type { CommanderAgentId } from '../../../src/desktop/protocol.ts';
import { agentLogos, commanderLogo } from './agent-logos.ts';
import { Icon } from './Icon.tsx';

type DispatchModels = Partial<Record<CommanderAgentId, string>>;

type SquadEditorProps = {
  squad: readonly string[];
  onChange(next: string[]): void;
  /** 各角色的派单模型（只含改过的角色）；没配的就是默认 auto。 */
  models?: DispatchModels;
  /** 各角色可选的模型（Host 给的目录）；没拿到时也能选默认 auto。 */
  modelOptions?: Partial<Record<CommanderAgentId, string[]>>;
  onModelsChange?: (next: DispatchModels) => void;
  /** 草稿（还没建会话）：多一个「默认四人」按钮，底部说明也不一样。 */
  draft?: boolean;
  /** 收起队伍卡。 */
  onClose?: () => void;
};

/** 一个角色行的模型下拉：第一项是该角色的默认 auto，选回默认就从自定义里删掉。 */
function RoleModelSelect(props: {
  kind: CommanderAgentId;
  models?: DispatchModels;
  modelOptions?: Partial<Record<CommanderAgentId, string[]>>;
  onModelsChange?: (next: DispatchModels) => void;
}) {
  const { kind, models } = props;
  if (!props.onModelsChange) return null;
  const current = dispatchModelOf(models, kind);
  const fallback = DEFAULT_DISPATCH_MODELS[kind];
  const options = [...new Set([fallback, ...(props.modelOptions?.[kind] ?? []), current])];
  return (
    <label className="squad-role-model" title={`${COMMANDER_KIND_NAMES[kind]} 派单用的模型（只影响之后新派的单）`}>
      <span className="squad-role-model-label">模型</span>
      <select
        value={current}
        onChange={(event) => {
          const value = event.target.value;
          const next: DispatchModels = { ...(models ?? {}) };
          if (value === fallback) delete next[kind];
          else next[kind] = value;
          props.onModelsChange?.(next);
        }}
      >
        {options.map((value) => (
          <option key={value} value={value}>
            {value === fallback ? `${value} · 默认` : value}
          </option>
        ))}
      </select>
    </label>
  );
}

export function SquadEditor({ squad, onChange, models, modelOptions, onModelsChange, draft, onClose }: SquadEditorProps) {
  const members = squadMembers(squad);
  const total = members.length;
  const empty = total === 0;
  const full = total >= MAX_SQUAD;

  return (
    <div className="squad-card">
      <div className="squad-head">
        <div className="squad-title">
          <img src={commanderLogo} alt="" />
          <span>{draft ? '本次队伍' : '调整当前队伍'}</span>
          <span className={`squad-count-pill${empty ? ' is-warn' : ''}`}>
            {total} / {MAX_SQUAD}
          </span>
        </div>
        <div className="squad-head-actions">
          {draft ? (
            <button type="button" className="squad-mini-btn" onClick={() => onChange([...DEFAULT_COMMANDER_SQUAD])}>
              默认四人
            </button>
          ) : null}
          <button
            type="button"
            className="squad-mini-btn is-accent"
            disabled={empty}
            title={empty ? '至少保留 1 名队员' : undefined}
            onClick={() => onClose?.()}
          >
            完成
          </button>
        </div>
      </div>

      <div className="squad-grid">
        {COMMANDER_KINDS.map((kind) => {
          const count = countOfKind(squad, kind);
          const mine = members.filter((member) => member.kind === kind);
          const kindFull = count >= MAX_PER_KIND;
          const canAdd = !kindFull && !full;
          const addHint = kindFull
            ? `${COMMANDER_KIND_NAMES[kind]}最多 ${MAX_PER_KIND} 个（已满 ${MAX_PER_KIND}/${MAX_PER_KIND}）`
            : full
              ? `全队最多 ${MAX_SQUAD} 人，先减别的再加`
              : `加一个${COMMANDER_KIND_NAMES[kind]}`;
          return (
            <div className={`squad-role${count === 0 ? ' is-empty' : ''}`} key={kind}>
              <div className="squad-role-top">
                <img src={agentLogos[kind]} alt="" />
                <span className="squad-role-name" title={COMMANDER_KIND_NAMES[kind]}>
                  {COMMANDER_KIND_NAMES[kind]}
                </span>
                <span className="squad-role-limit">
                  {count}/{MAX_PER_KIND}
                </span>
              </div>
              <div className="squad-role-members">
                {mine.length === 0 ? (
                  <span className="squad-role-empty">未加入（0 人）</span>
                ) : (
                  mine.map((member) => (
                    <span className="squad-chip" key={member.id}>
                      {member.name}
                      <button
                        type="button"
                        aria-label={`移除 ${member.name}`}
                        title={`移除 ${member.name}`}
                        onClick={() => onChange(removeSquadMember(squad, kind, member.id))}
                      >
                        <Icon name="close" />
                      </button>
                    </span>
                  ))
                )}
              </div>
              <RoleModelSelect kind={kind} models={models} modelOptions={modelOptions} onModelsChange={onModelsChange} />
              <button
                type="button"
                className="squad-role-add"
                disabled={!canAdd}
                title={addHint}
                onClick={() => onChange(addSquadMember(squad, kind))}
              >
                {kindFull ? `已满 ${MAX_PER_KIND} 人` : full ? `已满 ${MAX_SQUAD} 人` : `＋ 加 1 个`}
              </button>
            </div>
          );
        })}
      </div>

      <div className="squad-foot">
        <span>
          {draft ? '发送第一条消息后，队伍和派单模型随这个指挥官对话保存' : '减到 0 的成员若有任务在跑，会等跑完再离队'}
        </span>
        {empty ? (
          <span className="is-warn">⚠ 至少保留 1 名队员才能发送</span>
        ) : full ? (
          <span className="is-warn">已满编 16 人，全员并行时留意模型限流</span>
        ) : (
          <span>每类 0–4 人 · 改队伍和模型只影响之后新派的单</span>
        )}
      </div>
    </div>
  );
}

type SquadBarProps = {
  squad: readonly string[];
  /** 队伍变了（加 / 减人）：App 负责 PATCH 到会话上。 */
  onChange(next: string[]): void;
  /** 各角色的派单模型（只含改过的）；改了就 PATCH 到会话。 */
  models?: DispatchModels;
  modelOptions?: Partial<Record<CommanderAgentId, string[]>>;
  onModelsChange?: (next: DispatchModels) => void;
  /** 指挥官草稿（还没建会话）：默认展开队伍卡，且多一个「默认四人」。 */
  draft?: boolean;
};

/** 右栏顶部的队伍条：一行头像和人数 + 每类人数，点「调整」在下方弹出队伍卡。 */
export function SquadBar({ squad, onChange, models, modelOptions, onModelsChange, draft }: SquadBarProps) {
  const [open, setOpen] = useState(Boolean(draft));
  const rootRef = useRef<HTMLDivElement>(null);
  const members = squadMembers(squad);
  const total = members.length;
  const kinds = COMMANDER_KINDS.filter((kind) => members.some((member) => member.kind === kind));

  // 草稿发出第一条消息后变成正式会话：这时弹层自动收起。
  useEffect(() => {
    if (!draft) setOpen(false);
  }, [draft]);

  // 点弹层外面或者按 Esc 收起来（改动是即时生效的，收起不会丢）。
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <div className="cr-squad" ref={rootRef}>
      <div className="cr-squad-row">
        <span className="squad-avatars" aria-hidden="true">
          {kinds.map((kind) => (
            <img key={kind} src={agentLogos[kind]} alt="" />
          ))}
        </span>
        <span className="cr-squad-title">队伍 {total} 人</span>
        <button
          type="button"
          className="squad-mini-btn"
          aria-expanded={open}
          title="调整这支队伍的成员和派单模型（只影响之后新派的单）"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起' : '调整'}
        </button>
      </div>
      <div className="cr-squad-kinds">
        {kinds.map((kind) => {
          const count = countOfKind(squad, kind);
          return (
            <span className="squad-kind-pill" key={kind}>
              {COMMANDER_KIND_NAMES[kind]}×{count}
            </span>
          );
        })}
      </div>
      {open ? (
        <div className="squad-popover">
          <SquadEditor
            squad={squad}
            onChange={onChange}
            models={models}
            modelOptions={modelOptions}
            onModelsChange={onModelsChange}
            draft={draft}
            onClose={() => setOpen(false)}
          />
        </div>
      ) : null}
    </div>
  );
}
