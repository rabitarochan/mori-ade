import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getStatus, listRemotes, listTags } from './git.js';
import { gitRead, helperEnv } from './gitRead.js';

let root: string;
let repo: string;

const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};
const commit = (message: string): void => { git('add', '-A'); git('commit', '-q', '-m', message); };

async function withCli<T>(fn: () => Promise<T>): Promise<T> {
  process.env.MORI_GIT_READ = 'cli';
  try {
    return await fn();
  } finally {
    delete process.env.MORI_GIT_READ;
  }
}

/** 補助プロセスの答えが git コマンドの答えと一致することを確かめ、その答えを返す。 */
async function sameStatus() {
  const read = await gitRead('status', repo);
  expect(read).not.toBeNull();
  expect(read).toEqual(await withCli(() => getStatus(repo)));
  return read!;
}

/** 答えたあと、補助プロセスがファイルを手放すまで待つ。 */
const released = () => new Promise((resolve) => setTimeout(resolve, 300));

describe.runIf(process.platform === 'win32')('gitRead: git コマンドと同じ答えを返す', { timeout: 60_000 }, () => {
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-gitread-'));
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const setup = (name: string): void => {
    repo = path.join(root, name);
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt', '日本語 と空白.txt']) write(f, `${f}\n`);
    commit('init');
  };

  it('変更・追加・未追跡・日本語のパス', async () => {
    setup('changes');
    write('a.txt', 'changed\n');
    write('b.txt', 'staged\n');
    git('add', 'b.txt');
    write('b.txt', 'staged then changed\n');
    write('new/staged.txt', 'x\n');
    git('add', 'new');
    fs.rmSync(path.join(repo, 'c.txt'));
    write('日本語 と空白.txt', '変更\n');
    write('未追跡/深い/ファイル.txt', 'x\n');
    write('Z.txt', 'x\n');
    const { branch } = await sameStatus();
    expect(branch).toMatchObject({ branch: 'main', staged: 2, unstaged: 4, untracked: 2 });
  });

  it('インデックスからだけ消したファイルは、削除と未追跡の 2 件になる', async () => {
    setup('cached');
    git('rm', '-q', '--cached', 'a.txt');
    expect((await sameStatus()).files).toHaveLength(2);
  });

  it('競合と detached HEAD', async () => {
    setup('conflict');
    git('switch', '-q', '-c', 'other');
    write('a.txt', 'other\n');
    commit('other');
    git('switch', '-q', 'main');
    write('a.txt', 'main\n');
    commit('main');
    expect(() => git('merge', 'other')).toThrow();
    expect((await sameStatus()).branch.conflicted).toBe(1);
    git('merge', '--abort');
    git('switch', '-q', '--detach');
    expect((await sameStatus()).branch.branch).toBe('(detached)');
  });

  it('上流との差と、消えた上流', async () => {
    setup('upstream');
    const remote = path.join(root, 'upstream-remote.git');
    git('init', '-q', '--bare', remote);
    git('remote', 'add', 'origin', remote);
    git('switch', '-q', '-c', 'feat/x');
    git('push', '-q', '-u', 'origin', 'feat/x');
    write('a.txt', 'remote\n');
    commit('remote');
    git('push', '-q');
    git('reset', '-q', '--hard', 'HEAD~1');
    write('b.txt', 'local 1\n');
    commit('local 1');
    write('b.txt', 'local 2\n');
    commit('local 2');
    expect((await sameStatus()).branch).toMatchObject({ upstream: 'origin/feat/x', ahead: 2, behind: 1 });
    git('update-ref', '-d', 'refs/remotes/origin/feat/x');
    expect((await sameStatus()).branch).toMatchObject({ upstream: 'origin/feat/x', ahead: 0, behind: 0 });
    expect(await gitRead('remotes', repo)).toEqual(await withCli(() => listRemotes(repo)));
  });

  it('無視されたディレクトリーの中は「!」で戻しても無視のまま、入れ子のリポジトリーは 1 件', async () => {
    setup('ignore');
    write('files/.gitignore', '*\n!.gitignore\n!Templates/*\n');
    write('files/Templates/test.txt', 'x\n');
    write('files/other.txt', 'x\n');
    git('init', '-q', path.join(repo, 'nested'));
    write('nested/x.txt', 'x\n');
    const paths = (await sameStatus()).files.map((f) => f.path);
    expect(paths).toContain('files/.gitignore');
    expect(paths).not.toContain('files/Templates/test.txt');
  });

  it('改行だけの違いを変更と見なさない', async () => {
    setup('crlf');
    git('config', 'core.autocrlf', 'true');
    write('a.txt', 'a.txt\r\n');
    git('add', 'a.txt');
    fs.utimesSync(path.join(repo, 'a.txt'), new Date(), new Date(Date.now() + 5000));
    expect((await sameStatus()).files).toEqual([]);
  });

  it('タグを新しい順に返す', async () => {
    setup('tags');
    git('tag', 'light');
    git('tag', 'aaa');
    execFileSync('git', ['tag', '-a', '-m', 'x', 'v1/annotated'], { cwd: repo, windowsHide: true, env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
    const tags = await gitRead('tags', repo);
    expect(tags).toEqual(await withCli(() => listTags(repo)));
    expect(tags![0].name).toBe('v1/annotated');
    git('branch', 'light');
    expect(await gitRead('tags', repo)).toBeNull();
  });

  it('同じ答えになる保証がなければ null を返し、呼び出し側は git コマンドの答えを返す', async () => {
    setup('unsupported');
    git('mv', 'a.txt', 'renamed.txt');
    expect(await gitRead('status', repo)).toBeNull();
    expect((await getStatus(repo)).files).toMatchObject([{ path: 'renamed.txt', origPath: 'a.txt', staged: 'R' }]);
    git('reset', '-q', '--hard');

    write('.gitattributes', '*.bin filter=lfs\n');
    write('big.bin', 'x\n');
    commit('filter');
    write('big.bin', 'y\n');
    expect(await gitRead('status', repo)).toBeNull();
    git('reset', '-q', '--hard');

    git('remote', 'add', 'origin', 'gh:a/b');
    git('config', 'url.https://github.com/.insteadOf', 'gh:');
    expect(await gitRead('remotes', repo)).toBeNull();
    expect((await listRemotes(repo))[0].fetchUrl).toBe('https://github.com/a/b');

    expect(await gitRead('status', path.join(root, 'missing'))).toBeNull();
  });

  it('git add -N のファイルも git コマンドと同じ結果になる', async () => {
    setup('intent');
    write('n.txt', 'x\n');
    git('add', '-N', 'n.txt');
    write('m.txt', 'x\n');
    git('add', 'm.txt');
    write('m.txt', 'staged then changed\n');
    expect((await sameStatus()).files.map((f) => f.staged + f.unstaged)).toEqual(['AM', '.A']);
    fs.rmSync(path.join(repo, 'n.txt'));
    await sameStatus();
  });

  it('読んだ直後でも gc とリポジトリーの削除を妨げない', async () => {
    setup('locks');
    git('tag', 'v1');
    git('gc', '-q');
    await sameStatus();
    await gitRead('tags', repo);
    await released();
    write('a.txt', 'more\n');
    commit('more');
    git('gc', '-q', '--prune=now');
    expect(fs.readdirSync(path.join(repo, '.git/objects/pack')).filter((f) => f.endsWith('.pack'))).toHaveLength(1);
    await sameStatus();
    await released();
    fs.rmSync(repo, { recursive: true });
    expect(fs.existsSync(repo)).toBe(false);
  });
});

describe('helperEnv', () => {
  it('git 本体を PATH の先頭に置き、ホームを git が使う 1 つに揃える', () => {
    const env = helperEnv({ Path: 'C:\\shims', HOME: 'C:\\h', HOMEDRIVE: 'C:', HOMEPATH: '\\other', USERPROFILE: 'C:\\u', X: '1' }, 'C:\\Git');
    expect(env).toEqual({ PATH: `${path.join('C:\\Git', 'cmd')};C:\\shims`, HOME: 'C:\\h', USERPROFILE: 'C:\\h', HOMEDRIVE: 'C:', HOMEPATH: '\\h', X: '1' });
  });
});
