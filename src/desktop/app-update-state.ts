import type { AppUpdateCheck, AppUpdateView } from './protocol.ts';

/** 本地视图只读得到部分字段，完整检查则都有；两种状态共用同一个更新提示口径。 */
type AppUpdateState = Pick<AppUpdateView, 'appBehindLocal' | 'appDiverged' | 'dirty'> &
  Partial<Pick<AppUpdateCheck, 'behind' | 'appBehindUpstream'>>;

/** 运行版本落后本地或已知远端、分叉，或者有未提交改动，都值得提示重新打包。 */
export function hasAppUpdate(state: AppUpdateState): boolean {
  return Boolean(
    (state.behind ?? 0) > 0 ||
      (state.appBehindLocal ?? 0) > 0 ||
      (state.appBehindUpstream ?? 0) > 0 ||
      state.appDiverged ||
      state.dirty,
  );
}
