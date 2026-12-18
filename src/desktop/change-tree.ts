// 变更列表的树形展示：把 git status 里一条条路径摊成「目录 → 文件」的行，目录上合计增删行数。
// 只有一个子目录、自己没有文件的目录并成一行（src/desktop），层级深的仓库也不会一路缩进下去。纯函数。
import type { GitFileStatus, GitFileView } from './protocol.ts';

export type ChangeRow =
  | {
      kind: 'dir';
      /** 这一行代表的最深那一级目录；并成一行时是最后一段。展开收起认它。 */
      path: string;
      /** 显示的名字：并成一行时是 a/b/c。 */
      name: string;
      depth: number;
      expanded: boolean;
      /** 底下改动的文件数和增删行数合计；git 没给行数的不算。 */
      files: number;
      added: number;
      deleted: number;
    }
  | {
      kind: 'file';
      path: string;
      name: string;
      depth: number;
      status: GitFileStatus;
      added: number | null;
      deleted: number | null;
      /** git 合成的未跟踪目录（dir/）：点了不是看对比，是去文件树里展开它。 */
      entryDir: boolean;
    };

type Node = { dirs: Map<string, Node>; files: { name: string; file: GitFileView; entryDir: boolean }[] };

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function changeTreeRows(files: readonly GitFileView[], collapsed: ReadonlySet<string>): ChangeRow[] {
  const root: Node = { dirs: new Map(), files: [] };
  for (const file of files) {
    const entryDir = file.path.endsWith('/');
    const parts = (entryDir ? file.path.slice(0, -1) : file.path).split('/').filter(Boolean);
    const name = parts.pop();
    if (!name) continue;
    let node = root;
    for (const part of parts) {
      let next = node.dirs.get(part);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        node.dirs.set(part, next);
      }
      node = next;
    }
    node.files.push({ name: entryDir ? `${name}/` : name, file, entryDir });
  }

  const totals = new Map<Node, { files: number; added: number; deleted: number }>();
  const total = (node: Node): { files: number; added: number; deleted: number } => {
    const cached = totals.get(node);
    if (cached) return cached;
    const sum = { files: node.files.length, added: 0, deleted: 0 };
    for (const { file } of node.files) {
      sum.added += file.added ?? 0;
      sum.deleted += file.deleted ?? 0;
    }
    for (const child of node.dirs.values()) {
      const inner = total(child);
      sum.files += inner.files;
      sum.added += inner.added;
      sum.deleted += inner.deleted;
    }
    totals.set(node, sum);
    return sum;
  };

  const rows: ChangeRow[] = [];
  const walk = (node: Node, prefix: string, depth: number) => {
    for (const name of [...node.dirs.keys()].sort(collator.compare)) {
      let child = node.dirs.get(name)!;
      let label = name;
      let path = prefix ? `${prefix}/${name}` : name;
      // 一路只有一个子目录、自己没有文件：并成一行。
      while (child.files.length === 0 && child.dirs.size === 1) {
        const [nextName, next] = [...child.dirs.entries()][0]!;
        label = `${label}/${nextName}`;
        path = `${path}/${nextName}`;
        child = next;
      }
      const expanded = !collapsed.has(path);
      rows.push({ kind: 'dir', path, name: label, depth, expanded, ...total(child) });
      if (expanded) walk(child, path, depth + 1);
    }
    for (const entry of [...node.files].sort((a, b) => collator.compare(a.name, b.name))) {
      rows.push({
        kind: 'file',
        path: entry.entryDir ? entry.file.path.slice(0, -1) : entry.file.path,
        name: entry.name,
        depth,
        status: entry.file.status,
        added: entry.file.added,
        deleted: entry.file.deleted,
        entryDir: entry.entryDir,
      });
    }
  };
  walk(root, '', 0);
  return rows;
}
