import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APP_PERMISSIONS, pagePermissionAllowed } from './permissions.ts';

const host = 'http://127.0.0.1:41234';

describe('pagePermissionAllowed', () => {
  it('应用自己的页面放行白名单里的三个权限', () => {
    for (const permission of APP_PERMISSIONS) {
      assert.equal(pagePermissionAllowed(permission, `${host}/`, host, false), true);
      assert.equal(pagePermissionAllowed(permission, `${host}/selection.html`, host, false), true);
    }
  });

  it('摄像头、定位、读剪贴板、全屏这些都不在白名单里', () => {
    for (const permission of ['media', 'geolocation', 'clipboard-read', 'fullscreen', 'openExternal', 'pointerLock']) {
      assert.equal(pagePermissionAllowed(permission, `${host}/`, host, false), false);
    }
  });

  it('外部网页和 webview 里的页面都不放行', () => {
    assert.equal(pagePermissionAllowed('notifications', 'https://example.com/', host, false), false);
    assert.equal(pagePermissionAllowed('notifications', `${host}/`, host, true), false);
    // 端口、协议不同都不算同源
    assert.equal(pagePermissionAllowed('notifications', 'http://127.0.0.1:41235/', host, false), false);
    assert.equal(pagePermissionAllowed('notifications', 'https://127.0.0.1:41234/', host, false), false);
  });

  it('解析不出 origin 或 hostOrigin 还没定下来时拒绝', () => {
    assert.equal(pagePermissionAllowed('notifications', undefined, host, false), false);
    assert.equal(pagePermissionAllowed('notifications', 'about:blank', host, false), false);
    assert.equal(pagePermissionAllowed('notifications', 'data:text/html,x', host, false), false);
    assert.equal(pagePermissionAllowed('notifications', 'file:///tmp/a.html', host, false), false);
    assert.equal(pagePermissionAllowed('notifications', '不是地址', host, false), false);
    assert.equal(pagePermissionAllowed('notifications', `${host}/`, '', false), false);
  });
});
