// MCP 服务名的规则和从地址、命令里猜名字。不碰 node 模块，设置页（渲染进程）也用它。

/**
 * 服务名：字母、数字、下划线、连字符，不能以 - 开头（会被 pi 命令行当成选项）。
 * pi 自己允许 - 开头，这里更严，因为名字会作为参数交给 `pi mcp login`。
 */
export const SERVER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

/** 域名里这些标签不当名字：mcp.sentry.dev 取 sentry。 */
const GENERIC_LABELS = new Set(['www', 'mcp', 'api', 'app', 'com', 'cn', 'io', 'dev', 'net', 'org', 'ai', 'cloud']);

/**
 * 从「网址或命令行」猜一个服务名，用户没填名字时预填，可以改。猜不出来返回空字符串。
 * https://mcp.sentry.dev/mcp → sentry；npx -y @modelcontextprotocol/server-filesystem ~/Code → filesystem。
 */
export function suggestServerName(target: string): string {
  const text = target.trim();
  if (!text) return '';
  let raw: string;
  if (/^https?:\/\//i.test(text)) {
    let host: string;
    try {
      host = new URL(text).hostname;
    } catch {
      return '';
    }
    if (host === 'localhost' || /^[\d.]+$/.test(host)) return 'local';
    const labels = host.split('.');
    raw = labels.find((label) => !GENERIC_LABELS.has(label)) ?? labels[0] ?? '';
  } else {
    // 最后一个不像路径的非选项词：通常就是包名或程序名；只有路径可选时取第一个的文件名。
    const plain = text.split(/\s+/).filter((part) => part && !part.startsWith('-'));
    const token = [...plain].reverse().find((part) => !/^[/.~]/.test(part)) ?? plain[0];
    raw = (token ?? '').split('/').pop() ?? '';
    raw = raw.replace(/^(mcp-server-|server-|mcp-)/, '').replace(/(-mcp-server|-mcp)$/, '');
  }
  const name = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return SERVER_NAME.test(name) ? name : '';
}
