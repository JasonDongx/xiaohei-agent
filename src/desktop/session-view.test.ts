import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COMMANDER_SESSION_ID, conversationViewFor, isCommanderSession } from '../../desktop/renderer/src/session-view.ts';

describe('指挥官会话的视图判断', () => {
  it('带 commander 标记或固定 id 的会话走指挥官页', () => {
    assert.equal(isCommanderSession({ id: COMMANDER_SESSION_ID, commander: true }), true);
    assert.equal(isCommanderSession({ id: COMMANDER_SESSION_ID }), true);
    assert.equal(isCommanderSession({ id: 'session-commander', commander: true }), true);
    assert.equal(conversationViewFor({ id: COMMANDER_SESSION_ID, commander: true }), 'commander');
    assert.equal(conversationViewFor({ id: COMMANDER_SESSION_ID }), 'commander');
    assert.equal(conversationViewFor({ id: 'session-commander', commander: true }), 'commander');
  });

  it('普通会话和空值走普通对话页', () => {
    assert.equal(isCommanderSession({ id: 'session-1' }), false);
    assert.equal(isCommanderSession(null), false);
    assert.equal(isCommanderSession(undefined), false);
    assert.equal(conversationViewFor({ id: 'session-1' }), 'chat');
    assert.equal(conversationViewFor(null), 'chat');
  });
});
