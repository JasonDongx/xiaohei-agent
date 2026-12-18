// 生成第二批 logo 候选：每个方向两个配色（薄荷底 / 单色），落成 svg。
// 运行：node public/logo-options/v2/make.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// 和桌面端 base.css 同一套色：ink / accent-soft / accent。
const INK = '#1b2420';
const MINT = '#e2efe6';
const MOSS = '#2a6f4d';

/** 每个方向：画 640×640，背景由外层给，形状用 c.fg（主体）、c.eye（眼睛等反白）、c.spot（点缀）。 */
const options = {
  // 01 探头：头顶从底边冒出来，两只耷耳朵挂在外面。只看得见眼睛，像在看你的仓库。
  '01-peek': (c) => `
  <rect x="118" y="350" width="96" height="340" rx="48" fill="${c.fg}" transform="rotate(6 166 360)"/>
  <rect x="426" y="350" width="96" height="340" rx="48" fill="${c.fg}" transform="rotate(-6 474 360)"/>
  <rect x="190" y="320" width="260" height="420" rx="120" fill="${c.fg}"/>
  <circle cx="272" cy="452" r="24" fill="${c.eye}"/>
  <circle cx="368" cy="452" r="24" fill="${c.eye}"/>`,

  // 02 黑点：小黑就是一个黑点，两只耷耳朵挂两边。正面、对称、不歪头，能缩到 16px 还认得出。
  '02-dot': (c) => `
  <rect x="112" y="200" width="112" height="262" rx="56" fill="${c.fg}" transform="rotate(14 168 220)"/>
  <rect x="416" y="200" width="112" height="262" rx="56" fill="${c.fg}" transform="rotate(-14 472 220)"/>
  <circle cx="320" cy="340" r="186" fill="${c.fg}"/>
  <circle cx="262" cy="322" r="22" fill="${c.eye}"/>
  <circle cx="378" cy="322" r="22" fill="${c.eye}"/>
  <ellipse cx="320" cy="404" rx="28" ry="18" fill="${c.eye}"/>`,

  // 03 歪头：圆角方脸歪 12°，一只耳朵竖着一只垂着。歪头 = 在听，动手前先问你。
  '03-tilt': (c) => `
  <g transform="rotate(-12 320 340)">
    <rect x="160" y="128" width="92" height="200" rx="46" fill="${c.fg}" transform="rotate(-14 206 228)"/>
    <rect x="420" y="250" width="92" height="220" rx="46" fill="${c.fg}" transform="rotate(-34 466 300)"/>
    <rect x="170" y="205" width="300" height="270" rx="118" fill="${c.fg}"/>
    <circle cx="268" cy="322" r="22" fill="${c.eye}"/>
    <circle cx="376" cy="322" r="22" fill="${c.eye}"/>
    <ellipse cx="322" cy="398" rx="30" ry="20" fill="${c.eye}"/>
  </g>`,

  // 04 侧影：朝右看的侧脸，脖子上一圈苔绿项圈——有主人的狗。
  '04-profile': (c) => `
  <rect x="128" y="188" width="104" height="240" rx="52" fill="${c.fg}" transform="rotate(14 180 220)"/>
  <circle cx="300" cy="310" r="150" fill="${c.fg}"/>
  <ellipse cx="425" cy="352" rx="96" ry="62" fill="${c.fg}"/>
  <circle cx="338" cy="272" r="22" fill="${c.eye}"/>
  <circle cx="498" cy="336" r="15" fill="${c.eye}"/>
  <path d="M204 448 A168 168 0 0 0 396 448" fill="none" stroke="${c.spot}" stroke-width="40" stroke-linecap="round"/>
  <circle cx="300" cy="504" r="26" fill="${c.spot}"/>`,

  // 05 名牌：挂在环上的狗牌，牌上一个「黑」。唯一的文字方向，给个对照。
  '05-tag': (c) => `
  <circle cx="320" cy="168" r="46" fill="none" stroke="${c.spot}" stroke-width="24"/>
  <rect x="150" y="196" width="340" height="340" rx="72" fill="${c.fg}"/>
  <circle cx="320" cy="238" r="18" fill="${c.eye}"/>
  <text x="320" y="462" text-anchor="middle" fill="${c.eye}" font-family="'PingFang SC','Noto Sans SC',sans-serif" font-weight="600" font-size="196">黑</text>`,
};

const colorways = {
  // 薄荷底：和界面同色，缩到 24px 放侧栏里也不脏。
  mint: { bg: MINT, fg: INK, eye: MINT, spot: MOSS },
  // 单色：墨色主体，白底，给需要黑白的场合（文档、favicon、打印）。
  mono: { bg: '#ffffff', fg: INK, eye: '#ffffff', spot: INK },
};

for (const [name, draw] of Object.entries(options)) {
  for (const [way, c] of Object.entries(colorways)) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 640" role="img">
  <title>小黑 ${name} ${way}</title>
  <rect width="640" height="640" fill="${c.bg}"/>${draw(c)}
</svg>
`;
    writeFileSync(join(here, `${name}${way === 'mint' ? '' : `-${way}`}.svg`), svg);
  }
}
console.log(`写了 ${Object.keys(options).length * Object.keys(colorways).length} 个 svg`);
