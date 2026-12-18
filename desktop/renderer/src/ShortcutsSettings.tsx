import { ALT_KEY, MOD_KEY } from './platform-keys.ts';
import { SettingsBlock } from './SettingsBlock.tsx';

/** 组合键里的每一颗键帽。 */
function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="shortcut-keys">
      {keys.map((key) => (
        <kbd key={key}>{key}</kbd>
      ))}
    </span>
  );
}

/**
 * 设置页「快捷键」分组：把应用里的键盘快捷键列成一张可查的表。
 * 改快捷键时记得回来同步这里（App.tsx 的 ⌘B / ⌘⌥B、SessionSidebar 的 ⌘K、main.ts 的缩放）。
 */
export function ShortcutsSettings() {
  return (
    <>
      <SettingsBlock title="全局" hint="在应用里随时能按。">
        <div className="settings-card" id="shortcuts-global">
          <div className="settings-row">
            <span>收起 / 展开左侧边栏</span>
            <Keys keys={[MOD_KEY, 'B']} />
          </div>
          <div className="settings-row">
            <span>收起 / 打开右侧栏</span>
            <Keys keys={[MOD_KEY, ALT_KEY, 'B']} />
          </div>
          <div className="settings-row">
            <span>搜索会话和提问</span>
            <Keys keys={[MOD_KEY, 'K']} />
          </div>
          <div className="settings-row">
            <span>放大页面（= 或 + 都行）</span>
            <Keys keys={[MOD_KEY, '=']} />
          </div>
          <div className="settings-row">
            <span>缩小页面</span>
            <Keys keys={[MOD_KEY, '−']} />
          </div>
          <div className="settings-row">
            <span>页面缩放复位</span>
            <Keys keys={[MOD_KEY, '0']} />
          </div>
        </div>
      </SettingsBlock>

      <SettingsBlock title="截图" hint="在截图的冻结画面里。">
        <div className="settings-card" id="shortcuts-capture">
          <div className="settings-row">
            <span>开始截图（可在设置里改）</span>
            <Keys keys={[ALT_KEY, 'A']} />
          </div>
          <div className="settings-row">
            <span>取消截图</span>
            <Keys keys={['Esc']} />
          </div>
          <div className="settings-row">
            <span>复制选区</span>
            <Keys keys={['Enter']} />
          </div>
          <div className="settings-row">
            <span>保存选区</span>
            <Keys keys={[MOD_KEY, 'S']} />
          </div>
          <div className="settings-row">
            <span>微调选区；按住 Shift 一次 10 像素</span>
            <Keys keys={['↑', '↓', '←', '→']} />
          </div>
          <div className="settings-row">
            <span>换一个层级的识别区域</span>
            <span className="shortcut-keys">
              <kbd>滚轮</kbd>
              <span className="shortcut-note">或</span>
              <kbd>Tab</kbd>
            </span>
          </div>
        </div>
      </SettingsBlock>

      <SettingsBlock title="输入框" hint="焦点在输入框里时。">
        <div className="settings-card" id="shortcuts-composer">
          <div className="settings-row">
            <span>发送；小黑跑着时是插话</span>
            <Keys keys={['Enter']} />
          </div>
          <div className="settings-row">
            <span>换行</span>
            <Keys keys={['Shift', 'Enter']} />
          </div>
          <div className="settings-row">
            <span>小黑跑着时「做完再发」</span>
            <Keys keys={[ALT_KEY, 'Enter']} />
          </div>
          <div className="settings-row">
            <span>弹出 skill 菜单</span>
            <Keys keys={['/']} />
          </div>
          <div className="settings-row">
            <span>在 skill 菜单里选</span>
            <span className="shortcut-keys">
              <kbd>↑</kbd>
              <kbd>↓</kbd>
              <span className="shortcut-note">选 ·</span>
              <kbd>Tab</kbd> / <kbd>Enter</kbd>
              <span className="shortcut-note">补全</span>
            </span>
          </div>
        </div>
      </SettingsBlock>

      <SettingsBlock title="菜单与弹层" hint="列表、下拉和浮层里的键盘操作。">
        <div className="settings-card" id="shortcuts-menus">
          <div className="settings-row">
            <span>关闭浮层、退出搜索</span>
            <Keys keys={['Esc']} />
          </div>
          <div className="settings-row">
            <span>会话改名：保存 / 放弃</span>
            <span className="shortcut-keys">
              <kbd>Enter</kbd> / <kbd>Esc</kbd>
            </span>
          </div>
          <div className="settings-row">
            <span>在菜单、下拉里移动</span>
            <Keys keys={['↑', '↓', 'Home', 'End']} />
          </div>
          <div className="settings-row">
            <span>切换设置分组</span>
            <Keys keys={['←', '→', '↑', '↓']} />
          </div>
          <div className="settings-row">
            <span>预览页文件树：移动 / 展开 / 打开</span>
            <span className="shortcut-keys">
              <kbd>↑</kbd>
              <kbd>↓</kbd>
              <kbd>←</kbd>
              <kbd>→</kbd>
              <kbd>Enter</kbd>
            </span>
          </div>
        </div>
      </SettingsBlock>
    </>
  );
}
