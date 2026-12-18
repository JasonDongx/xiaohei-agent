import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ancestorsOf, basenameOf, dirnameOf, joinPath, localDisplayPath, localLead, resolveRelative } from './preview-paths.ts';

describe('路径小工具', () => {
  it('dirname、basename、join', () => {
    assert.equal(dirnameOf('a/b/c.ts'), 'a/b');
    assert.equal(dirnameOf('c.ts'), '');
    assert.equal(basenameOf('a/b/c.ts'), 'c.ts');
    assert.equal(basenameOf('c.ts'), 'c.ts');
    assert.equal(joinPath('', 'c.ts'), 'c.ts');
    assert.equal(joinPath('a/b', 'c.ts'), 'a/b/c.ts');
  });

  it('ancestorsOf 从根一级一级列到所在目录', () => {
    assert.deepEqual(ancestorsOf('a/b/c.ts'), ['', 'a', 'a/b']);
    assert.deepEqual(ancestorsOf('c.ts'), ['']);
  });
});

describe('resolveRelative', () => {
  it('相对当前文件所在目录解析', () => {
    assert.equal(resolveRelative('docs/guide/a.md', 'b.md'), 'docs/guide/b.md');
    assert.equal(resolveRelative('docs/guide/a.md', './img/x.png'), 'docs/guide/img/x.png');
    assert.equal(resolveRelative('docs/guide/a.md', '../README.md'), 'docs/README.md');
  });

  it('以 / 开头按仓库根目录算，去掉 ? 和 #', () => {
    assert.equal(resolveRelative('docs/a.md', '/src/index.ts'), 'src/index.ts');
    assert.equal(resolveRelative('a.md', 'b.md#section'), 'b.md');
    assert.equal(resolveRelative('a.md', 'b.md?x=1'), 'b.md');
  });

  it('百分号编码还原；坏编码按原样', () => {
    assert.equal(resolveRelative('a.md', '%E6%96%87%E6%A1%A3.md'), '文档.md');
    assert.equal(resolveRelative('a.md', '100%.md'), '100%.md');
  });

  it('跳出仓库根目录、只有锚点、空地址都是 null', () => {
    assert.equal(resolveRelative('a.md', '../x.md'), null);
    assert.equal(resolveRelative('docs/a.md', '../../x.md'), null);
    assert.equal(resolveRelative('a.md', '#top'), null);
    assert.equal(resolveRelative('a.md', ''), null);
    assert.equal(resolveRelative('a.md', '/'), null);
  });
});

describe('仓库外的文件', () => {
  const home = '/Users/me';

  it('主目录下的从 ~ 起，其余从 / 起', () => {
    assert.deepEqual(localLead('Users/me/Library/a.json', home), { label: '~', dir: 'Users/me' });
    assert.deepEqual(localLead('Users/meow/a.json', home), { label: '/', dir: '' });
    assert.deepEqual(localLead('etc/hosts', home), { label: '/', dir: '' });
    assert.deepEqual(localLead('Users/me/a.json', ''), { label: '/', dir: '' });
  });

  it('显示路径', () => {
    assert.equal(localDisplayPath('Users/me/Library/Application Support/a.json', home), '~/Library/Application Support/a.json');
    assert.equal(localDisplayPath('etc/hosts', home), '/etc/hosts');
  });

  it('相对链接在仓库外的文件里一样能用：/ 开头的按本机根目录算', () => {
    assert.equal(resolveRelative('Users/me/notes/a.md', '../img/b.png'), 'Users/me/img/b.png');
    assert.equal(resolveRelative('Users/me/notes/a.md', '/etc/hosts'), 'etc/hosts');
  });
});
