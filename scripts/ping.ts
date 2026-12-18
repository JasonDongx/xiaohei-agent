// 验一下：通过 pi-ai 注册的模型来源流式调模型。
// 用法：npm run ping [-- <来源/模型 id> ...]，如 api/deepseek-v4-pro；不带来源当作 api。
// 不传则测 src/model-config.ts 里的默认勾选模型。
// 地址和 Key 读应用里「设置 → 模型」填的那份（没有的话用默认地址 + shell 环境变量）。
import { DEFAULT_ENABLED_MODELS } from '../src/model-config.ts';
import { apiModels, requireModel } from '../src/provider.ts';
import { loadSettingsEnv } from './settings-env.ts';
import { trustSystemCA } from './system-ca.ts';

trustSystemCA();
await loadSettingsEnv();

const models = apiModels();

const ids = process.argv.slice(2);
const targets = ids.length > 0 ? ids : [...DEFAULT_ENABLED_MODELS];

let failed = false;

for (const id of targets) {
  let model;
  try {
    model = requireModel(id, 'ping');
  } catch (error) {
    console.error(`✗ ${id}: ${error instanceof Error ? error.message : String(error)}`);
    failed = true;
    continue;
  }

  console.log(`\n=== ${id}`);
  const started = Date.now();
  let firstTokenAt: number | undefined;
  let textDeltas = 0;
  let thinkingChars = 0;

  const s = models.stream(model, {
    messages: [{ role: 'user', content: '用一句话介绍你自己', timestamp: Date.now() }],
  });

  for await (const e of s) {
    switch (e.type) {
      case 'thinking_delta':
        thinkingChars += e.delta.length;
        break;
      case 'text_delta':
        firstTokenAt ??= Date.now();
        textDeltas++;
        process.stdout.write(e.delta);
        break;
      case 'error':
        console.error(`\n✗ error: ${e.error.errorMessage}`);
        failed = true;
        break;
    }
  }

  const msg = await s.result();
  const ok = msg.stopReason === 'stop' && textDeltas > 0;
  if (!ok) failed = true;
  console.log(
    `\n${ok ? '✓' : '✗'} stop=${msg.stopReason} responseModel=${msg.responseModel ?? '-'}` +
      ` text_delta=${textDeltas} thinking_chars=${thinkingChars}` +
      ` ttft=${firstTokenAt ? firstTokenAt - started : '-'}ms total=${Date.now() - started}ms` +
      ` usage=${JSON.stringify({ in: msg.usage.input, out: msg.usage.output, cacheRead: msg.usage.cacheRead })}`,
  );
}

process.exit(failed ? 1 : 0);
