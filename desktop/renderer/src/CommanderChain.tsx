// 指挥链：指挥官卡 + 四个 Agent 小卡，用 SVG 细线相连（运行中沿路径跑流动点）。
// 连线位置按卡片实际排版量出来：右栏开合、窗口缩放、任务文案行数变化都会重新量。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CommanderAgentId, CommanderUsageView } from '../../../src/desktop/protocol.ts';
import { agentLogos, commanderLogo } from './agent-logos.ts';
import {
  formatUsageTokens,
  usageHint,
  usageMetric,
  type ChainAgent,
  type ChainTone,
  type CommanderCardState,
} from './commander-chain.ts';

type CommanderChainProps = {
  cards: ChainAgent[];
  commanderState: CommanderCardState;
  commanderUsage: CommanderUsageView;
  onOpenCommander: () => void;
  onOpenAgent: (agentId: CommanderAgentId) => void;
};

type ChainGeometry = {
  width: number;
  height: number;
  startX: number;
  startY: number;
  lines: { id: CommanderAgentId; d: string; portX: number; portY: number }[];
};

const EMPTY_GEOMETRY: ChainGeometry = { width: 0, height: 0, startX: 18, startY: 0, lines: [] };
const RAIL_X = 18;

export function CommanderChain({
  cards,
  commanderState,
  commanderUsage,
  onOpenCommander,
  onOpenAgent,
}: CommanderChainProps) {
  const innerRef = useRef<HTMLDivElement>(null);
  const commanderRef = useRef<HTMLButtonElement>(null);
  const agentRefs = useRef<Partial<Record<CommanderAgentId, HTMLButtonElement | null>>>({});
  const svgRef = useRef<SVGSVGElement>(null);
  const pathRefs = useRef(new Map<CommanderAgentId, SVGPathElement>());
  const [layout, setLayout] = useState<ChainGeometry>(EMPTY_GEOMETRY);
  const reducedMotion = usePrefersReducedMotion();
  const stateSig = cards.map((card) => `${card.id}:${card.state}`).join('|');
  const cardCount = cards.length;

  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const ids = Array.from(inner.querySelectorAll<HTMLElement>('[data-agent-card]')).map(
      (el) => el.dataset.agentCard as CommanderAgentId,
    );
    const measure = () => {
      const box = inner.getBoundingClientRect();
      const commander = commanderRef.current;
      if (box.width < 20 || !commander) {
        setLayout((prev) => (prev.width === 0 ? prev : EMPTY_GEOMETRY));
        return;
      }
      const cmdRect = commander.getBoundingClientRect();
      const startY = Math.round(cmdRect.bottom - box.top);
      const lines: ChainGeometry['lines'] = [];
      for (const id of ids) {
        const el = agentRefs.current[id];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const portY = Math.round(rect.top + rect.height / 2 - box.top);
        const cardLeft = Math.round(rect.left - box.left);
        const portX = Math.max(0, cardLeft - 6);
        const elbow = Math.min(9, Math.max(2, (portY - startY) / 4));
        const d =
          `M ${RAIL_X} ${startY} L ${RAIL_X} ${portY - elbow} ` +
          `Q ${RAIL_X} ${portY} ${RAIL_X + elbow} ${portY} L ${cardLeft - 1} ${portY}`;
        lines.push({ id, d, portX, portY });
      }
      const height = Math.max(box.height, Math.round(cmdRect.height) + 12);
      const next: ChainGeometry = { width: Math.round(box.width), height, startX: RAIL_X, startY, lines };
      setLayout((prev) => (sameGeometry(prev, next) ? prev : next));
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined;
    observer?.observe(inner);
    if (commanderRef.current) observer?.observe(commanderRef.current);
    for (const id of ids) {
      const el = agentRefs.current[id];
      if (el) observer?.observe(el);
    }
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [stateSig, cardCount]);

  const runningIds = cards
    .filter((card) => card.state === 'running')
    .map((card) => card.id)
    .join(',');

  useEffect(() => {
    if (!runningIds || reducedMotion) return;
    const svg = svgRef.current;
    if (!svg) return;
    const dots = [...svg.querySelectorAll<SVGCircleElement>('.cr-flow-dot')];
    if (dots.length === 0) return;
    const tracks: { path: SVGPathElement; len: number; dots: { el: SVGCircleElement; offset: number; speed: number }[] }[] =
      [];
    for (const id of runningIds.split(',')) {
      const path = pathRefs.current.get(id as CommanderAgentId);
      if (!path) continue;
      let len = 0;
      try {
        len = path.getTotalLength();
      } catch {
        continue;
      }
      const owned = dots
        .filter((dot) => dot.dataset.agent === id)
        .map((el) => ({
          el,
          offset: Number(el.dataset.offset ?? 0) || 0,
          speed: Number(el.dataset.speed ?? 0) || 0.14,
        }));
      if (owned.length > 0 && len > 0) tracks.push({ path, len, dots: owned });
    }
    if (tracks.length === 0) return;
    let raf = 0;
    let last = 0;
    const step = (now: number) => {
      raf = requestAnimationFrame(step);
      // 约 30fps 就够了，流动点不抢渲染。
      if (now - last < 33) return;
      last = now;
      for (const track of tracks) {
        for (const dot of track.dots) {
          const t = (((now / 1000) * dot.speed + dot.offset) % 1 + 1) % 1;
          let point: { x: number; y: number };
          try {
            point = track.path.getPointAtLength(t * track.len);
          } catch {
            continue;
          }
          dot.el.setAttribute('cx', point.x.toFixed(1));
          dot.el.setAttribute('cy', point.y.toFixed(1));
        }
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [runningIds, reducedMotion, layout]);

  const cardMap = new Map(cards.map((card) => [card.id, card]));
  const startTone: ChainTone = cards.some((card) => card.state === 'running' || card.state === 'queued')
    ? 'running'
    : cards.some((card) => card.state === 'done')
      ? 'done'
      : cards.some((card) => card.state === 'gate')
        ? 'paused'
        : 'idle';
  const commanderMetric = usageMetric(commanderUsage);

  return (
    <div className="cr-chain-inner" ref={innerRef}>
      {layout.width > 0 ? (
        <svg
          ref={svgRef}
          className="cr-chain-svg"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          aria-hidden="true"
        >
          <circle className={`cr-chain-port is-${startTone}`} cx={layout.startX} cy={layout.startY} r={3} />
          {layout.lines.map((line) => {
            const card = cardMap.get(line.id);
            const tone = card?.tone ?? 'idle';
            const flowing = card?.state === 'running' && !reducedMotion;
            return (
              <g key={line.id}>
                <path
                  ref={(el) => {
                    if (el) pathRefs.current.set(line.id, el);
                    else pathRefs.current.delete(line.id);
                  }}
                  d={line.d}
                  className={`cr-chain-path is-${tone}`}
                />
                <circle className={`cr-chain-port is-${tone}`} cx={line.portX} cy={line.portY} r={3} />
                {flowing ? (
                  <>
                    <circle
                      className="cr-flow-dot"
                      data-agent={line.id}
                      data-offset="0"
                      data-speed="0.16"
                      r={2.4}
                      cx={layout.startX}
                      cy={layout.startY}
                    />
                    <circle
                      className="cr-flow-dot"
                      data-agent={line.id}
                      data-offset="0.5"
                      data-speed="0.12"
                      r={1.7}
                      cx={layout.startX}
                      cy={layout.startY}
                    />
                  </>
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}

      <div className="cr-chain-cards">
        <button
          type="button"
          ref={commanderRef}
          className="cr-card cr-commander-card"
          onClick={onOpenCommander}
          title="看今日消耗明细"
        >
          <div className="cr-cc-top">
            <img className="cr-avatar cr-commander-avatar" src={commanderLogo} alt="" />
            <div className="cr-cc-id">
              <div className="cr-card-name">指挥官</div>
              <div
                className={`cr-card-sub${commanderState.working ? ' is-working' : commanderState.paused ? ' is-paused' : ''}`}
              >
                <i className="cr-dot" aria-hidden="true" />
                <span>{commanderState.statusText}</span>
              </div>
            </div>
            <div className="cr-cc-metrics">
              <div className="cr-metric" title={usageHint(commanderUsage) ?? '今日 0:00 起累计'}>
                <span className="cr-m-val">{formatUsageTokens(commanderUsage.tokens)}</span>
                <span className="cr-m-lab">今日 TOKENS</span>
              </div>
              <div className="cr-metric" title={usageHint(commanderUsage) ?? '按模型目录单价估算（美元）'}>
                <span className="cr-m-val">{commanderMetric.costText}</span>
                <span className="cr-m-lab">今日成本</span>
              </div>
            </div>
          </div>
          <div className="cr-cc-foot">
            <span className="cr-cc-line">{commanderState.footLine}</span>
            <span className="cr-cc-hint">看消耗明细 →</span>
          </div>
        </button>

        {cards.map((card) => {
          const metric = usageMetric(card.usage);
          return (
            <button
              key={card.id}
              type="button"
              data-agent-card={card.id}
              ref={(el) => {
                agentRefs.current[card.id] = el;
              }}
              className={`cr-card cr-agent-card is-${card.state}`}
              onClick={() => onOpenAgent(card.id)}
              title={`${card.name} · ${card.taskLine}${card.task?.progress ? ` · ${card.task.progress}` : ''}`}
            >
              <div className="cr-ac-top">
                <img className="cr-avatar" src={agentLogos[card.id]} alt="" />
                <div className="cr-ac-id">
                  <div className="cr-name">
                    {card.name}
                    {card.members.length > 1 ? <span className="cr-member-count">×{card.members.length}</span> : null}
                  </div>
                </div>
                <span className={`cr-state-pill is-${card.state}`}>
                  {card.state === 'running' ? (
                    <i className="cr-pill-spinner" aria-hidden="true" />
                  ) : (
                    <i className="cr-dot" aria-hidden="true" />
                  )}
                  <span>{card.statusText}</span>
                </span>
              </div>
              <div className="cr-ac-task" title={card.task?.progress || card.taskLine}>
                {card.taskLine}
              </div>
              {card.members.length > 0 ? (
                <div className="cr-ac-members">
                  {card.members.map((member) => (
                    <span
                      className={`cr-ac-member is-${member.state}`}
                      key={member.id}
                      title={`${member.name} · ${member.statusText}${member.task ? ` · ${member.task.title}` : ''}`}
                    >
                      <i className="cr-dot" aria-hidden="true" />
                      <span className="cr-ac-member-name">{member.name}</span>
                    </span>
                  ))}
                </div>
              ) : null}
              <div className="cr-ac-foot">
                <span
                  className="cr-ac-metrics"
                  title={usageHint(card.usage) ?? '按模型目录单价估算（美元），今日 0:00 起累计'}
                >
                  <span className="cr-today">今日</span> <b>{metric.tokensText}</b> tok <i>·</i>{' '}
                  <b>{metric.costText}</b>
                </span>
                <span className="cr-ac-hint">详情 →</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function sameGeometry(a: ChainGeometry, b: ChainGeometry): boolean {
  if (
    a.width !== b.width ||
    a.height !== b.height ||
    a.startX !== b.startX ||
    a.startY !== b.startY ||
    a.lines.length !== b.lines.length
  ) {
    return false;
  }
  return a.lines.every((line, index) => {
    const other = b.lines[index];
    return (
      other !== undefined &&
      line.id === other.id &&
      line.d === other.d &&
      line.portX === other.portX &&
      line.portY === other.portY
    );
  });
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
  );
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!query) return;
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}
