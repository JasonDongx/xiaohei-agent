import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { changeTreeRows, type ChangeRow } from './change-tree.ts';
import type { GitFileView } from './protocol.ts';

const file = (path: string, status: GitFileView['status'] = 'modified', added: number | null = 1, deleted: number | null = 0): GitFileView => ({
  path,
  status,
  added,
  deleted,
});

const outline = (rows: ChangeRow[]) =>
  rows.map((row) => `${'  '.repeat(row.depth)}${row.kind === 'dir' ? `${row.expanded ? '▾' : '▸'} ${row.name}` : row.name}`);

describe('changeTreeRows', () => {
  it('按目录分层，目录在前、文件在后，名字按数字大小排', () => {
    const rows = changeTreeRows(
      [file('src/b.ts'), file('README.md'), file('src/a10.ts'), file('src/a2.ts'), file('docs/x.md'), file('src/ui/c.tsx')],
      new Set(),
    );
    assert.deepEqual(outline(rows), [
      '▾ docs',
      '  x.md',
      '▾ src',
      '  ▾ ui',
      '    c.tsx',
      '  a2.ts',
      '  a10.ts',
      '  b.ts',
      'README.md',
    ]);
  });

  it('只有一个子目录、自己没有文件的目录并成一行', () => {
    const rows = changeTreeRows([file('src/desktop/renderer/App.tsx'), file('src/desktop/renderer/Icon.tsx')], new Set());
    assert.deepEqual(outline(rows), ['▾ src/desktop/renderer', '  App.tsx', '  Icon.tsx']);
    assert.equal(rows[0]!.path, 'src/desktop/renderer');
  });

  it('目录上合计文件数和增删行数；git 没给行数的不算', () => {
    const rows = changeTreeRows(
      [file('src/a.ts', 'modified', 10, 2), file('src/b.ts', 'added', 5, 0), file('src/logo.png', 'modified', null, null)],
      new Set(),
    );
    const dir = rows[0]!;
    assert.equal(dir.kind, 'dir');
    if (dir.kind === 'dir') assert.deepEqual([dir.files, dir.added, dir.deleted], [3, 15, 2]);
  });

  it('收起的目录不列子项；收起认的是并成一行后最深的那一级', () => {
    const files = [file('src/desktop/a.ts'), file('src/desktop/ui/b.ts'), file('top.ts')];
    assert.deepEqual(outline(changeTreeRows(files, new Set(['src/desktop']))), ['▸ src/desktop', 'top.ts']);
    assert.deepEqual(outline(changeTreeRows(files, new Set(['src/desktop/ui']))), ['▾ src/desktop', '  ▸ ui', '  a.ts', 'top.ts']);
  });

  it('git 合成的未跟踪目录是一行，带 entryDir，路径去掉末尾的 /', () => {
    const rows = changeTreeRows([file('drafts/', 'untracked', null, null), file('src/new/', 'untracked', null, null), file('src/a.ts')], new Set());
    assert.deepEqual(outline(rows), ['▾ src', '  a.ts', '  new/', 'drafts/']);
    const entry = rows.find((row) => row.name === 'drafts/');
    assert.ok(entry && entry.kind === 'file' && entry.entryDir && entry.path === 'drafts');
  });

  it('删除的文件照样在树里，带状态', () => {
    const rows = changeTreeRows([file('src/old.ts', 'deleted', 0, 12)], new Set());
    const leaf = rows[1]!;
    assert.ok(leaf.kind === 'file' && leaf.status === 'deleted' && leaf.deleted === 12);
  });

  it('空列表', () => {
    assert.deepEqual(changeTreeRows([], new Set()), []);
  });
});
