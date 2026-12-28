import type { AppUpdateCheck, AppUpdateView } from './protocol.ts';

/** 本地视图只读得到部分字段，完整检查则都有；两种状态共用同一个更新提示口径。 */
type AppUpdateState = Pick<AppUpdateView, 'appBehindLocal' | 'appDiverged' | 'dirty' | 'worktreeSameAsBuild'> &
  Partial<Pick<AppUpdateCheck, 'behind' | 'appBehindUpstream'>>;

/**
 * 运行版本落后本地或已知远端、分叉，或者有未提交改动，都值得提示重新打包。
 * 工作区改动和运行构建的指纹一致时说明这些改动已经打进当前版本，不算新更新。
 */
export function hasAppUpdate(state: AppUpdateState): boolean {
  return Boolean(
    (state.behind ?? 0) > 0 ||
      (state.appBehindLocal ?? 0) > 0 ||
      (state.appBehindUpstream ?? 0) > 0 ||
      state.appDiverged ||
      (state.dirty && !state.worktreeSameAsBuild),
  );
}

/** 算更新状态签名：同一份更新算出来的签名不变；关闭提示后只有状态真的变了才会重新提示。 */
export function appUpdateSignature(
  state: Pick<
    AppUpdateCheck,
    |
      'appCommit'
      | 'appVersion'
      | 'head'
      | 'upstream'
      | 'behind'
      | 'ahead'
      | 'commits'
      | 'dirty'
      | 'dirtyFiles'
      | 'worktreeHash'
      | 'appBehindLocal'
      | 'appBehindUpstream'
      | 'appDiverged'
      | 'worktreeSameAsBuild'
      | 'targetVersion'
  >,
): string {
  return [
    state.appCommit ?? '',
    state.appVersion ?? '',
    state.head,
    state.upstream,
    state.behind,
    state.ahead,
    state.commits.map((commit) => commit.sha).join(','),
    state.dirty ? 'dirty' : 'clean',
    state.dirtyFiles,
    state.worktreeHash ?? '',
    state.appBehindLocal ?? 0,
    state.appBehindUpstream ?? 0,
    state.appDiverged ? 'diverged' : 'same',
    state.worktreeSameAsBuild ? 'built' : 'unbuilt',
    state.targetVersion ?? '',
  ].join('|');
}
