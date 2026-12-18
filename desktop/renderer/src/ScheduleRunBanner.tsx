import type { SessionView } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';
import { durationLabel, resultLabel, whenLabel } from './schedule-view.ts';

/**
 * 定时任务开出来的会话顶上的一条说明：这是哪个任务、计划什么时候、结果如何，以及「你在这里发话就是接管」。
 * 已经接管的会话改成一句确认，仍然留在「定时任务」组里。普通会话不显示。
 */
export function ScheduleRunBanner(props: { session: SessionView | undefined }) {
  const meta = props.session?.schedule;
  if (!meta) return null;

  if (meta.takenOver) {
    return (
      <div className="schedule-run-banner" role="note">
        <Icon name="check" />
        <div>
          <p><b>已接管：这是「{meta.taskName}」的一次运行，现在是普通会话</b></p>
          <p className="sub">它留在侧栏的「定时任务」组里，之后按你当前的确认模式走。</p>
        </div>
      </div>
    );
  }

  const failed = meta.result === 'failed';
  const planned = whenLabel(meta.plannedAt);
  const parts = [
    meta.catchUp ? `补跑，计划 ${planned}` : `计划 ${planned}`,
    resultLabel(meta.result),
    meta.durationMs !== undefined ? `用时 ${durationLabel(meta.durationMs)}` : '',
    meta.deniedCount ? `被拒 ${meta.deniedCount} 次` : '',
  ].filter(Boolean);

  return (
    <div className={`schedule-run-banner${failed ? ' is-bad' : ''}`} role="note">
      <Icon name={failed ? 'alert' : 'clock'} />
      <div>
        <p>
          <b>定时任务「{meta.taskName}」</b> · {parts.join(' · ')}
        </p>
        <p className="sub">
          {meta.deniedCount
            ? '无人值守时，需要确认的操作被直接拒绝了。想让它下次能做：到「定时」页点「立即运行」，在确认卡上选「以后都允许」。'
            : '你在这里发消息就是接管：之后按你当前的确认模式走，会话留在「定时任务」组里。'}
        </p>
        {meta.deniedSamples?.length ? (
          <ul className="schedule-denied-samples" aria-label="被拒的操作和原因">
            {meta.deniedSamples.map((sample, index) => (
              <li key={index}>{sample}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
