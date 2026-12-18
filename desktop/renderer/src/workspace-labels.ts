import type { WorkspaceView } from '../../../src/desktop/protocol.ts';

/**
 * 仓库在界面上显示的名字：id → 名字。
 * 目录名重了就靠父目录区分：先加进来的仍叫原名，后加进来的写成路径的样子，「subCode/ttl_vbk」。
 * 补一层父目录后还撞名（a/x 和 b/x 的父目录都叫 src），就多补几层，直到彼此不同。
 * 名字每次现算：先加的那个被移除后，后加的自然回到原名。
 */
export function workspaceLabels(workspaces: readonly WorkspaceView[]): Map<string, string> {
  const byName = new Map<string, WorkspaceView[]>();
  for (const workspace of workspaces) {
    const same = byName.get(workspace.name);
    if (same) same.push(workspace);
    else byName.set(workspace.name, [workspace]);
  }

  const labels = new Map<string, string>();
  for (const [name, same] of byName) {
    // createdAt 记的是第一次加入的时间，重复添加同一个目录不会改它。
    const [first, ...later] = same.slice().sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
    if (!first) continue;
    labels.set(first.id, name);
    const parents = later.map((workspace) => parentSegments(workspace.path));
    const depth = distinctDepth(parents);
    later.forEach((workspace, index) => {
      const near = tail(parents[index] ?? [], depth);
      // 仓库直接在根目录下时没有父目录名可写，写成 /名字。
      labels.set(workspace.id, `${near}/${name}`);
    });
  }
  return labels;
}

/** 父目录逐级的名字，从外到内；根目录下的仓库没有父目录名，返回空数组。 */
function parentSegments(dir: string): string[] {
  return dir.split(/[\\/]+/).filter(Boolean).slice(0, -1);
}

/** 取最里面 depth 级父目录用 / 连起来；没有父目录名时是空串。 */
function tail(segments: readonly string[], depth: number): string {
  return segments.slice(-depth).join('/');
}

/** 最少要取几级父目录，这一批仓库的写法才互不相同。路径各不相同，取到最深一定能分开。 */
function distinctDepth(parents: readonly (readonly string[])[]): number {
  const deepest = Math.max(1, ...parents.map((segments) => segments.length));
  for (let depth = 1; depth < deepest; depth += 1) {
    const written = parents.map((segments) => tail(segments, depth));
    if (new Set(written).size === written.length) return depth;
  }
  return deepest;
}
