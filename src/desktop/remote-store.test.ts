import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  cleanName,
  DEVICE_IDLE_EXPIRY_MS,
  MAX_CONFIRM_FAILURES,
  MAX_DEVICES,
  RemoteStore,
  RemoteStoreError,
} from './remote-store.ts';

let dir = '';
const opened: RemoteStore[] = [];

/** 打开一个存储并记下来，测试结束时等它的后台写盘落完再删目录。 */
async function open(now?: () => number): Promise<RemoteStore> {
  const store = await RemoteStore.open(dir, now);
  opened.push(store);
  return store;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'xh-remote-store-'));
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((store) => store.idle()));
  await rm(dir, { recursive: true, force: true });
});

describe('设备和令牌', () => {
  it('配对出的令牌能认出设备；文件里只有哈希，没有令牌，权限 0600', async () => {
    const store = await open();
    const { device, token } = await store.addDevice('我的手机');

    assert.equal(store.authenticate(token)?.id, device.id);
    const raw = await readFile(path.join(dir, 'remote.json'), 'utf8');
    assert.ok(!raw.includes(token), '令牌明文不能落盘');
    assert.match(raw, /"tokenHash": "[0-9a-f]{64}"/);
    assert.equal((await stat(path.join(dir, 'remote.json'))).mode & 0o777, 0o600);
  });

  it('不认识的令牌、空令牌、被截断的令牌都认不出来', async () => {
    const store = await open();
    const { token } = await store.addDevice('手机');

    assert.equal(store.authenticate(''), undefined);
    assert.equal(store.authenticate('nope'), undefined);
    assert.equal(store.authenticate(token.slice(0, -1)), undefined);
    assert.equal(store.authenticate(`${token}x`), undefined);
  });

  it('重新打开（相当于重启 Host）后设备还在、令牌还管用', async () => {
    const first = await open();
    const { device, token } = await first.addDevice('手机');

    const second = await open();
    assert.equal(second.authenticate(token)?.id, device.id);
    assert.deepEqual(second.devices().map((item) => item.name), ['手机']);
  });

  it('撤销之后令牌立刻失效，重启后也一样', async () => {
    const store = await open();
    const { device, token } = await store.addDevice('手机');

    assert.equal(await store.revoke(device.id), true);
    assert.equal(store.authenticate(token), undefined);
    assert.equal(await store.revoke(device.id), false);
    assert.equal((await open()).authenticate(token), undefined);
  });

  it('太久没来的设备作废，要重新配对', async () => {
    let now = Date.parse('2026-12-10T00:00:00Z');
    const store = await open(() => now);
    const { token } = await store.addDevice('手机');

    now += DEVICE_IDLE_EXPIRY_MS - 1000;
    assert.ok(store.authenticate(token), '快到期时来过一次，要续上');
    now += DEVICE_IDLE_EXPIRY_MS - 1000;
    assert.ok(store.authenticate(token), '从上次来过算，还没到期');
    now += DEVICE_IDLE_EXPIRY_MS + 1000;
    assert.equal(store.authenticate(token), undefined);
  });

  it('设备数有上限，满了再配对报错，已有的不受影响', async () => {
    const store = await open();
    for (let index = 0; index < MAX_DEVICES; index++) await store.addDevice(`手机${index}`);

    await assert.rejects(store.addDevice('多的一台'), (error) => error instanceof RemoteStoreError && error.kind === 'device-limit');
    assert.equal(store.devices().length, MAX_DEVICES);
  });

  it('设备名去掉控制字符、压空白、限长，空的叫「手机」', () => {
    assert.equal(cleanName('  我的\n手机\t'), '我的 手机');
    assert.equal(cleanName(''), '手机');
    assert.equal(cleanName('\u0000\u0007'), '手机');
    assert.equal(cleanName('x'.repeat(100)).length, 40);
  });

  it('文件里手改出来的坏设备（令牌哈希格式不对、重复 id）读的时候丢掉，不影响别的', async () => {
    const good = await open();
    const { device, token } = await good.addDevice('好的');
    const file = path.join(dir, 'remote.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    data.devices.push({ ...data.devices[0], id: 'dev-bad', tokenHash: 'zzz' });
    data.devices.push({ ...data.devices[0] });
    data.port = 80;
    await writeFile(file, JSON.stringify(data));

    const store = await open();
    assert.deepEqual(store.devices().map((item) => item.id), [device.id]);
    assert.ok(store.authenticate(token));
    assert.equal(store.port, 8788, '端口不合法用默认值');
  });

  it('文件不是合法 JSON：改名留着，按没有配置处理，不覆盖', async () => {
    await writeFile(path.join(dir, 'remote.json'), '{ not json');
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const store = await open();
      assert.equal(store.enabled, false);
      assert.deepEqual(store.devices(), []);
    } finally {
      console.warn = warn;
    }
    assert.ok((await readdir(dir)).includes('remote.bad.json'));
  });
});

describe('开关和端口', () => {
  it('默认关，改了之后重启还在', async () => {
    const store = await open();
    assert.equal(store.enabled, false);
    assert.equal(store.port, 8788);

    await store.setConfig({ enabled: true, port: 9001 });
    const again = await open();
    assert.equal(again.enabled, true);
    assert.equal(again.port, 9001);
  });
});

describe('确认码', () => {
  it('没设过：一律是 unset', async () => {
    const store = await open();
    assert.deepEqual(await store.checkConfirmCode('123456'), { result: 'unset' });
    assert.equal(store.confirmCodeSet, false);
  });

  it('只收 6 位数字', async () => {
    const store = await open();
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 456', '１２３４５６']) {
      await assert.rejects(store.setConfirmCode(bad), (error) => error instanceof RemoteStoreError && error.kind === 'bad-code', bad);
    }
    assert.equal(store.confirmCodeSet, false);
  });

  it('文件里没有确认码明文，只有加盐哈希', async () => {
    const store = await open();
    await store.setConfirmCode('246810');
    const raw = await readFile(path.join(dir, 'remote.json'), 'utf8');
    assert.ok(!raw.includes('246810'));
    assert.match(raw, /"salt": "[0-9a-f]{32}"/);
  });

  it('对了放行；错了报还剩几次；对一次清零重新数', async () => {
    const store = await open();
    await store.setConfirmCode('123456');

    assert.deepEqual(await store.checkConfirmCode('123456'), { result: 'ok' });
    assert.deepEqual(await store.checkConfirmCode('000000'), { result: 'wrong', remaining: 4 });
    assert.deepEqual(await store.checkConfirmCode('111111'), { result: 'wrong', remaining: 3 });
    assert.deepEqual(await store.checkConfirmCode('123456'), { result: 'ok' });
    assert.deepEqual(await store.checkConfirmCode('000000'), { result: 'wrong', remaining: 4 });
  });

  it('格式不对的输入（空、字母、长度不对）按输错算', async () => {
    const store = await open();
    await store.setConfirmCode('123456');
    assert.deepEqual(await store.checkConfirmCode(''), { result: 'wrong', remaining: 4 });
    assert.deepEqual(await store.checkConfirmCode('abcdef'), { result: 'wrong', remaining: 3 });
    // 恰好等于「用来凑耗时的占位值」的输入也不能蒙混过关。
    await store.setConfirmCode('000000');
    assert.deepEqual(await store.checkConfirmCode('00000'), { result: 'wrong', remaining: 4 });
  });

  it('连续输错到上限就锁定，锁定后输对了也不行', async () => {
    const store = await open();
    await store.setConfirmCode('123456');
    for (let index = 1; index < MAX_CONFIRM_FAILURES; index++) {
      assert.deepEqual(await store.checkConfirmCode('000000'), { result: 'wrong', remaining: MAX_CONFIRM_FAILURES - index });
    }
    assert.deepEqual(await store.checkConfirmCode('000000'), { result: 'locked' });
    assert.equal(store.locked, true);
    assert.deepEqual(await store.checkConfirmCode('123456'), { result: 'locked' });
  });

  it('锁定和错误次数落盘：重启 Host 不能当成解锁', async () => {
    const store = await open();
    await store.setConfirmCode('123456');
    for (let index = 0; index < MAX_CONFIRM_FAILURES; index++) await store.checkConfirmCode('000000');

    const again = await open();
    assert.equal(again.locked, true);
    assert.deepEqual(await again.checkConfirmCode('123456'), { result: 'locked' });
  });

  it('只有在电脑上解锁（unlock）或重设确认码才能解开', async () => {
    const store = await open();
    await store.setConfirmCode('123456');
    for (let index = 0; index < MAX_CONFIRM_FAILURES; index++) await store.checkConfirmCode('000000');

    await store.unlock();
    assert.deepEqual(await store.checkConfirmCode('123456'), { result: 'ok' });
    assert.deepEqual(await store.checkConfirmCode('000000'), { result: 'wrong', remaining: 4 }, '解锁后错误次数从头算');

    for (let index = 0; index < MAX_CONFIRM_FAILURES; index++) await store.checkConfirmCode('000000');
    assert.equal(store.locked, true);
    await store.setConfirmCode('654321');
    assert.equal(store.locked, false);
    assert.deepEqual(await store.checkConfirmCode('654321'), { result: 'ok' });
  });

  it('并发暴力试：同时发来一大批，也只会真正核对上限那么多次，之后全是 locked，对的也进不去', async () => {
    const store = await open();
    await store.setConfirmCode('123456');

    // 一批错的里夹着一个对的，全部同时发出（后面的请求发出时，前面的落盘还没完成）。
    const attempts = Array.from({ length: 40 }, (_, index) => store.checkConfirmCode(index === 20 ? '123456' : '000000'));
    const results = await Promise.all(attempts);

    const checked = results.filter((outcome) => outcome.result === 'wrong' || outcome.result === 'ok');
    assert.ok(checked.length <= MAX_CONFIRM_FAILURES, `真正核对了 ${checked.length} 次，超过上限`);
    assert.ok(results.some((outcome) => outcome.result === 'locked'));
    assert.equal(results[20]!.result, 'locked', '锁上之后，夹在里面的对的确认码也不能放行');
    assert.equal(store.locked, true);
  });
});
