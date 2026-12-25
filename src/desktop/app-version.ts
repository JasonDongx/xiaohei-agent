/** 构建版本用到的字段；都是构建时快照，不读打包后仓库的实时状态。 */
export type AppVersionInfo = {
  version?: string;
  commit?: string;
  dirty?: boolean;
};

/**
 * package.json 只提供 major.minor 基础线，patch 用 HEAD 的提交数自动算。
 * 没有 Git 信息时退回 package.json 原版本，保证源码归档等场景也能构建。
 */
export function automaticVersion(baseVersion: string, commitCount?: number): string {
  if (commitCount === undefined || !Number.isInteger(commitCount) || commitCount < 0) return baseVersion;
  const base = /^(\d+)\.(\d+)\.\d+(?:[-+].*)?$/.exec(baseVersion.trim());
  return base ? `${base[1]}.${base[2]}.${commitCount}` : baseVersion;
}

/** 界面展示用完整版本：v0.1.126+3fed9c1.dirty；应用包元数据只用其中的 0.1.126。 */
export function appVersionLabel(info: AppVersionInfo): string | undefined {
  const version = info.version?.trim();
  if (!version) return undefined;
  const metadata = [info.commit?.trim() || undefined, info.dirty ? 'dirty' : undefined].filter(Boolean);
  return `v${version}${metadata.length > 0 ? `+${metadata.join('.')}` : ''}`;
}
