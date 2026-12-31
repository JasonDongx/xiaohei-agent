// 指挥官三个 worker 的真实产品图标：小黑、Claude Code、Codex。
// 小黑的图标就是应用自己的 logo（和对话头像同一个，见 brand.ts）；其余是各产品自己的 logo。
import claudeLogo from '../../../public/agent-logos/claude.png?url';
import codexLogo from '../../../public/agent-logos/codex.png?url';
import xiaoheiLogo from '../../../public/logo-ui.png?url';
import commanderLogo from '../../../public/commander-logo.png?url';
import type { CommanderAgentId } from '../../../src/desktop/protocol.ts';

export const agentLogos: Record<CommanderAgentId, string> = {
  xiaohei: xiaoheiLogo,
  claude: claudeLogo,
  codex: codexLogo,
};

/** worker 的显示名（和 Host 的 COMMANDER_AGENTS 一致）。 */
export const agentNames: Record<CommanderAgentId, string> = {
  xiaohei: '小黑',
  claude: 'Claude Code',
  codex: 'Codex',
};

export { claudeLogo, codexLogo, xiaoheiLogo, commanderLogo };
