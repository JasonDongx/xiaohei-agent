import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripFailedCommand, toolError, toolExitNote, toolFailed, toolStopped } from '../../desktop/renderer/src/tool-labels.ts';

/** pi 的失败结果：正文 + agent 补的「哪条命令挂了」（有的话）+ 末尾的退出码。 */
function failure(body: string, command?: string): string {
  const note = command ? `\n\n[失败命令] ${command}` : '';
  return `${body}${note}\n\nCommand exited with code 1`;
}

describe('toolError 的失败命令', () => {
  it('带上最后执行的那条命令，stderr 被命令自己丢掉时也说得出来', () => {
    const error = toolError({
      name: 'bash',
      state: 'error',
      output: failure('paste-image.ts\n----', 'ls desktop/renderer/src/components 2> /dev/null'),
    });
    assert.match(error ?? '', /^退出码 1 · ls desktop\/renderer\/src\/components/);
  });

  it('命令短就整条显示出来', () => {
    assert.equal(toolError({ name: 'bash', state: 'error', output: failure('a.ts', 'ls nope') }), '退出码 1 · ls nope');
  });

  it('仓库里的绝对路径写成相对路径', () => {
    assert.equal(
      toolError({ name: 'bash', state: 'error', output: failure('', 'ls /repo/src') }, '/repo'),
      '退出码 1 · ls src',
    );
  });

  it('老会话没有那行，只说退出码', () => {
    assert.equal(toolError({ name: 'bash', state: 'error', output: failure('boom') }), '退出码 1');
  });
});

describe('stripFailedCommand', () => {
  it('展开正文时去掉那行，退出码留着', () => {
    const output = failure('paste-image.ts\n----', 'ls desktop/renderer/src/components 2> /dev/null');
    assert.equal(stripFailedCommand(output), 'paste-image.ts\n----\n\nCommand exited with code 1');
  });

  it('没有那行时原样返回', () => {
    const output = 'a.ts\n\nCommand exited with code 1';
    assert.equal(stripFailedCommand(output), output);
  });
});

describe('退出码非 0 但不标红的老约定', () => {
  it('一个字都没输出时不算失败，只留灰字退出码', () => {
    const item = { state: 'error', output: 'Command exited with code 1' };
    assert.equal(toolFailed(item), false);
    assert.equal(toolExitNote(item), '退出码 1');
  });
});

describe('被停下的命令要说清楚是停下了', () => {
  it('pi 的总超时', () => {
    const item = { name: 'bash', state: 'error', output: 'Command timed out after 60 seconds' };
    assert.equal(toolError(item), '超时（60 秒），已停下');
    assert.equal(toolStopped(item.output), '超时（60 秒），已停下');
  });

  it('静默超时和默认上限', () => {
    assert.equal(
      toolError({
        name: 'bash',
        state: 'error',
        output: '这条命令连续 120 秒没有新输出，已自动停下（可能卡在大范围扫描上了）。确实需要更久就缩小范围，或者带上 timeout 参数（秒）再试。',
      }),
      '连续 120 秒没有新输出，已停下',
    );
    assert.equal(
      toolError({ name: 'bash', state: 'error', output: '这条命令跑了超过 30 分钟，到了默认上限，已自动停下。确实需要更久就带上 timeout 参数（秒）再试。' }),
      '跑了超过 30 分钟，到了上限，已停下',
    );
  });

  it('中止', () => {
    assert.equal(toolError({ name: 'bash', state: 'error', output: 'Command aborted' }), '已停止');
  });

  it('普通失败不算停下', () => {
    assert.equal(toolStopped('ls: nope: No such file or directory'), undefined);
  });
});
