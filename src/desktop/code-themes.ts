// 代码预览和对比视图的配色。颜色取自各主题的官方配色（VS Code / Atom 主题仓库、Dracula 和 Catppuccin 的规范），
// 映射到 CodeMirror 的语法标签上。只管代码区；预览页的侧栏、标签条还是应用自己的颜色。
// 纯数据，Host 用 id 校验存盘的值，界面用它生成 CSS 变量。

export type CodeTheme = {
  id: string;
  name: string;
  /** 出处，菜单里第二行显示。 */
  maker: string;
  dark: boolean;
  /** 官方配色本身对比度偏低的，在菜单里提醒一句。 */
  lowContrast?: boolean;
  editor: {
    bg: string;
    fg: string;
    gutter: string;
    gutterActive: string;
    /** 行号旁那条竖线。 */
    rail: string;
    /** 光标所在行在竖线上亮的那个点。 */
    railActive: string;
    selection: string;
    selectionBlur: string;
    /** 和选中文字相同的其它地方。 */
    match: string;
    find: string;
    findCurrent: string;
    /** 查找栏、折起来的未改动区的底色。 */
    panel: string;
    panelText: string;
    rule: string;
    bracket: string;
    thumb: string;
  };
  syntax: Record<SyntaxRole, string>;
  diff: { addLine: string; addText: string; addRail: string; delLine: string; delText: string; delRail: string };
};

export type SyntaxRole =
  | 'comment'
  | 'keyword'
  | 'operator'
  | 'punctuation'
  | 'string'
  | 'regexp'
  | 'number'
  | 'constant'
  | 'function'
  | 'type'
  | 'property'
  | 'variable'
  | 'definition'
  | 'tag'
  | 'attribute'
  | 'meta'
  | 'heading'
  | 'link'
  | 'inserted'
  | 'deleted'
  | 'invalid';

export const SYNTAX_ROLES: readonly SyntaxRole[] = [
  'comment', 'keyword', 'operator', 'punctuation', 'string', 'regexp', 'number', 'constant', 'function', 'type',
  'property', 'variable', 'definition', 'tag', 'attribute', 'meta', 'heading', 'link', 'inserted', 'deleted', 'invalid',
];

export const CODE_THEMES: readonly CodeTheme[] = [
  {
    id: 'github-light',
    name: 'GitHub Light',
    maker: 'GitHub',
    dark: false,
    editor: {
      bg: '#ffffff', fg: '#1f2328', gutter: '#8c959f', gutterActive: '#1f2328', rail: '#d8dee4', railActive: '#0969da',
      selection: 'rgba(84, 174, 255, 0.32)', selectionBlur: 'rgba(84, 174, 255, 0.16)', match: 'rgba(74, 194, 107, 0.22)',
      find: 'rgba(255, 223, 93, 0.55)', findCurrent: 'rgba(212, 167, 44, 0.6)',
      panel: '#f6f8fa', panelText: '#59636e', rule: '#d0d7de', bracket: 'rgba(9, 105, 218, 0.35)', thumb: 'rgba(31, 35, 40, 0.2)',
    },
    syntax: {
      comment: '#59636e', keyword: '#cf222e', operator: '#cf222e', punctuation: '#1f2328', string: '#0a3069', regexp: '#116329',
      number: '#0550ae', constant: '#0550ae', function: '#6639ba', type: '#953800', property: '#1f2328', variable: '#1f2328',
      definition: '#1f2328', tag: '#116329', attribute: '#0550ae', meta: '#6639ba', heading: '#0550ae', link: '#0a3069',
      inserted: '#116329', deleted: '#82071e', invalid: '#82071e',
    },
    diff: {
      addLine: 'rgba(46, 160, 67, 0.12)', addText: 'rgba(46, 160, 67, 0.3)', addRail: '#4ac26b',
      delLine: 'rgba(255, 129, 130, 0.14)', delText: 'rgba(255, 129, 130, 0.4)', delRail: '#ff8182',
    },
  },
  {
    id: 'xcode-light',
    name: 'Xcode',
    maker: 'Apple · 默认浅色',
    dark: false,
    editor: {
      bg: '#ffffff', fg: '#262626', gutter: '#a6a6a6', gutterActive: '#262626', rail: '#e5e5ea', railActive: '#007aff',
      selection: 'rgba(0, 122, 255, 0.2)', selectionBlur: 'rgba(0, 0, 0, 0.08)', match: 'rgba(0, 122, 255, 0.1)',
      find: 'rgba(255, 214, 10, 0.45)', findCurrent: 'rgba(255, 204, 0, 0.85)',
      panel: '#f5f5f7', panelText: '#6e6e73', rule: '#e5e5ea', bracket: 'rgba(0, 122, 255, 0.4)', thumb: 'rgba(0, 0, 0, 0.2)',
    },
    syntax: {
      comment: '#5d6c79', keyword: '#9b2393', operator: '#262626', punctuation: '#262626', string: '#c41a16', regexp: '#c41a16',
      number: '#1c00cf', constant: '#9b2393', function: '#326d74', type: '#0b4f79', property: '#326d74', variable: '#262626',
      definition: '#0f68a0', tag: '#9b2393', attribute: '#815f03', meta: '#643820', heading: '#0b4f79', link: '#0e0eff',
      inserted: '#1a7f37', deleted: '#c41a16', invalid: '#c41a16',
    },
    diff: {
      addLine: 'rgba(52, 199, 89, 0.12)', addText: 'rgba(52, 199, 89, 0.3)', addRail: '#34c759',
      delLine: 'rgba(255, 59, 48, 0.08)', delText: 'rgba(255, 59, 48, 0.24)', delRail: '#ff3b30',
    },
  },
  {
    id: 'one-light',
    name: 'One Light',
    maker: 'Atom',
    dark: false,
    editor: {
      bg: '#fafafa', fg: '#383a42', gutter: '#9d9d9f', gutterActive: '#383a42', rail: '#e5e5e6', railActive: '#526fff',
      selection: 'rgba(82, 111, 255, 0.16)', selectionBlur: 'rgba(56, 58, 66, 0.08)', match: 'rgba(82, 111, 255, 0.1)',
      find: 'rgba(193, 132, 1, 0.22)', findCurrent: 'rgba(193, 132, 1, 0.45)',
      panel: '#f0f0f1', panelText: '#696c77', rule: '#dbdbdc', bracket: 'rgba(82, 111, 255, 0.45)', thumb: 'rgba(56, 58, 66, 0.2)',
    },
    syntax: {
      comment: '#a0a1a7', keyword: '#a626a4', operator: '#0184bc', punctuation: '#383a42', string: '#50a14f', regexp: '#0184bc',
      number: '#986801', constant: '#986801', function: '#4078f2', type: '#c18401', property: '#e45649', variable: '#383a42',
      definition: '#383a42', tag: '#e45649', attribute: '#986801', meta: '#4078f2', heading: '#e45649', link: '#4078f2',
      inserted: '#50a14f', deleted: '#e45649', invalid: '#ca1243',
    },
    diff: {
      addLine: 'rgba(80, 161, 79, 0.11)', addText: 'rgba(80, 161, 79, 0.28)', addRail: '#50a14f',
      delLine: 'rgba(228, 86, 73, 0.09)', delText: 'rgba(228, 86, 73, 0.24)', delRail: '#e45649',
    },
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    maker: 'Ethan Schoonover',
    dark: false,
    lowContrast: true,
    editor: {
      bg: '#fdf6e3', fg: '#657b83', gutter: '#93a1a1', gutterActive: '#586e75', rail: '#e8e1cb', railActive: '#268bd2',
      selection: 'rgba(147, 161, 161, 0.3)', selectionBlur: 'rgba(147, 161, 161, 0.18)', match: 'rgba(38, 139, 210, 0.12)',
      find: 'rgba(181, 137, 0, 0.22)', findCurrent: 'rgba(181, 137, 0, 0.45)',
      panel: '#eee8d5', panelText: '#839496', rule: '#e3dcc6', bracket: 'rgba(38, 139, 210, 0.45)', thumb: 'rgba(88, 110, 117, 0.25)',
    },
    syntax: {
      comment: '#93a1a1', keyword: '#859900', operator: '#859900', punctuation: '#657b83', string: '#2aa198', regexp: '#dc322f',
      number: '#d33682', constant: '#b58900', function: '#268bd2', type: '#b58900', property: '#657b83', variable: '#657b83',
      definition: '#268bd2', tag: '#268bd2', attribute: '#93a1a1', meta: '#cb4b16', heading: '#268bd2', link: '#6c71c4',
      inserted: '#859900', deleted: '#dc322f', invalid: '#dc322f',
    },
    diff: {
      addLine: 'rgba(133, 153, 0, 0.12)', addText: 'rgba(133, 153, 0, 0.28)', addRail: '#859900',
      delLine: 'rgba(220, 50, 47, 0.08)', delText: 'rgba(220, 50, 47, 0.22)', delRail: '#dc322f',
    },
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    maker: 'Catppuccin',
    dark: false,
    lowContrast: true,
    editor: {
      bg: '#eff1f5', fg: '#4c4f69', gutter: '#8c8fa1', gutterActive: '#7287fd', rail: '#ccd0da', railActive: '#7287fd',
      selection: 'rgba(124, 127, 147, 0.25)', selectionBlur: 'rgba(124, 127, 147, 0.14)', match: 'rgba(114, 135, 253, 0.14)',
      find: 'rgba(223, 142, 29, 0.22)', findCurrent: 'rgba(223, 142, 29, 0.45)',
      panel: '#e6e9ef', panelText: '#6c6f85', rule: '#ccd0da', bracket: 'rgba(114, 135, 253, 0.5)', thumb: 'rgba(76, 79, 105, 0.22)',
    },
    syntax: {
      comment: '#7c7f93', keyword: '#8839ef', operator: '#04a5e5', punctuation: '#7c7f93', string: '#40a02b', regexp: '#ea76cb',
      number: '#fe640b', constant: '#fe640b', function: '#1e66f5', type: '#df8e1d', property: '#7287fd', variable: '#4c4f69',
      definition: '#4c4f69', tag: '#1e66f5', attribute: '#df8e1d', meta: '#fe640b', heading: '#d20f39', link: '#1e66f5',
      inserted: '#40a02b', deleted: '#d20f39', invalid: '#d20f39',
    },
    diff: {
      addLine: 'rgba(64, 160, 43, 0.12)', addText: 'rgba(64, 160, 43, 0.28)', addRail: '#40a02b',
      delLine: 'rgba(210, 15, 57, 0.08)', delText: 'rgba(210, 15, 57, 0.2)', delRail: '#d20f39',
    },
  },
  {
    id: 'github-dark',
    name: 'GitHub Dark',
    maker: 'GitHub',
    dark: true,
    editor: {
      bg: '#0d1117', fg: '#e6edf3', gutter: '#6e7681', gutterActive: '#e6edf3', rail: '#21262d', railActive: '#2f81f7',
      selection: 'rgba(56, 139, 253, 0.35)', selectionBlur: 'rgba(56, 139, 253, 0.18)', match: 'rgba(63, 185, 80, 0.25)',
      find: 'rgba(187, 128, 9, 0.4)', findCurrent: 'rgba(242, 204, 96, 0.55)',
      panel: '#161b22', panelText: '#8d96a0', rule: '#30363d', bracket: 'rgba(56, 139, 253, 0.5)', thumb: 'rgba(230, 237, 243, 0.2)',
    },
    syntax: {
      comment: '#8b949e', keyword: '#ff7b72', operator: '#ff7b72', punctuation: '#e6edf3', string: '#a5d6ff', regexp: '#7ee787',
      number: '#79c0ff', constant: '#79c0ff', function: '#d2a8ff', type: '#ffa657', property: '#e6edf3', variable: '#e6edf3',
      definition: '#e6edf3', tag: '#7ee787', attribute: '#79c0ff', meta: '#d2a8ff', heading: '#79c0ff', link: '#a5d6ff',
      inserted: '#aff5b4', deleted: '#ffdcd7', invalid: '#ffa198',
    },
    diff: {
      addLine: 'rgba(46, 160, 67, 0.15)', addText: 'rgba(46, 160, 67, 0.4)', addRail: '#3fb950',
      delLine: 'rgba(248, 81, 73, 0.12)', delText: 'rgba(248, 81, 73, 0.4)', delRail: '#f85149',
    },
  },
  {
    id: 'one-dark',
    name: 'One Dark',
    maker: 'Atom',
    dark: true,
    editor: {
      bg: '#282c34', fg: '#abb2bf', gutter: '#636d83', gutterActive: '#abb2bf', rail: '#3b4048', railActive: '#528bff',
      selection: 'rgba(97, 112, 140, 0.42)', selectionBlur: 'rgba(97, 112, 140, 0.22)', match: 'rgba(97, 175, 239, 0.16)',
      find: 'rgba(229, 192, 123, 0.22)', findCurrent: 'rgba(229, 192, 123, 0.45)',
      panel: '#21252b', panelText: '#7f848e', rule: '#3a3f4b', bracket: 'rgba(82, 139, 255, 0.55)', thumb: 'rgba(171, 178, 191, 0.2)',
    },
    syntax: {
      comment: '#7f848e', keyword: '#c678dd', operator: '#56b6c2', punctuation: '#abb2bf', string: '#98c379', regexp: '#56b6c2',
      number: '#d19a66', constant: '#d19a66', function: '#61afef', type: '#e5c07b', property: '#e06c75', variable: '#abb2bf',
      definition: '#abb2bf', tag: '#e06c75', attribute: '#d19a66', meta: '#61afef', heading: '#e06c75', link: '#61afef',
      inserted: '#98c379', deleted: '#e06c75', invalid: '#f44747',
    },
    diff: {
      addLine: 'rgba(152, 195, 121, 0.12)', addText: 'rgba(152, 195, 121, 0.3)', addRail: '#98c379',
      delLine: 'rgba(224, 108, 117, 0.12)', delText: 'rgba(224, 108, 117, 0.32)', delRail: '#e06c75',
    },
  },
  {
    id: 'dracula',
    name: 'Dracula',
    maker: 'Dracula',
    dark: true,
    editor: {
      bg: '#282a36', fg: '#f8f8f2', gutter: '#6272a4', gutterActive: '#f8f8f2', rail: '#363949', railActive: '#bd93f9',
      selection: 'rgba(68, 71, 90, 0.95)', selectionBlur: 'rgba(68, 71, 90, 0.55)', match: 'rgba(189, 147, 249, 0.18)',
      find: 'rgba(255, 184, 108, 0.22)', findCurrent: 'rgba(255, 184, 108, 0.5)',
      panel: '#21222c', panelText: '#9ea8c7', rule: '#343746', bracket: 'rgba(189, 147, 249, 0.6)', thumb: 'rgba(248, 248, 242, 0.2)',
    },
    syntax: {
      comment: '#6272a4', keyword: '#ff79c6', operator: '#ff79c6', punctuation: '#f8f8f2', string: '#f1fa8c', regexp: '#ff5555',
      number: '#bd93f9', constant: '#bd93f9', function: '#50fa7b', type: '#8be9fd', property: '#f8f8f2', variable: '#f8f8f2',
      definition: '#f8f8f2', tag: '#ff79c6', attribute: '#50fa7b', meta: '#50fa7b', heading: '#bd93f9', link: '#8be9fd',
      inserted: '#50fa7b', deleted: '#ff5555', invalid: '#ff5555',
    },
    diff: {
      addLine: 'rgba(80, 250, 123, 0.1)', addText: 'rgba(80, 250, 123, 0.28)', addRail: '#50fa7b',
      delLine: 'rgba(255, 85, 85, 0.12)', delText: 'rgba(255, 85, 85, 0.32)', delRail: '#ff5555',
    },
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    maker: 'Catppuccin',
    dark: true,
    editor: {
      bg: '#1e1e2e', fg: '#cdd6f4', gutter: '#7f849c', gutterActive: '#b4befe', rail: '#313244', railActive: '#b4befe',
      selection: 'rgba(147, 153, 178, 0.28)', selectionBlur: 'rgba(147, 153, 178, 0.15)', match: 'rgba(180, 190, 254, 0.14)',
      find: 'rgba(249, 226, 175, 0.2)', findCurrent: 'rgba(249, 226, 175, 0.42)',
      panel: '#181825', panelText: '#a6adc8', rule: '#313244', bracket: 'rgba(180, 190, 254, 0.5)', thumb: 'rgba(205, 214, 244, 0.2)',
    },
    syntax: {
      comment: '#9399b2', keyword: '#cba6f7', operator: '#89dceb', punctuation: '#9399b2', string: '#a6e3a1', regexp: '#f5c2e7',
      number: '#fab387', constant: '#fab387', function: '#89b4fa', type: '#f9e2af', property: '#b4befe', variable: '#cdd6f4',
      definition: '#cdd6f4', tag: '#89b4fa', attribute: '#f9e2af', meta: '#fab387', heading: '#f38ba8', link: '#89b4fa',
      inserted: '#a6e3a1', deleted: '#f38ba8', invalid: '#f38ba8',
    },
    diff: {
      addLine: 'rgba(166, 227, 161, 0.12)', addText: 'rgba(166, 227, 161, 0.3)', addRail: '#a6e3a1',
      delLine: 'rgba(243, 139, 168, 0.12)', delText: 'rgba(243, 139, 168, 0.3)', delRail: '#f38ba8',
    },
  },
];

export const DEFAULT_CODE_THEME = 'github-light';

export function codeTheme(id: string): CodeTheme {
  return CODE_THEMES.find((theme) => theme.id === id) ?? CODE_THEMES[0]!;
}

export function cleanCodeTheme(value: unknown): string {
  return CODE_THEMES.some((theme) => theme.id === value) ? (value as string) : DEFAULT_CODE_THEME;
}

/** 主题生成的 CSS 变量，设在预览页的根上；代码区（Shadow DOM 里的编辑器）通过继承读到。 */
export function codeThemeVars(theme: CodeTheme): Record<string, string> {
  const { editor: e, diff: d } = theme;
  const vars: Record<string, string> = {
    '--cm-scheme': theme.dark ? 'dark' : 'light',
    '--cm-bg': e.bg,
    '--cm-fg': e.fg,
    '--cm-gutter': e.gutter,
    '--cm-gutter-active': e.gutterActive,
    '--cm-rail': e.rail,
    '--cm-rail-active': e.railActive,
    '--cm-select': e.selection,
    '--cm-select-blur': e.selectionBlur,
    '--cm-match': e.match,
    '--cm-find': e.find,
    '--cm-find-current': e.findCurrent,
    '--cm-panel': e.panel,
    '--cm-panel-text': e.panelText,
    '--cm-rule': e.rule,
    '--cm-bracket': e.bracket,
    '--cm-thumb': e.thumb,
    '--diff-add-line': d.addLine,
    '--diff-add-text': d.addText,
    '--diff-add-rail': d.addRail,
    '--diff-del-line': d.delLine,
    '--diff-del-text': d.delText,
    '--diff-del-rail': d.delRail,
  };
  for (const role of SYNTAX_ROLES) vars[`--syn-${role}`] = theme.syntax[role];
  return vars;
}
