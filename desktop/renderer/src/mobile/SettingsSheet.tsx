import { useState } from 'react';
import { Check } from 'lucide-react';
import { applyFontStep, FONT_STEPS, readFontStep, saveFontStep, type FontStep } from './font-scale.ts';
import { modelChoices, modelLabel, providerLabel } from './models.ts';
import { Sheet } from './Sheet.tsx';

/** 字体大小：四档，点一下立刻生效，存在这台手机上。 */
export function FontSizeControl() {
  const [step, setStep] = useState<FontStep>(() => readFontStep());
  function choose(next: FontStep) {
    applyFontStep(next);
    saveFontStep(next.id);
    setStep(next);
  }
  return (
    <div className="m-setting">
      <h3>字体大小</h3>
      <div className="m-segmented" role="radiogroup" aria-label="字体大小">
        {FONT_STEPS.map((option) => (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={option.id === step.id}
            className={option.id === step.id ? 'is-on' : ''}
            onClick={() => choose(option)}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="m-setting-preview">小黑回复的文字大概就是这个大小。</p>
    </div>
  );
}

type SessionSettingsProps = {
  /** 这个会话现在用的模型（没记过就是电脑上的默认模型）。 */
  model: string;
  /** 电脑上勾选的模型。 */
  enabled: readonly string[];
  /** 没选出来返回原因，选上了返回 null。 */
  onPickModel(ref: string): Promise<string | null>;
  onClose(): void;
};

/** 会话页的设置：这个会话用哪个模型、字体大小。 */
export function SessionSettingsSheet({ model, enabled, onPickModel, onClose }: SessionSettingsProps) {
  const choices = modelChoices(enabled, model);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(false);

  async function pick(ref: string) {
    if (busy || ref === model) return;
    setBusy(ref);
    setError('');
    const problem = await onPickModel(ref);
    setBusy('');
    if (problem) setError(problem);
    else setPicked(true);
  }

  return (
    <Sheet title="会话设置" onClose={onClose}>
      <div className="m-setting">
        <h3>模型</h3>
        <ul className="m-models" role="radiogroup" aria-label="模型">
          {choices.map((ref) => {
            const selected = ref === model;
            return (
              <li key={ref}>
                <button type="button" role="radio" aria-checked={selected} className={selected ? 'is-on' : ''} disabled={Boolean(busy)} onClick={() => void pick(ref)}>
                  <span className="m-model-main">
                    <strong>{modelLabel(ref)}</strong>
                    <span>{providerLabel(ref)}</span>
                  </span>
                  {selected ? <Check size={18} aria-hidden /> : busy === ref ? <span className="m-model-wait">切换中…</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
        {error ? (
          <p className="m-error" role="alert">
            {error}
          </p>
        ) : null}
        {picked && !error ? <p className="m-hint">已切换，下一次提问开始用这个模型。</p> : null}
        <p className="m-hint">这里列的是电脑上「设置」里勾选的模型，要加别的得在电脑上勾选。</p>
      </div>
      <FontSizeControl />
    </Sheet>
  );
}
