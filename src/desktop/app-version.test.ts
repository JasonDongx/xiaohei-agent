import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appVersionLabel, automaticVersion } from './app-version.ts';

describe('应用自动版本号', () => {
  it('major.minor 来自 package.json，patch 使用提交数', () => {
    assert.equal(automaticVersion('0.1.0', 126), '0.1.126');
    assert.equal(automaticVersion('1.2.3', 42), '1.2.42');
    assert.equal(automaticVersion('0.1.0-beta.1', 7), '0.1.7');
  });

  it('没有有效提交数时保留基础版本，不把异常变成 NaN', () => {
    assert.equal(automaticVersion('0.1.0'), '0.1.0');
    assert.equal(automaticVersion('0.1.0', -1), '0.1.0');
    assert.equal(automaticVersion('0.1.0', 1.5), '0.1.0');
    assert.equal(automaticVersion('custom', 3), 'custom');
  });

  it('展示版本带提交短号和构建时的 dirty 标记', () => {
    assert.equal(appVersionLabel({ version: '0.1.126', commit: '3fed9c1' }), 'v0.1.126+3fed9c1');
    assert.equal(
      appVersionLabel({ version: '0.1.126', commit: '3fed9c1', dirty: true }),
      'v0.1.126+3fed9c1.dirty',
    );
    assert.equal(appVersionLabel({ version: '0.1.0', dirty: true }), 'v0.1.0+dirty');
    assert.equal(appVersionLabel({ commit: '3fed9c1' }), undefined);
  });
});
