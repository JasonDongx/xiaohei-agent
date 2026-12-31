import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_BROWSER_PAGE_ZOOM, DEFAULT_BROWSER_ZOOM } from './browser-zoom.ts';
import { DEFAULT_CODE_THEME } from './code-themes.ts';
import { DEFAULT_TYPOGRAPHY } from './typography.ts';
import { cleanUiPrefs, UiPrefsStore } from './ui-prefs.ts';

/** 外观相关字段、手动缩放和开机启动的默认值，下面比较整份偏好时拼在后面。 */
const LOOKS = { sidebarOpen: true, theme: 'system', darkStyle: 'gray', typography: DEFAULT_TYPOGRAPHY, codeTheme: DEFAULT_CODE_THEME, diffLayout: 'split', changesView: 'tree', browserZoom: DEFAULT_BROWSER_ZOOM, browserPageZoom: DEFAULT_BROWSER_PAGE_ZOOM, browserNav: { shortcuts: [], recent: [] }, zoom: null, launchAtLogin: true } as const;

async function withDir(check: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'xiaohei-prefs-'));
  try {
    await check(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('cleanUiPrefs', () => {
  it('格式不对时当作空，模式用默认的自动', () => {
    for (const value of [undefined, null, 1, 'general', [], {}, { collapsedGroups: 'general' }, { collapsedGroups: null }]) {
      assert.deepEqual(cleanUiPrefs(value), { collapsedGroups: [], approvalMode: 'auto', sidebarGroupBy: 'workspace', lastModel: '', ...LOOKS });
    }
  });

  it('只留非空字符串，去重', () => {
    const value = { collapsedGroups: ['general', 'general', '', 3, null, 'ws-1', 'x'.repeat(101)] };
    assert.deepEqual(cleanUiPrefs(value).collapsedGroups, ['general', 'ws-1']);
  });

  it('分组方式只认 workspace、date、status，其余按仓库', () => {
    assert.equal(cleanUiPrefs({ sidebarGroupBy: 'date' }).sidebarGroupBy, 'date');
    assert.equal(cleanUiPrefs({ sidebarGroupBy: 'status' }).sidebarGroupBy, 'status');
    for (const sidebarGroupBy of ['folder', '', 1, null, undefined]) {
      assert.equal(cleanUiPrefs({ sidebarGroupBy }).sidebarGroupBy, 'workspace');
    }
  });

  it('只认 manual、auto 和 full', () => {
    assert.equal(cleanUiPrefs({ approvalMode: 'manual' }).approvalMode, 'manual');
    assert.equal(cleanUiPrefs({ approvalMode: 'full' }).approvalMode, 'full');
    for (const approvalMode of ['yolo', '', 1, null]) {
      assert.equal(cleanUiPrefs({ approvalMode }).approvalMode, 'auto');
    }
  });

  it('上一次选的模型：合法引用留下，不带来源的补 magpie/，其余当作没选过', () => {
    assert.equal(cleanUiPrefs({ lastModel: 'magpie/claude-haiku-5-5' }).lastModel, 'magpie/claude-haiku-5-5');
    assert.equal(cleanUiPrefs({ lastModel: 'claude-deepseek-v4.1-flash' }).lastModel, 'magpie/claude-deepseek-v4.1-flash');
    for (const lastModel of ['', '   ', 'nope/some-model', 'other/model-x', 'magpie/带空格 的', 1, null, {}]) {
      assert.equal(cleanUiPrefs({ lastModel }).lastModel, '');
    }
  });

  it('手动缩放：合法的留下，越界收到边界，不像数字的当作没调过', () => {
    assert.equal(cleanUiPrefs({ zoom: 1.2 }).zoom, 1.2);
    assert.equal(cleanUiPrefs({ zoom: 0.8 }).zoom, 0.8);
    assert.equal(cleanUiPrefs({ zoom: 0.1 }).zoom, 0.5);
    assert.equal(cleanUiPrefs({ zoom: 9 }).zoom, 3);
    for (const zoom of ['1.2', NaN, Infinity, null, {}, []]) {
      assert.equal(cleanUiPrefs({ zoom }).zoom, null);
    }
  });

  it('侧栏开合：默认展开，用户收起后记住，不像布尔值的当默认', () => {
    assert.equal(cleanUiPrefs(undefined).sidebarOpen, true);
    assert.equal(cleanUiPrefs({ sidebarOpen: false }).sidebarOpen, false);
    assert.equal(cleanUiPrefs({ sidebarOpen: true }).sidebarOpen, true);
    for (const sidebarOpen of ['false', 0, 1, null, {}, []]) {
      assert.equal(cleanUiPrefs({ sidebarOpen }).sidebarOpen, true);
    }
  });

  it('开机启动：默认打开，只认布尔值', () => {
    assert.equal(cleanUiPrefs(undefined).launchAtLogin, true);
    assert.equal(cleanUiPrefs({ launchAtLogin: true }).launchAtLogin, true);
    assert.equal(cleanUiPrefs({ launchAtLogin: false }).launchAtLogin, false);
    for (const launchAtLogin of ['false', 'true', 0, 1, null, {}, []]) {
      assert.equal(cleanUiPrefs({ launchAtLogin }).launchAtLogin, true);
    }
  });
});

describe('cleanUiPrefs 的字体', () => {
  it('旧版的 readingFont 迁移成问答字体，不认识的用默认', () => {
    assert.equal(cleanUiPrefs({ readingFont: 'noto-serif' }).typography.prose.family, 'noto-serif');
    assert.equal(cleanUiPrefs({ readingFont: 'new-york' }).typography.prose.family, 'default');
    assert.equal('readingFont' in cleanUiPrefs({ readingFont: 'songti' }), false);
  });

  it('代码配色、对比方式、变更展示方式只认列表里的', () => {
    assert.equal(cleanUiPrefs({ codeTheme: 'dracula' }).codeTheme, 'dracula');
    assert.equal(cleanUiPrefs({ codeTheme: 'monokai-pro' }).codeTheme, DEFAULT_CODE_THEME);
    assert.equal(cleanUiPrefs({ diffLayout: 'unified' }).diffLayout, 'unified');
    assert.equal(cleanUiPrefs({ diffLayout: 'side' }).diffLayout, 'split');
    assert.equal(cleanUiPrefs({ changesView: 'list' }).changesView, 'list');
    assert.equal(cleanUiPrefs({ changesView: 1 }).changesView, 'tree');
  });
  it('对话里浏览器卡片的显示比例：合法的档位留下，别的吸到最近一档，不像数字的用默认 80%', () => {
    assert.equal(cleanUiPrefs({ browserZoom: 0.8 }).browserZoom, 0.8);
    assert.equal(cleanUiPrefs({ browserZoom: 1.25 }).browserZoom, 1.25);
    assert.equal(cleanUiPrefs({ browserZoom: 0.79 }).browserZoom, 0.8);
    assert.equal(cleanUiPrefs({ browserZoom: 9 }).browserZoom, 1.5);
    for (const browserZoom of ['0.8', NaN, null, {}, undefined]) {
      assert.equal(cleanUiPrefs({ browserZoom }).browserZoom, DEFAULT_BROWSER_ZOOM);
    }
  });

  it('「浏览器」页的显示比例单独记：默认 100%，调过的档位留下，不影响对话卡片', () => {
    assert.equal(cleanUiPrefs({ browserZoom: 0.8 }).browserPageZoom, 1);
    assert.equal(cleanUiPrefs({ browserPageZoom: 1.25, browserZoom: 0.8 }).browserZoom, 0.8);
    assert.equal(cleanUiPrefs({ browserPageZoom: 1.25 }).browserPageZoom, 1.25);
    assert.equal(cleanUiPrefs({ browserPageZoom: 0.79 }).browserPageZoom, 0.8);
    assert.equal(cleanUiPrefs({ browserPageZoom: 9 }).browserPageZoom, 1.5);
    for (const browserPageZoom of ['1', NaN, null, {}, undefined]) {
      assert.equal(cleanUiPrefs({ browserPageZoom }).browserPageZoom, DEFAULT_BROWSER_PAGE_ZOOM);
    }
  });

  it('外观模式只认跟随系统、亮色、暗色', () => {
    assert.equal(cleanUiPrefs({ theme: 'light' }).theme, 'light');
    assert.equal(cleanUiPrefs({ theme: 'dark' }).theme, 'dark');
    for (const theme of ['system', 'auto', '', 1, null, undefined]) {
      assert.equal(cleanUiPrefs({ theme }).theme, 'system');
    }
  });

  it('暗色风格只认中性灰和薄荷绿', () => {
    assert.equal(cleanUiPrefs({ darkStyle: 'mint' }).darkStyle, 'mint');
    assert.equal(cleanUiPrefs({ darkStyle: 'gray' }).darkStyle, 'gray');
    for (const darkStyle of ['green', '', 1, null, undefined]) {
      assert.equal(cleanUiPrefs({ darkStyle }).darkStyle, 'gray');
    }
  });

  it('新标签页导航：快捷入口和最近打开原样留下，非 http 的地址丢掉', () => {
    const nav = cleanUiPrefs({
      browserNav: {
        shortcuts: [{ url: 'https://github.com/', title: 'GitHub' }, { url: 'about:blank', title: '空白页' }],
        recent: [
          { url: 'https://example.com/a', title: 'A', visitedAt: 200 },
          { url: 'https://example.com/b', title: 'B', visitedAt: 100 },
          { url: 'chrome-error://chromewebdata/', title: '错误页', visitedAt: 300 },
        ],
      },
    }).browserNav;
    assert.deepEqual(nav.shortcuts, [{ url: 'https://github.com/', title: 'GitHub' }]);
    assert.deepEqual(nav.recent, [{ url: 'https://example.com/a', title: 'A', visitedAt: 200 }]);
    for (const browserNav of ['nav', 1, null, {}]) {
      assert.deepEqual(cleanUiPrefs({ browserNav }).browserNav, { shortcuts: [], recent: [] });
    }
  });
});

describe('UiPrefsStore', () => {
  it('没有文件时是默认值，写完能读回来', () =>
    withDir(async (dataDir) => {
      const store = new UiPrefsStore(dataDir);
      assert.deepEqual(await store.read(), { collapsedGroups: [], approvalMode: 'auto', sidebarGroupBy: 'workspace', lastModel: '', ...LOOKS });
      await store.write({ collapsedGroups: ['general'] });
      assert.deepEqual(await new UiPrefsStore(dataDir).read(), { collapsedGroups: ['general'], approvalMode: 'auto', sidebarGroupBy: 'workspace', lastModel: '', ...LOOKS });
    }));

  it('只改给出的字段', () =>
    withDir(async (dataDir) => {
      const store = new UiPrefsStore(dataDir);
      await store.write({ collapsedGroups: ['general'] });
      assert.deepEqual(await store.write({ approvalMode: 'manual' }), { collapsedGroups: ['general'], approvalMode: 'manual', sidebarGroupBy: 'workspace', lastModel: '', ...LOOKS });
      assert.deepEqual(await store.write({ collapsedGroups: [] }), { collapsedGroups: [], approvalMode: 'manual', sidebarGroupBy: 'workspace', lastModel: '', ...LOOKS });
      assert.deepEqual(await store.write({ sidebarGroupBy: 'date' }), { collapsedGroups: [], approvalMode: 'manual', sidebarGroupBy: 'date', lastModel: '', ...LOOKS });
      assert.deepEqual(await store.write({ lastModel: 'magpie/claude-haiku-5-5' }), { collapsedGroups: [], approvalMode: 'manual', sidebarGroupBy: 'date', lastModel: 'magpie/claude-haiku-5-5', ...LOOKS });
    }));

  it('字体能存能读，不动其他字段', () =>
    withDir(async (dataDir) => {
      const store = new UiPrefsStore(dataDir);
      await store.write({ approvalMode: 'manual' });
      const typography = { ...DEFAULT_TYPOGRAPHY, code: { family: 'local:JetBrains Mono', size: 14 } };
      assert.deepEqual(await store.write({ typography, codeTheme: 'one-dark' }), {
        collapsedGroups: [],
        approvalMode: 'manual',
        sidebarGroupBy: 'workspace',
        lastModel: '',
        ...LOOKS,
        typography,
        codeTheme: 'one-dark',
      });
      const again = await new UiPrefsStore(dataDir).read();
      assert.equal(again.typography.code.family, 'local:JetBrains Mono');
      assert.equal(again.codeTheme, 'one-dark');
    }));

  it('开机启动默认打开，关掉后写进文件，读回来还是关的', () =>
    withDir(async (dataDir) => {
      const store = new UiPrefsStore(dataDir);
      assert.equal((await store.read()).launchAtLogin, true);
      assert.equal((await store.write({ launchAtLogin: false })).launchAtLogin, false);
      const again = await new UiPrefsStore(dataDir).read();
      assert.equal(again.launchAtLogin, false);
      assert.equal(again.approvalMode, 'auto');
      assert.equal((await store.write({ approvalMode: 'manual' })).launchAtLogin, false);
    }));

  it('连续写，最后一次生效', () =>
    withDir(async (dataDir) => {
      const store = new UiPrefsStore(dataDir);
      await Promise.all([
        store.write({ collapsedGroups: ['a'] }),
        store.write({ collapsedGroups: ['a', 'b'] }),
        store.write({ collapsedGroups: ['b'] }),
      ]);
      assert.deepEqual((await store.read()).collapsedGroups, ['b']);
    }));

  it('旧文件里只有 readingFont：读出来迁移好，写一次以后不再带 readingFont', () =>
    withDir(async (dataDir) => {
      await writeFile(path.join(dataDir, 'ui-prefs.json'), JSON.stringify({ approvalMode: 'full', readingFont: 'songti' }), 'utf8');
      const store = new UiPrefsStore(dataDir);
      assert.equal((await store.read()).typography.prose.family, 'songti');
      const written = await store.write({ codeTheme: 'dracula' });
      assert.equal(written.typography.prose.family, 'songti');
      assert.equal('readingFont' in written, false);
    }));

  it('文件坏了也能读', () =>
    withDir(async (dataDir) => {
      await writeFile(path.join(dataDir, 'ui-prefs.json'), '{坏了', 'utf8');
      assert.deepEqual(await new UiPrefsStore(dataDir).read(), { collapsedGroups: [], approvalMode: 'auto', sidebarGroupBy: 'workspace', lastModel: '', ...LOOKS });
    }));
});
