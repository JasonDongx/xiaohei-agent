// 预览里的路径都是「相对根目录、用 / 分隔」的字符串，根目录本身是空串。仓库里的相对仓库根目录，
// 仓库外的文件相对本机根目录 /（绝对路径去掉开头的 /）。纯函数。

export function dirnameOf(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash < 0 ? '' : file.slice(0, slash);
}

export function basenameOf(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** 'a/b/c.ts' → ['', 'a', 'a/b']：从根到它所在目录，每一级的路径。 */
export function ancestorsOf(file: string): string[] {
  const parts = file.split('/').slice(0, -1);
  const result = [''];
  for (let index = 0; index < parts.length; index++) result.push(parts.slice(0, index + 1).join('/'));
  return result;
}

/**
 * Markdown 里的相对链接 / 图片地址 → 仓库里的路径。
 * 以 / 开头按仓库根目录算；带 ?、# 的去掉；跳出仓库根目录的返回 null。
 */
export function resolveRelative(fromFile: string, href: string): string | null {
  const bare = href.split('#')[0]?.split('?')[0] ?? '';
  if (!bare) return null;
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // 不是合法的百分号编码，按原样用。
  }
  const segments = decoded.startsWith('/') ? [] : dirnameOf(fromFile).split('/').filter(Boolean);
  for (const part of decoded.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? segments.join('/') : null;
}

/** 路径栏最前面那一节：label 显示出来，dir 是它代表的目录。 */
export type PathLead = { label: string; dir: string };

/**
 * 仓库外的文件（相对 / 的路径）在路径栏上从哪里起：主目录下的从 ~ 起，其余从 / 起。
 * home 是主目录的绝对路径，还没拿到时是空串。
 */
export function localLead(local: string, home: string): PathLead {
  const homeDir = home.replace(/^\/+|\/+$/g, '');
  if (homeDir && local.startsWith(`${homeDir}/`)) return { label: '~', dir: homeDir };
  return { label: '/', dir: '' };
}

/** 仓库外的文件给人看的路径：~/Library/… 或 /etc/hosts。 */
export function localDisplayPath(local: string, home: string): string {
  const lead = localLead(local, home);
  return lead.dir ? `~${local.slice(lead.dir.length)}` : `/${local}`;
}
