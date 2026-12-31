import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chatToolNames, COMMANDER_TOOL_NAMES, enabledToolNames, BASH_DEFAULT_TIMEOUT_MS, BASH_IDLE_TIMEOUT_MS, FAILED_COMMAND_NOTE, systemPromptFor, trackedBashOperations } from './agent.ts';

async function run(command: string): Promise<{ exitCode: number | null; output: string }> {
  let output = '';
  const { exitCode } = await trackedBashOperations().exec(command, process.cwd(), {
    onData: (data) => {
      output += data.toString();
    },
    env: process.env,
  });
  return { exitCode, output };
}

describe('失败命令', () => {
  it('记下命令的哪一段挂了，2>/dev/null 也遮不住', async () => {
    const { exitCode, output } = await run('echo hi && ls nope-xxx 2>/dev/null');
    assert.equal(exitCode, 1);
    assert.match(output, /\[失败命令\] ls nope-xxx 2> \/dev\/null/);
  });

  it('一个字都没输出的失败不补这行，grep 没搜到仍算完成', async () => {
    const { exitCode, output } = await run('false');
    assert.equal(exitCode, 1);
    assert.equal(output.includes(FAILED_COMMAND_NOTE), false);
  });

  it('成功时不补', async () => {
    const { exitCode, output } = await run('echo ok');
    assert.equal(exitCode, 0);
    assert.equal(output.includes(FAILED_COMMAND_NOTE), false);
  });
});

describe('bash 静默超时', () => {
  it('连续没有新输出就自动停下，错误里告诉模型可以怎么做', async () => {
    const ops = trackedBashOperations({ idleTimeoutMs: 200 });
    await assert.rejects(
      ops.exec('echo 开始; sleep 5', process.cwd(), { onData: () => {}, env: process.env }),
      (error: Error) => {
        assert.match(error.message, /没有新输出，已自动停下/);
        assert.match(error.message, /timeout 参数/);
        return true;
      },
    );
  });

  it('中间有输出就一直续命', async () => {
    const ops = trackedBashOperations({ idleTimeoutMs: 300 });
    const { exitCode } = await ops.exec('for i in 1 2 3 4; do echo tick; sleep 0.12; done', process.cwd(), {
      onData: () => {},
      env: process.env,
    });
    assert.equal(exitCode, 0);
  });

  it('显式传了 timeout 的命令走 pi 自己的总超时，不按静默判断', async () => {
    const ops = trackedBashOperations({ idleTimeoutMs: 100 });
    const { exitCode } = await ops.exec('sleep 0.5; echo ok', process.cwd(), {
      onData: () => {},
      timeout: 5,
      env: process.env,
    });
    assert.equal(exitCode, 0);
  });

  it('用户停止（外部 signal）仍按原来的中止报错', async () => {
    const ops = trackedBashOperations({ idleTimeoutMs: 5000 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      await assert.rejects(
        ops.exec('sleep 5', process.cwd(), { onData: () => {}, signal: controller.signal, env: process.env }),
        /aborted/,
      );
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('bash 的提示词', () => {
  it('两种会话都说明两道兜底（静默 2 分钟、默认上限 30 分钟），大目录别递归、长命令传 timeout', () => {
    for (const prompt of [systemPromptFor(true, false), systemPromptFor(false, false)]) {
      assert.match(prompt, /bash：命令默认没有显式超时/);
      assert.match(prompt, /别对 ~\/Code 这类大目录或含 node_modules 的目录做 `\*\*` 递归/);
      const idleMinutes = BASH_IDLE_TIMEOUT_MS / 60_000;
      const capMinutes = BASH_DEFAULT_TIMEOUT_MS / 60_000;
      assert.match(prompt, new RegExp(`连续 ${idleMinutes} 分钟没有新输出会被自动停下`));
      assert.match(prompt, new RegExp(`没传 timeout 的命令最长只跑 ${capMinutes} 分钟`));
      assert.match(prompt, /传了 timeout 就不再按静默判断/);
    }
  });
});

describe('bash 默认总时长上限', () => {
  it('没传 timeout 的命令一直有新输出，到默认上限也会停下', async () => {
    const ops = trackedBashOperations({ idleTimeoutMs: 5000, defaultTimeoutMs: 250 });
    await assert.rejects(
      ops.exec('i=0; while [ $i -lt 100 ]; do echo tick; sleep 0.05; i=$((i+1)); done', process.cwd(), {
        onData: () => {},
        env: process.env,
      }),
      (error: Error) => {
        assert.match(error.message, /到了默认上限，已自动停下/);
        assert.match(error.message, /timeout 参数（秒）/);
        return true;
      },
    );
  });

  it('显式传了 timeout 的命令不吃默认上限，也不会被判静默', async () => {
    const ops = trackedBashOperations({ idleTimeoutMs: 100, defaultTimeoutMs: 100 });
    const { exitCode } = await ops.exec('sleep 0.4; echo ok', process.cwd(), {
      onData: () => {},
      timeout: 5,
      env: process.env,
    });
    assert.equal(exitCode, 0);
  });
});

describe('自由对话的本地工具', () => {
  it('没绑仓库也带 bash 和读写工具，系统提示词不再说不能执行命令', () => {
    for (const name of ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']) assert.ok(chatToolNames(false).includes(name), name);
    const prompt = systemPromptFor(false, false);
    assert.doesNotMatch(prompt, /不能执行本地命令|不能读写本地文件/);
    assert.match(prompt, /工作目录是一个空的临时目录/);
  });
});

describe('Chrome 浏览器 MCP 的规则', () => {
  it('启用了 chrome-devtools 类服务才提示别点开新窗口的入口', () => {
    const prompt = systemPromptFor(true, false, '', undefined, true, true);
    assert.match(prompt, /不要用 click 点会在新窗口打开的入口/);
    assert.match(prompt, /navigate_page/);
    // 没开 chrome-devtools 的 MCP、完全没有 MCP 都不带这段。
    assert.equal(systemPromptFor(true, false, '', undefined, true).includes('Chrome 浏览器 MCP'), false);
    assert.equal(systemPromptFor(true, false).includes('Chrome 浏览器 MCP'), false);
  });
});

describe('指挥官会话的工具和提示词', () => {
  it('工具只留派单四件套和只读的搜索 / 记忆，不声明文件、命令、编辑和浏览器工具', () => {
    const tools = enabledToolNames(true, true, { commander: true });
    assert.deepEqual(tools, ['search_web', 'memory_view', 'memory_search']);
    assert.deepEqual([...COMMANDER_TOOL_NAMES], ['commander_dispatch', 'commander_followup', 'commander_tasks', 'commander_stop']);
    const all = [...tools, ...COMMANDER_TOOL_NAMES];
    for (const banned of ['bash', 'read', 'edit', 'write', 'grep', 'find', 'ls', 'browser_open']) {
      assert.ok(!all.includes(banned), `${banned} 不该出现在指挥官会话`);
    }
  });

  it('普通会话和只读任务的工具集保持原样', () => {
    for (const name of ['bash', 'read', 'edit', 'write']) assert.ok(enabledToolNames(false).includes(name), name);
    const readOnly = enabledToolNames(true, true, { readOnly: true });
    assert.ok(readOnly.includes('read'));
    assert.ok(readOnly.includes('search_web'));
    assert.ok(!readOnly.includes('bash'));
    assert.ok(!readOnly.includes('browser_open'));
  });

  it('指挥官会话的提示词只留角色说明、搜索和记忆，不再写 read / bash 的用法', () => {
    const prompt = systemPromptFor(false, false, '', '全局记忆（/memories/global）：还没有', false, false, '你是指挥官。', true);
    assert.match(prompt, /^你是指挥官。/);
    assert.match(prompt, /search_web/);
    assert.match(prompt, /全局记忆/);
    assert.doesNotMatch(prompt, /bash：命令默认没有显式超时/);
    assert.doesNotMatch(prompt, /读文件用 read/);
    assert.doesNotMatch(prompt, /工作方式：/);
  });
});
