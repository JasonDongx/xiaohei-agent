import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appUpdateSignature, hasAppUpdate } from './app-update-state.ts';

describe('hasAppUpdate', () => {
  it('工作区改动已经打进当前构建时不算更新', () => {
    assert.equal(
      hasAppUpdate({ appBehindLocal: 0, appDiverged: false, dirty: true, worktreeSameAsBuild: true }),
      false,
    );
  });

  it('工作区有新改动、落后远端或本地提交、分叉都算更新', () => {
    assert.equal(hasAppUpdate({ appBehindLocal: 0, appDiverged: false, dirty: true }), true);
    assert.equal(
      hasAppUpdate({ appBehindLocal: 0, appDiverged: false, dirty: true, worktreeSameAsBuild: false }),
      true,
    );
    assert.equal(
      hasAppUpdate({ behind: 2, appBehindLocal: 0, appDiverged: false, dirty: true, worktreeSameAsBuild: true }),
      true,
    );
    assert.equal(hasAppUpdate({ appBehindLocal: 1, appDiverged: false, dirty: false }), true);
    assert.equal(
      hasAppUpdate({ appBehindUpstream: 1, appBehindLocal: 0, appDiverged: false, dirty: false }),
      true,
    );
    assert.equal(hasAppUpdate({ appBehindLocal: 0, appDiverged: true, dirty: false }), true);
    assert.equal(hasAppUpdate({ appBehindLocal: 0, appDiverged: false, dirty: false }), false);
  });
});

describe('appUpdateSignature', () => {
  const base = {
    head: 'abc1234',
    upstream: 'origin/main',
    behind: 0,
    ahead: 0,
    commits: [],
    dirty: true,
    dirtyFiles: 2,
    worktreeHash: 'hash1',
    appBehindLocal: 0,
    appDiverged: false,
  };

  it('同一份状态签名相同，改动内容、提交或运行版本变化后签名不同', () => {
    assert.equal(appUpdateSignature(base), appUpdateSignature({ ...base }));
    assert.notEqual(appUpdateSignature(base), appUpdateSignature({ ...base, worktreeHash: 'hash2' }));
    assert.notEqual(appUpdateSignature(base), appUpdateSignature({ ...base, dirtyFiles: 3 }));
    assert.notEqual(appUpdateSignature(base), appUpdateSignature({ ...base, behind: 1 }));
    assert.notEqual(appUpdateSignature(base), appUpdateSignature({ ...base, appCommit: 'def5678' }));
    assert.notEqual(
      appUpdateSignature(base),
      appUpdateSignature({ ...base, commits: [{ sha: 'abc1234', subject: '新提交' }] }),
    );
  });
});
