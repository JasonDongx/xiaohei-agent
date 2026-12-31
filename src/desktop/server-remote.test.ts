// 端到端：真的启动 Host，开手机远程口（监听在本机回环地址上，测试里放开对端检查），模型端是本机假网关。
// 验证门禁和权限规矩在整条链路上真的生效：手机运行跟随确认模式、高风险确认要输确认码、提醒类确认免码、输错锁定、白名单、撤销。
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fakeGateway } from '../test-fixtures/fake-gateway.ts';
import { openChatSession } from './chat-sessions.ts';
import { frames } from '../test-fixtures/sse-frames.ts';
import type { ApprovalMode, SessionView } from './protocol.ts';
import { startDesktopServer, type RunningDesktopServer } from './server.ts';

describe('手机远程入口（真 Host + 假网关）', () => {
  const gateway = fakeGateway();
  const saved = { ...process.env };
  let root = '';
  let server: RunningDesktopServer;
  let local = '';
  let remote = '';
  let cookie = '';
  let deviceId = '';

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
  const asLocal = (pathname: string, init: RequestInit = {}) =>
    fetch(`${local}${pathname}`, { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  const asPhone = (pathname: string, init: RequestInit = {}, withCookie = cookie) =>
    fetch(`${remote}${pathname}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(withCookie ? { cookie: withCookie } : {}), ...init.headers },
    });
  const setMode = (approvalMode: ApprovalMode) =>
    asLocal('/api/prefs', { method: 'PUT', body: JSON.stringify({ approvalMode }) });

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'xh-remote-e2e-'));
    process.env.XIAOHEI_BASE_URL = await gateway.listen();
    process.env.XIAOHEI_API_KEY = 'test_key';
    process.env.XIAOHEI_MODEL = 'api/claude-fake';
    process.env.PI_CODING_AGENT_DIR = path.join(root, 'data', 'pi-agent');
    server = await startDesktopServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(root, 'data'),
      webRoot: path.join(root, 'web'),
      autoSchedule: false,
      // 假的缩图器：不真的解码，只证明大图走了它、小图没走。
      thumbnail: async (image) => ({ data: Buffer.from(`THUMB:${image.length}`), mimeType: image[0] === 8 ? 'image/png' : 'image/jpeg' }),
      remote: { address: () => '127.0.0.1', allowPeer: () => true, port: 0, reconcileMs: 3_600_000 },
    });
    local = `http://127.0.0.1:${server.port}`;

    // 在电脑上打开远程入口、点「添加手机」，手机拿配对码换设备令牌。
    const status = await json<{ remote: { url: string } }>(
      await asLocal('/api/remote', { method: 'PUT', body: JSON.stringify({ enabled: true }) }),
    );
    remote = status.remote.url;
    const { pairing } = await json<{ pairing: { code: string } }>(await asLocal('/api/remote/pairing', { method: 'POST' }));
    const paired = await asPhone('/remote/pair', { method: 'POST', body: JSON.stringify({ code: pairing.code, name: '测试手机' }) }, '');
    assert.equal(paired.status, 200);
    cookie = paired.headers.get('set-cookie')!.split(';')[0]!;
    deviceId = (await json<{ device: { id: string } }>(paired)).device.id;
  });

  after(async () => {
    await server.close();
    await gateway.close();
    for (const key of ['XIAOHEI_BASE_URL', 'XIAOHEI_API_KEY', 'XIAOHEI_MODEL', 'PI_CODING_AGENT_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true });
  });

  /** 标题先手动改掉，免得自动起名也去占假网关的脚本。 */
  async function newSession(through: typeof asPhone | typeof asLocal): Promise<string> {
    const created = await through('/api/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: null }) });
    assert.equal(created.status, 201);
    const { session } = await json<{ session: SessionView }>(created);
    assert.equal((await through(`/api/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: '端到端' }) })).status, 200);
    return session.id;
  }

  /** 发一问读到停在确认上，然后掐掉连接（手机锁屏）。返回运行 id、确认 id 和风险提示。 */
  async function startUntilApproval(through: typeof asPhone | typeof asLocal, sessionId: string) {
    const response = await through(`/api/sessions/${sessionId}/chat`, { method: 'POST', body: JSON.stringify({ message: '写个文件' }) });
    assert.equal(response.status, 200);
    let runId = '';
    for await (const frame of frames(response)) {
      if (frame.event.type === 'run.started') runId = frame.event.runId;
      if (frame.event.type === 'approval.requested') {
        return { runId, approvalId: frame.event.approval.id, risk: frame.event.approval.risk, rule: frame.event.approval.rule };
      }
    }
    throw new Error('运行没有停在确认上');
  }

  /** 手机从头接回一个运行，读到它收尾。返回所有事件类型。 */
  async function readToEnd(runId: string): Promise<string[]> {
    const types: string[] = [];
    for await (const frame of frames(await asPhone(`/api/runs/${runId}/events?after=0`))) types.push(frame.event.type);
    return types;
  }

  const decide = (runId: string, approvalId: string, body: Record<string, unknown>) =>
    asPhone(`/api/runs/${runId}/approvals/${approvalId}`, { method: 'POST', body: JSON.stringify(body) });

  /** 到目前为止，假网关收到几次「命令审查」请求（审查模型的提示词里有「把关」）。 */
  const reviewRequests = () => gateway.requests.filter((body) => JSON.stringify(body.system).includes('把关')).length;

  /** 假网关的脚本：模型要跑一条命令 → 审查模型说要问用户 → 收到结果后收尾。 */
  const reviewAsksScript = () =>
    gateway.steps([
      { tool: 'bash', input: { command: 'echo hello > out.txt' } },
      { text: '{"decision":"ask","reason":"测试：要问用户"}' },
      { text: '写好了' },
    ]);

  const sessionOf = async (id: string) =>
    (await json<{ sessions: SessionView[] }>(await asPhone('/api/sessions'))).sessions.find((item) => item.id === id)!;

  it('手机能看会话、新建会话、改标题', async () => {
    const id = await newSession(asPhone);
    const list = await json<{ sessions: SessionView[] }>(await asPhone('/api/sessions'));
    assert.equal(list.sessions.find((item) => item.id === id)?.title, '端到端');
    assert.equal((await asPhone('/api/meta')).status, 200);
    assert.equal((await asPhone('/remote/me')).status, 200);
  });

  it('手机列表 view=phone 只发首页会显示的会话，include 的一定带上；不带参数还是全量', async () => {
    const shown = await newSession(asPhone);
    const archived = await newSession(asPhone);
    assert.equal((await asPhone(`/api/sessions/${archived}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).status, 200);

    const slim = await json<{ sessions: SessionView[] }>(await asPhone('/api/sessions?view=phone'));
    assert.ok(slim.sessions.some((item) => item.id === shown));
    assert.ok(!slim.sessions.some((item) => item.id === archived), '归档的手机不显示，不该发');

    const withOpen = await json<{ sessions: SessionView[] }>(await asPhone(`/api/sessions?view=phone&include=${archived}`));
    assert.ok(withOpen.sessions.some((item) => item.id === archived), '此刻打开着的会话一定带上');

    const full = await json<{ sessions: SessionView[] }>(await asPhone('/api/sessions'));
    assert.ok(full.sessions.some((item) => item.id === archived), '不带 view 就是全量，桌面界面没受影响');
  });

  it('手机口的响应支持 gzip 和 304；本机口不压缩', async () => {
    const first = await asPhone('/api/sessions', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag, '手机口的 JSON 带校验值');
    const again = await asPhone('/api/sessions', { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);

    const onDesktop = await asLocal('/api/sessions', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(onDesktop.headers.get('etag'), null, '本机口行为没变');
    assert.equal(onDesktop.headers.get('content-encoding'), null);
  });

  describe('手机读对话：只取最近几轮、图片先给缩略图', () => {
    const BASE = 1_760_000_000_000;
    const big = Buffer.alloc(40 * 1024, 7);
    /** 假缩图器认首字节 8 为「带透明」的图，缩出来是 PNG。 */
    const translucent = Buffer.alloc(40 * 1024, 8);
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
    /** 第 n 轮提问的条目 id：时间戳 BASE + 2(n-1)。 */
    const userId = (n: number) => `user-${BASE + 2 * (n - 1)}`;
    let sessionId = '';

    before(async () => {
      sessionId = await newSession(asPhone);
      const manager = await openChatSession(path.join(root, 'data'), sessionId, root);
      for (let n = 1; n <= 8; n++) {
        const text = { type: 'text', text: `问题 ${n}` };
        const content =
          n === 3
            ? [text, { type: 'image', data: big.toString('base64'), mimeType: 'image/png' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }]
            : n === 4
              ? [text, { type: 'image', data: big.toString('base64'), mimeType: 'image/svg+xml' }]
              : n === 5
                ? [text, { type: 'image', data: translucent.toString('base64'), mimeType: 'image/png' }]
                : [text];
        manager.appendMessage({ role: 'user', content, timestamp: BASE + 2 * (n - 1) } as never);
        manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `回答 ${n}` }], stopReason: 'stop', usage, timestamp: BASE + 2 * (n - 1) + 1 } as never);
      }
    });

    type Page = { items: { id: string; kind: string; images?: unknown[]; imageRefs?: { bytes: number; mimeType: string }[] }[]; hasMore?: boolean; olderTurns?: number; updatedAt?: string };
    const page = async (query: string, through: typeof asPhone | typeof asLocal = asPhone) =>
      json<Page>(await through(`/api/sessions/${sessionId}/messages${query}`));

    it('不带参数：整段对话，和以前完全一样（桌面界面用）', async () => {
      const all = await page('', asLocal);
      assert.equal(all.items.length, 16);
      assert.equal(all.hasMore, undefined);
      assert.equal(all.items.find((item) => item.id === userId(3))?.images?.length, 2, '图片内容还在');
    });

    it('带回会话的 updatedAt：桌面端拿它判断缓存的时间线还新不新', async () => {
      const session = await sessionOf(sessionId);
      assert.equal((await page('', asLocal)).updatedAt, session.updatedAt);
    });

    it('turns=3：最近三轮，告诉手机前面还有几轮；before 往前翻，翻到头 hasMore 为 false', async () => {
      const latest = await page('?turns=3');
      assert.deepEqual(latest.items.map((item) => item.id).filter((id) => id.startsWith('user-')), [userId(6), userId(7), userId(8)]);
      assert.equal(latest.hasMore, true);
      assert.equal(latest.olderTurns, 5);

      const middle = await page(`?turns=3&before=${userId(6)}`);
      assert.deepEqual(middle.items.filter((item) => item.kind === 'user').map((item) => item.id), [userId(3), userId(4), userId(5)]);
      assert.equal(middle.olderTurns, 2);

      const first = await page(`?turns=3&before=${userId(3)}`);
      assert.deepEqual(first.items.filter((item) => item.kind === 'user').map((item) => item.id), [userId(1), userId(2)]);
      assert.equal(first.hasMore, false);
      assert.equal(first.olderTurns, 0);
    });

    it('turns 不合法回 400，before 找不到回 404', async () => {
      for (const bad of ['0', '-1', '2.5', 'abc', '51']) {
        assert.equal((await asPhone(`/api/sessions/${sessionId}/messages?turns=${bad}`)).status, 400, bad);
      }
      assert.equal((await asPhone(`/api/sessions/${sessionId}/messages?turns=3&before=nope`)).status, 404);
    });

    it('images=ref：提问里的图换成引用，不带 base64', async () => {
      const slim = await page('?turns=8&images=ref');
      const item = slim.items.find((entry) => entry.id === userId(3))!;
      assert.equal(item.images, undefined);
      assert.deepEqual(item.imageRefs?.map((ref) => ref.bytes), [big.length, 2]);
      assert.ok(JSON.stringify(slim).length < 6000, '整段对话几 KB，不带图片内容');
      assert.ok(Array.isArray((await page('?turns=8')).items.find((entry) => entry.id === userId(3))?.images), '不带 images=ref 时图片内容照旧');
    });

    it('图片接口：大图 thumb 走缩图器，full 给原图；小图不缩；长期缓存', async () => {
      const base = `/api/sessions/${sessionId}/images/${userId(3)}`;
      const thumb = await asPhone(`${base}/0?size=thumb`);
      assert.equal(thumb.status, 200);
      assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
      assert.equal(thumb.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      assert.equal(await thumb.text(), `THUMB:${big.length}`);

      const full = await asPhone(`${base}/0?size=full`);
      assert.equal(full.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), big);

      const small = await asPhone(`${base}/1?size=thumb`);
      assert.equal(small.headers.get('content-type'), 'image/png', '小图不缩，原样给');
      assert.deepEqual(Buffer.from(await small.arrayBuffer()), Buffer.from('hi'));

      assert.equal((await asPhone(`${base}/0`)).headers.get('content-type'), 'image/png', '不写 size 就是原图');
    });

    it('图片接口：缩图器说这张带透明（缩成 PNG），就按 PNG 发，不把类型写死成 JPEG', async () => {
      const reply = await asPhone(`/api/sessions/${sessionId}/images/${userId(5)}/0?size=thumb`);
      assert.equal(reply.headers.get('content-type'), 'image/png');
      assert.equal(await reply.text(), `THUMB:${translucent.length}`);
    });

    it('图片接口：找不到、类型不对、size 不对都不出图', async () => {
      const get = (item: string, index: number | string, size = 'thumb') =>
        asPhone(`/api/sessions/${sessionId}/images/${item}/${index}?size=${size}`);
      assert.equal((await get(userId(3), 2)).status, 404, '下标越界');
      assert.equal((await get(userId(1), 0)).status, 404, '这条提问没有图');
      assert.equal((await get('assistant-1', 0)).status, 404, '不是提问');
      assert.equal((await get('user-1', 0)).status, 404, '条目不存在');
      assert.equal((await get(userId(3), 0, 'huge')).status, 400);
      const svg = await get(userId(4), 0);
      assert.equal(svg.status, 415, 'svg 同源打开会执行脚本，一律不给');
      assert.equal((await asPhone('/api/sessions/nope/images/user-1/0')).status, 404);
    });

    it('没配对的手机取不到图', async () => {
      assert.equal((await asPhone(`/api/sessions/${sessionId}/images/${userId(3)}/0?size=thumb`, {}, '')).status, 401);
    });
  });

  it('改权限、管设备、配对这些只能在电脑上：手机请求被拒，状态没被改', async () => {
    await setMode('manual');
    assert.equal((await asPhone('/api/prefs', { method: 'PUT', body: JSON.stringify({ approvalMode: 'full' }) })).status, 403);
    assert.equal((await asPhone('/api/remote', { method: 'PUT', body: JSON.stringify({ enabled: false }) })).status, 403);
    assert.equal((await asPhone('/api/remote/pairing', { method: 'POST' })).status, 403);
    assert.equal((await asPhone('/api/remote/confirm-code', { method: 'PUT', body: JSON.stringify({ code: '999999' }) })).status, 403);
    assert.equal((await asPhone('/api/remote/unlock', { method: 'POST' })).status, 403);
    // 命令白名单：手机能看能删，不能直接加（加只走确认卡片，要确认码）。
    assert.equal((await asPhone('/api/approval-rules', { method: 'GET' })).status, 200);
    assert.equal((await asPhone('/api/approval-rules', { method: 'POST', body: JSON.stringify({ pattern: 'ls *' }) })).status, 403);
    assert.equal((await asPhone('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: '/etc' }) })).status, 403);

    const prefs = await json<{ prefs: { approvalMode: string } }>(await asLocal('/api/prefs'));
    assert.equal(prefs.prefs.approvalMode, 'manual');
    const status = await json<{ remote: { enabled: boolean; confirmCodeSet: boolean; devices: unknown[] } }>(await asLocal('/api/remote'));
    assert.equal(status.remote.enabled, true);
    assert.equal(status.remote.confirmCodeSet, false);
    assert.equal(status.remote.devices.length, 1);
  });

  it('对照：电脑上发起的运行，桌面选了「全自动」就是全自动，命令不问也不过审查', async () => {
    await setMode('full');
    const sessionId = await newSession(asLocal);
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '写好了' }]);
    const response = await asLocal(`/api/sessions/${sessionId}/chat`, { method: 'POST', body: JSON.stringify({ message: '写个文件' }) });
    const types: string[] = [];
    let runId = '';
    for await (const frame of frames(response)) {
      types.push(frame.event.type);
      if (frame.event.type === 'run.started') runId = frame.event.runId;
    }

    assert.ok(!types.includes('approval.requested'));
    assert.equal(types.at(-1), 'run.completed');
    assert.equal(reviewRequests(), 0, '全自动不过审查');
    await asLocal(`/api/runs/${runId}/memory`);
  });

  it('手机发起的运行跟随当前确认模式：桌面选了「全自动」就不再降成「自动」，普通命令不过审查也不问', async () => {
    await setMode('full');
    const sessionId = await newSession(asPhone);
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '写好了' }]);
    const beforeReviews = reviewRequests();
    const response = await asPhone(`/api/sessions/${sessionId}/chat`, { method: 'POST', body: JSON.stringify({ message: '写个文件' }) });
    assert.equal(response.status, 200);
    const types: string[] = [];
    let runId = '';
    for await (const frame of frames(response)) {
      types.push(frame.event.type);
      if (frame.event.type === 'run.started') runId = frame.event.runId;
    }

    assert.ok(!types.includes('approval.requested'), '全自动下普通命令不弹确认');
    assert.equal(types.at(-1), 'run.completed');
    assert.equal(reviewRequests(), beforeReviews, '全自动不过审查');
    await asLocal(`/api/runs/${runId}/memory`);
  });

  it('手机跟随「全自动」时底线不松：碰到私钥文件仍弹确认，手机上不带确认码放行被拒', async () => {
    await setMode('full');
    const secretFile = path.join(root, 'phone-bottom-line.pem');
    await writeFile(secretFile, 'fake private key', 'utf8');
    const sessionId = await newSession(asPhone);
    gateway.steps([
      { tool: 'bash', input: { command: `cat ${secretFile}` } },
      { text: '那就不读了' },
    ]);

    const response = await asPhone(`/api/sessions/${sessionId}/chat`, { method: 'POST', body: JSON.stringify({ message: '看下证书' }) });
    assert.equal(response.status, 200);
    let runId = '';
    let asked = 0;
    for await (const frame of frames(response)) {
      if (frame.event.type === 'run.started') runId = frame.event.runId;
      if (frame.event.type === 'approval.requested') {
        asked++;
        assert.match(frame.event.approval.risk ?? '', /密钥或证书/);
        assert.equal(frame.event.approval.grantLabel, undefined, '私钥底线不能本会话免问');
        // 私钥确认属于高危确认：手机上不带确认码点「允许」不放行（此时还没设确认码）。
        const blocked = await decide(runId, frame.event.approval.id, { decision: 'allow' });
        assert.equal(blocked.status, 403);
        assert.equal((await decide(runId, frame.event.approval.id, { decision: 'deny' })).status, 200);
      }
    }
    assert.equal(asked, 1);
    assert.equal((await readToEnd(runId)).at(-1), 'run.completed');
    await asLocal(`/api/runs/${runId}/memory`);
  });

  it('带风险提示的确认：没设确认码不放行；设了之后要带码；错的不放行；对的放行；规则套不上命令时放不进白名单', async () => {
    await setMode('auto');
    const sessionId = await newSession(asPhone);
    reviewAsksScript();
    const { runId, approvalId } = await startUntilApproval(asPhone, sessionId);

    const noCode = await decide(runId, approvalId, { decision: 'allow' });
    assert.equal(noCode.status, 403);
    assert.match((await json<{ error: string }>(noCode)).error, /先在电脑上设置确认码/);
    // 「以后都允许」会长期放宽权限，没设确认码时同样不行，提示也说的是这件事。
    const foreverNoCode = await decide(runId, approvalId, { decision: 'allow-always', rule: 'echo *' });
    assert.equal(foreverNoCode.status, 403);
    assert.match((await json<{ error: string }>(foreverNoCode)).error, /长期放宽权限/);

    assert.equal((await asLocal('/api/remote/confirm-code', { method: 'PUT', body: JSON.stringify({ code: '12345' }) })).status, 400);
    assert.equal((await asLocal('/api/remote/confirm-code', { method: 'PUT', body: JSON.stringify({ code: '123456' }) })).status, 200);

    const missing = await decide(runId, approvalId, { decision: 'allow' });
    assert.equal(missing.status, 403);
    assert.match((await json<{ error: string }>(missing)).error, /需要输入确认码/);

    const wrong = await decide(runId, approvalId, { decision: 'allow', confirmCode: '000000' });
    assert.equal(wrong.status, 403);
    assert.match((await json<{ error: string }>(wrong)).error, /还能试 4 次/, '没带码那次不算输错');

    // 「以后都允许」要码，码对了也要看规则：这条审查认为要问的确认带着白名单规则，
    // 但 `echo *` 套不上带重定向的命令，服务端把关，确认仍然挂着。
    const always = await decide(runId, approvalId, { decision: 'allow-always', confirmCode: '123456', rule: 'echo *' });
    assert.equal(always.status, 400);
    assert.ok((await json<{ error: string }>(always)).error.length > 0);

    assert.equal((await decide(runId, approvalId, { decision: 'allow', confirmCode: '123456' })).status, 200);
    const types = await readToEnd(runId);
    assert.ok(types.indexOf('tool.completed') > types.indexOf('approval.requested'), '放行后命令真的跑了');
    assert.equal(types.at(-1), 'run.completed');
    await asLocal(`/api/runs/${runId}/memory`);
  });

  it('拒绝不用确认码；拒绝后运行照常收尾', async () => {
    await setMode('auto');
    const sessionId = await newSession(asPhone);
    reviewAsksScript();
    const { runId, approvalId } = await startUntilApproval(asPhone, sessionId);

    assert.equal((await decide(runId, approvalId, { decision: 'deny' })).status, 200);
    const types = await readToEnd(runId);
    assert.equal(types.at(-1), 'run.completed');
    await asLocal(`/api/runs/${runId}/memory`);
  });

  it('手机上点「以后都允许」：要确认码；码对了规则存进白名单、电脑端同步看得到，同样的命令之后不再问；手机能看也能删', async () => {
    await setMode('manual');
    await asLocal('/api/remote/confirm-code', { method: 'PUT', body: JSON.stringify({ code: '123456' }) });
    const sessionId = await newSession(asPhone);
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '写好了' }]);
    const { runId, approvalId, risk, rule } = await startUntilApproval(asPhone, sessionId);
    assert.equal(risk, undefined, '普通命令的确认没有风险提示');
    assert.ok(rule, '普通命令的确认带着预填的白名单规则');
    const localRules = async () => (await json<{ rules: { id: string; pattern: string }[] }>(await asLocal('/api/approval-rules'))).rules;
    const phoneRules = async () => (await json<{ rules: { id: string; pattern: string }[] }>(await asPhone('/api/approval-rules'))).rules;
    assert.deepEqual(await phoneRules(), []);

    // 要确认码：没带不行、带错不行，都没存进去。
    const noCode = await decide(runId, approvalId, { decision: 'allow-always', rule });
    assert.equal(noCode.status, 403);
    assert.match((await json<{ error: string }>(noCode)).error, /「以后都允许」需要输入确认码/);
    const wrong = await decide(runId, approvalId, { decision: 'allow-always', rule, confirmCode: '000000' });
    assert.equal(wrong.status, 403);
    assert.match((await json<{ error: string }>(wrong)).error, /还能试 4 次/);
    assert.deepEqual(await localRules(), []);

    // 码对了，规则不合格（rm 这类不能用星号）：服务端照样把关，确认仍然挂着。
    const unfit = await decide(runId, approvalId, { decision: 'allow-always', rule: 'rm *', confirmCode: '123456' });
    assert.equal(unfit.status, 400);
    assert.deepEqual(await localRules(), []);

    // 码对、规则合格：存下来并放行，运行接着跑完。
    assert.equal((await decide(runId, approvalId, { decision: 'allow-always', rule, confirmCode: '123456' })).status, 200);
    assert.equal((await readToEnd(runId)).at(-1), 'run.completed');
    await asLocal(`/api/runs/${runId}/memory`);

    // 电脑端同步看得到同一条；手机上看到的也是同一条。
    const saved = await localRules();
    assert.deepEqual(saved.map((item) => item.pattern), [rule]);
    assert.deepEqual((await phoneRules()).map((item) => item.id), [saved[0]!.id]);

    // 同样的命令之后手机上也不再问（规则是 Host 里一份，所有设备、所有会话共用）。
    const again = await newSession(asPhone);
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '又写好了' }]);
    const types: string[] = [];
    let secondRun = '';
    for await (const frame of frames(await asPhone(`/api/sessions/${again}/chat`, { method: 'POST', body: JSON.stringify({ message: '再来一次' }) }))) {
      types.push(frame.event.type);
      if (frame.event.type === 'run.started') secondRun = frame.event.runId;
    }
    assert.ok(!types.includes('approval.requested'), '命中白名单，不再问');
    assert.equal(types.at(-1), 'run.completed');
    await asLocal(`/api/runs/${secondRun}/memory`);

    // 手机上删掉它（不用确认码：删只会让小黑更爱问）：电脑端同步消失，同样的命令又要问了。
    assert.equal((await asPhone(`/api/approval-rules/${saved[0]!.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await localRules(), []);
    assert.equal((await asPhone(`/api/approval-rules/${saved[0]!.id}`, { method: 'DELETE' })).status, 404, '已经删了');
    const third = await newSession(asPhone);
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '好' }]);
    const asked = await startUntilApproval(asPhone, third);
    assert.equal((await decide(asked.runId, asked.approvalId, { decision: 'deny' })).status, 200);
    await readToEnd(asked.runId);
    await asLocal(`/api/runs/${asked.runId}/memory`);
  });

  it('确认码连续输错 5 次锁定：之后输对了也不行，回电脑解锁才恢复', async () => {
    await setMode('auto');
    await asLocal('/api/remote/confirm-code', { method: 'PUT', body: JSON.stringify({ code: '123456' }) });
    const sessionId = await newSession(asPhone);
    reviewAsksScript();
    const { runId, approvalId } = await startUntilApproval(asPhone, sessionId);

    for (let left = 4; left >= 1; left--) {
      const wrong = await decide(runId, approvalId, { decision: 'allow', confirmCode: '000000' });
      assert.equal(wrong.status, 403);
      assert.match((await json<{ error: string }>(wrong)).error, new RegExp(`还能试 ${left} 次`));
    }
    assert.equal((await decide(runId, approvalId, { decision: 'allow', confirmCode: '000000' })).status, 423);
    assert.equal((await decide(runId, approvalId, { decision: 'allow', confirmCode: '123456' })).status, 423, '锁定后对的也不行');
    assert.equal((await decide(runId, approvalId, { decision: 'deny' })).status, 200, '锁定不影响拒绝');
    assert.equal((await readToEnd(runId)).at(-1), 'run.completed');
    assert.equal((await json<{ remote: { locked: boolean } }>(await asLocal('/api/remote'))).remote.locked, true);

    // 回电脑解锁后，新的一轮确认用对的码能放行。
    await asLocal('/api/remote/unlock', { method: 'POST' });
    const second = await newSession(asPhone);
    reviewAsksScript();
    const next = await startUntilApproval(asPhone, second);
    assert.equal((await decide(next.runId, next.approvalId, { decision: 'allow', confirmCode: '123456' })).status, 200);
    assert.equal((await readToEnd(next.runId)).at(-1), 'run.completed');
    await asLocal(`/api/runs/${runId}/memory`);
    await asLocal(`/api/runs/${next.runId}/memory`);
  });

  it('不带风险提示的确认（普通命令的「问一下」）：手机直接点允许就行，不用确认码；也能接管电脑上发起的运行', async () => {
    await setMode('manual');
    const sessionId = await newSession(asLocal);
    gateway.steps([{ tool: 'bash', input: { command: 'echo hello > out.txt' } }, { text: '写好了' }]);
    // 电脑上发起，读到确认后掐掉。
    const started = await startUntilApproval(asLocal, sessionId);
    assert.equal(started.risk, undefined, '普通命令的确认没有风险提示');

    // 手机在会话列表里看到它在跑，凭 runId 接上、批准。
    assert.equal((await sessionOf(sessionId)).activeRun?.runId, started.runId);
    assert.equal((await decide(started.runId, started.approvalId, { decision: 'allow' })).status, 200);
    assert.equal((await readToEnd(started.runId)).at(-1), 'run.completed');
    await asLocal(`/api/runs/${started.runId}/memory`);
  });

  it('带「本会话不再询问」的提醒类确认（读仓库外普通文件）：手机放行和本会话免问都不要确认码，免问后同类不再弹', async () => {
    // 前置确认码已设置且未锁定（前面用例已设 123456 并解锁）：下面不带码还能过，才证明真的没要码。
    const me = await json<{ locked: boolean; confirmCodeSet: boolean }>(await asPhone('/remote/me'));
    assert.equal(me.confirmCodeSet, true);
    assert.equal(me.locked, false);

    await setMode('manual');
    const outsideFile = path.join(root, 'outside-note.txt');
    await writeFile(outsideFile, 'outside content', 'utf8');

    // 会话一：第一次读点「本会话不再询问」（不带码）→ 200；同一轮第二次读不再弹确认。
    const sessionId = await newSession(asPhone);
    gateway.steps([
      { tool: 'read', input: { path: outsideFile } },
      { tool: 'read', input: { path: outsideFile } },
      { text: '读完了' },
    ]);
    const firstResponse = await asPhone(`/api/sessions/${sessionId}/chat`, { method: 'POST', body: JSON.stringify({ message: '读一下' }) });
    assert.equal(firstResponse.status, 200);
    let runId = '';
    let firstApprovals = 0;
    const types: string[] = [];
    for await (const frame of frames(firstResponse)) {
      types.push(frame.event.type);
      if (frame.event.type === 'run.started') runId = frame.event.runId;
      if (frame.event.type === 'approval.requested') {
        firstApprovals++;
        assert.match(frame.event.approval.risk ?? '', /仓库外/);
        assert.ok(frame.event.approval.grantLabel, '带「本会话不再询问」选项');
        assert.equal((await decide(runId, frame.event.approval.id, { decision: 'allow-session' })).status, 200);
      }
    }
    assert.equal(firstApprovals, 1, '免问之后第二次读不再弹确认');
    assert.equal(types.at(-1), 'run.completed');
    await asLocal(`/api/runs/${runId}/memory`);

    // 会话二（新会话免问记录不互通）：单次点「允许」也不带确认码，直接放行跑完。
    const secondSession = await newSession(asPhone);
    gateway.steps([{ tool: 'read', input: { path: outsideFile } }, { text: '也读完了' }]);
    const secondResponse = await asPhone(`/api/sessions/${secondSession}/chat`, { method: 'POST', body: JSON.stringify({ message: '再读一下' }) });
    assert.equal(secondResponse.status, 200);
    let secondRunId = '';
    let secondApprovals = 0;
    const secondTypes: string[] = [];
    for await (const frame of frames(secondResponse)) {
      secondTypes.push(frame.event.type);
      if (frame.event.type === 'run.started') secondRunId = frame.event.runId;
      if (frame.event.type === 'approval.requested') {
        secondApprovals++;
        assert.equal((await decide(secondRunId, frame.event.approval.id, { decision: 'allow' })).status, 200);
      }
    }
    assert.equal(secondApprovals, 1);
    assert.equal(secondTypes.at(-1), 'run.completed');
    await asLocal(`/api/runs/${secondRunId}/memory`);
  });

  it('在电脑上移除设备：手机的令牌马上失效', async () => {
    assert.equal((await asPhone('/remote/me')).status, 200);
    const removed = await asLocal(`/api/remote/devices/${deviceId}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    await sleep(20);
    assert.equal((await asPhone('/remote/me')).status, 401);
    assert.equal((await asPhone('/api/sessions')).status, 401);
  });

  it('关掉远程入口：手机连不上，运行不受影响', async () => {
    await asLocal('/api/remote', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
    await assert.rejects(asPhone('/remote/me'));
    assert.equal((await json<{ remote: { listening: boolean } }>(await asLocal('/api/remote'))).remote.listening, false);
  });
});
