// 界面上要跨启动记住的小状态：侧栏展开还是收起、侧栏哪些分组折起来了、侧栏按什么分组、确认模式是手动、自动还是全自动、输入框上一次选的模型，
// 外观（外观模式、暗色风格、三种字体、代码配色、预览页的对比方式和变更列表的展示方式）、开机启动，以及 cmd +/− 手动调过的页面缩放。
// 不放 localStorage：桌面端 Host 每次启动换一个随机端口，localStorage 按 origin（含端口）存，重启就丢。
// Host 只在启动时读一次确认模式，之后只认 PUT /api/prefs；桌面端的数据目录又在权限门的敏感路径里，小黑改这个文件每次都要用户点头。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ApprovalMode } from '../agent-guard.ts';
import { normalizeModelRef } from '../model-config.ts';
import { cleanBrowserNav } from './browser-nav.ts';
import { DEFAULT_BROWSER_PAGE_ZOOM, cleanBrowserZoom } from './browser-zoom.ts';
import { cleanCodeTheme } from './code-themes.ts';
import type { AppearancePrefs, BrowserNav, ChangesView, DarkStyle, DiffLayout, SidebarGroupBy, ThemeMode } from './protocol.ts';
import { cleanPageZoom, cleanTypography } from './typography.ts';

export type UiPrefs = AppearancePrefs & {
  /** 侧边栏展开着没有：用户点顶栏按钮或快捷键切换后记住，默认展开。 */
  sidebarOpen: boolean;
  /** 折起来的侧栏分组：仓库 id，自由对话是 'general'；按时间 / 状态分组时带 date: / status: 前缀。 */
  collapsedGroups: string[];
  approvalMode: ApprovalMode;
  sidebarGroupBy: SidebarGroupBy;
  /** 输入框里上一次选的模型（来源/模型 id），新对话从它开始。空字符串表示还没选过，用设置里的默认模型。 */
  lastModel: string;
  /** 手动页面缩放（cmd +/−）调到过的倍数；null 表示没手动调过，跟应用字号走。 */
  zoom: number | null;
  /** 开机启动。默认打开；关掉后才不给系统写启动项。 */
  launchAtLogin: boolean;
  /** 「浏览器」页新标签页的快捷入口和最近打开的网站。 */
  browserNav: BrowserNav;
};

export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'auto';
/** 默认按仓库分组，和加这个选项之前一样。 */
export const DEFAULT_SIDEBAR_GROUP_BY: SidebarGroupBy = 'workspace';
const SIDEBAR_GROUP_BY: readonly SidebarGroupBy[] = ['workspace', 'date', 'status'];
const DIFF_LAYOUTS: readonly DiffLayout[] = ['split', 'unified'];
const CHANGES_VIEWS: readonly ChangesView[] = ['tree', 'list'];
/** 外观模式：认得的三种，不认识的按跟随系统。 */
const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];
/** 暗色风格：认得的两种，不认识的按中性灰。 */
const DARK_STYLES: readonly DarkStyle[] = ['gray', 'mint'];

const MAX_GROUPS = 200;
const MAX_KEY_LENGTH = 100;
/** 认得的确认模式，不认识的当默认值。 */
const APPROVAL_MODES: readonly ApprovalMode[] = ['manual', 'auto', 'full'];

/** 只留合法的值：分组键去重、限量，格式不对的当作空；模式和分组方式不认识就用默认的。 */
export function cleanUiPrefs(value: unknown): UiPrefs {
  const record =
    value && typeof value === 'object'
      ? (value as {
          collapsedGroups?: unknown;
          approvalMode?: unknown;
          sidebarGroupBy?: unknown;
          lastModel?: unknown;
          zoom?: unknown;
          sidebarOpen?: unknown;
          launchAtLogin?: unknown;
          /** 旧版本只存了问答字体的预设，没有 typography 时拿它补上。 */
          readingFont?: unknown;
          typography?: unknown;
          theme?: unknown;
          darkStyle?: unknown;
          codeTheme?: unknown;
          diffLayout?: unknown;
          changesView?: unknown;
          browserZoom?: unknown;
          browserPageZoom?: unknown;
          browserNav?: unknown;
        })
      : {};
  const groups = Array.isArray(record.collapsedGroups) ? record.collapsedGroups : [];
  const keys = groups.filter((key): key is string => typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH);
  const approvalMode = APPROVAL_MODES.find((option) => option === record.approvalMode) ?? DEFAULT_APPROVAL_MODE;
  const sidebarGroupBy = SIDEBAR_GROUP_BY.find((option) => option === record.sidebarGroupBy) ?? DEFAULT_SIDEBAR_GROUP_BY;
  // 格式不对的模型引用当作没选过；不带来源的旧写法补成默认来源 magpie/。
  const lastModel = typeof record.lastModel === 'string' ? normalizeModelRef(record.lastModel) : '';
  return {
    sidebarOpen: typeof record.sidebarOpen === 'boolean' ? record.sidebarOpen : true,
    collapsedGroups: [...new Set(keys)].slice(0, MAX_GROUPS),
    approvalMode,
    sidebarGroupBy,
    lastModel,
    zoom: cleanPageZoom(record.zoom),
    // 默认开机启动：没存过或者存的不是布尔值都按打开算。
    launchAtLogin: typeof record.launchAtLogin === 'boolean' ? record.launchAtLogin : true,
    theme: THEME_MODES.find((option) => option === record.theme) ?? 'system',
    darkStyle: DARK_STYLES.find((option) => option === record.darkStyle) ?? 'gray',
    typography: cleanTypography(record.typography, record.readingFont),
    codeTheme: cleanCodeTheme(record.codeTheme),
    // 对比默认并排，变更默认按目录树；对话里的浏览器卡片默认缩到 80%，「浏览器」页默认 100%。
    diffLayout: DIFF_LAYOUTS.find((option) => option === record.diffLayout) ?? 'split',
    changesView: CHANGES_VIEWS.find((option) => option === record.changesView) ?? 'tree',
    browserZoom: cleanBrowserZoom(record.browserZoom),
    browserPageZoom: cleanBrowserZoom(record.browserPageZoom, DEFAULT_BROWSER_PAGE_ZOOM),
    browserNav: cleanBrowserNav(record.browserNav),
  };
}

export class UiPrefsStore {
  readonly #file: string;
  #chain: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {
    this.#file = path.join(dataDir, 'ui-prefs.json');
  }

  async read(): Promise<UiPrefs> {
    await this.#chain;
    return this.#load();
  }

  /**
   * 只改 patch 里给出的字段，其余沿用文件里的：侧栏和输入框各写各的，不会互相盖掉。
   * 串行写：连续点折叠时，后一次一定覆盖前一次。
   */
  write(patch: unknown): Promise<UiPrefs> {
    const fields = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const run = this.#chain.then(async () => {
      const prefs = cleanUiPrefs({ ...(await this.#load()), ...fields });
      await mkdir(this.dataDir, { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(prefs, null, 2)}\n`, 'utf8');
      await rename(temporary, this.#file);
      return prefs;
    });
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #load(): Promise<UiPrefs> {
    try {
      return cleanUiPrefs(JSON.parse(await readFile(this.#file, 'utf8')));
    } catch {
      // 没有文件或者文件坏了：用默认值，不影响打开界面。
      return cleanUiPrefs(undefined);
    }
  }
}
