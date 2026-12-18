import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { outputFileStamp, REPEAT_LIMIT, REPEAT_WINDOW, RepeatDetector } from './loop-guard.ts';

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: undefined });

describe('RepeatDetector', () => {
  it('同样的参数拿回同样的结果，第 REPEAT_LIMIT 次才算打转', () => {
    const detector = new RepeatDetector();
    for (let index = 1; index < REPEAT_LIMIT; index++) {
      assert.equal(detector.record('bash', { command: 'npm test' }, text('boom'), true), false);
    }
    assert.equal(detector.record('bash', { command: 'npm test' }, text('boom'), true), true);
  });

  it('参数一样但结果变了不算，比如每次点击后的 browser_snapshot', () => {
    const detector = new RepeatDetector();
    for (let index = 0; index < REPEAT_LIMIT * 2; index++) {
      assert.equal(detector.record('browser_snapshot', {}, text(`page ${index}`), false), false);
    }
  });

  it('只比 content，details 里每次不同的东西不影响判断', () => {
    const detector = new RepeatDetector();
    const result = (path: string) => ({ content: [{ type: 'text', text: 'same' }], details: { fullOutputPath: path } });
    for (let index = 1; index < REPEAT_LIMIT; index++) detector.record('bash', { command: 'ls' }, result(`/tmp/${index}`), false);
    assert.equal(detector.record('bash', { command: 'ls' }, result('/tmp/last'), false), true);
  });

  it('滑出窗口的旧调用不计数', () => {
    const detector = new RepeatDetector();
    for (let index = 1; index < REPEAT_LIMIT; index++) detector.record('read', { path: 'a.ts' }, text('a'), false);
    for (let index = 0; index < REPEAT_WINDOW; index++) detector.record('read', { path: `other-${index}.ts` }, text(`${index}`), false);
    assert.equal(detector.record('read', { path: 'a.ts' }, text('a'), false), false);
  });

  it('序列化不了的结果不计数，也不抛错', () => {
    const detector = new RepeatDetector();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (let index = 0; index < REPEAT_LIMIT * 2; index++) {
      assert.equal(detector.record('weird', {}, { content: circular }, false), false);
    }
  });
});

describe('写进文件的工具', () => {
  const saved = text('Saved snapshot to /repo/page.txt.');
  const args = { filePath: 'page.txt', pageId: 1 };

  it('返回值一样但落盘的文件变了，不算打转', () => {
    const detector = new RepeatDetector();
    for (let index = 0; index < REPEAT_LIMIT * 2; index++) {
      assert.equal(detector.record('take_snapshot', args, saved, false, `file-${index}`), false);
    }
  });

  it('文件也没变才算打转', () => {
    const detector = new RepeatDetector();
    for (let index = 1; index < REPEAT_LIMIT; index++) detector.record('take_snapshot', args, saved, false, 'same');
    assert.equal(detector.record('take_snapshot', args, saved, false, 'same'), true);
  });

  it('outputFileStamp：内容变了指纹就变，相对路径按 cwd 找', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xiaohei-stamp-'));
    try {
      await writeFile(path.join(dir, 'page.txt'), 'dialog open');
      const first = outputFileStamp({ filePath: 'page.txt' }, dir);
      assert.ok(first);
      assert.equal(outputFileStamp({ filePath: path.join(dir, 'page.txt') }, '/'), first);
      await writeFile(path.join(dir, 'page.txt'), 'dropdown open');
      assert.notEqual(outputFileStamp({ filePath: 'page.txt' }, dir), first);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('outputFileStamp：没有 filePath、文件不存在、是目录都返回 undefined，不抛错', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xiaohei-stamp-'));
    try {
      assert.equal(outputFileStamp({ command: 'ls' }, dir), undefined);
      assert.equal(outputFileStamp(undefined, dir), undefined);
      assert.equal(outputFileStamp({ filePath: 42 }, dir), undefined);
      assert.equal(outputFileStamp({ filePath: '' }, dir), undefined);
      assert.equal(outputFileStamp({ filePath: 'missing.txt' }, dir), undefined);
      assert.equal(outputFileStamp({ filePath: '.' }, dir), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
