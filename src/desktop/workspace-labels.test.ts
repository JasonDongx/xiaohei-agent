import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { workspaceLabels } from '../../desktop/renderer/src/workspace-labels.ts';
import type { WorkspaceView } from './protocol.ts';

function workspace(id: string, dir: string, createdAt: string): WorkspaceView {
  return { id, name: dir.split('/').pop() ?? dir, path: dir, createdAt, lastOpenedAt: createdAt };
}

const labelsOf = (list: WorkspaceView[]) => Object.fromEntries(workspaceLabels(list));

describe('workspaceLabels', () => {
  it('不重名的仓库就是目录名', () => {
    const labels = labelsOf([
      workspace('a', '/Users/me/Code/learn', '2026-01-01T00:00:00Z'),
      workspace('b', '/Users/me/Code/my-agent', '2026-01-02T00:00:00Z'),
    ]);
    assert.deepEqual(labels, { a: 'learn', b: 'my-agent' });
  });

  it('重名时先加的保持原名，后加的补上父目录', () => {
    const labels = labelsOf([
      workspace('late', '/Users/me/Dingzhi/ttl_vbk', '2026-03-01T00:00:00Z'),
      workspace('early', '/Users/me/Code/ttl_vbk', '2026-01-01T00:00:00Z'),
    ]);
    assert.deepEqual(labels, { early: 'ttl_vbk', late: 'Dingzhi/ttl_vbk' });
  });

  it('列表顺序不影响谁先谁后，只看加入时间', () => {
    const early = workspace('early', '/a/Code/x', '2026-01-01T00:00:00Z');
    const late = workspace('late', '/a/Work/x', '2026-02-01T00:00:00Z');
    assert.deepEqual(labelsOf([early, late]), labelsOf([late, early]));
  });

  it('三个同名：后加的两个父目录名也一样时，多补几层直到分开', () => {
    const labels = labelsOf([
      workspace('one', '/Users/me/Code/x', '2026-01-01T00:00:00Z'),
      workspace('two', '/Users/me/a/src/x', '2026-02-01T00:00:00Z'),
      workspace('three', '/Users/me/b/src/x', '2026-03-01T00:00:00Z'),
    ]);
    assert.deepEqual(labels, { one: 'x', two: 'a/src/x', three: 'b/src/x' });
  });

  it('后加的父目录名互不相同时只补一层', () => {
    const labels = labelsOf([
      workspace('one', '/Users/me/Code/x', '2026-01-01T00:00:00Z'),
      workspace('two', '/Users/me/a/x', '2026-02-01T00:00:00Z'),
      workspace('three', '/Users/me/b/x', '2026-03-01T00:00:00Z'),
    ]);
    assert.deepEqual(labels, { one: 'x', two: 'a/x', three: 'b/x' });
  });

  it('后加的直接在根目录下时写 /', () => {
    const labels = labelsOf([
      workspace('one', '/Users/me/x', '2026-01-01T00:00:00Z'),
      workspace('two', '/x', '2026-02-01T00:00:00Z'),
    ]);
    assert.deepEqual(labels, { one: 'x', two: '/x' });
  });

  it('先加的被移除后，后加的回到原名', () => {
    const late = workspace('late', '/Users/me/Dingzhi/ttl_vbk', '2026-03-01T00:00:00Z');
    assert.deepEqual(labelsOf([late]), { late: 'ttl_vbk' });
  });

  it('加入时间一样时按 id 定先后，结果稳定', () => {
    const labels = labelsOf([
      workspace('b', '/p/Q/x', '2026-01-01T00:00:00Z'),
      workspace('a', '/p/R/x', '2026-01-01T00:00:00Z'),
    ]);
    assert.deepEqual(labels, { a: 'x', b: 'Q/x' });
  });
});
