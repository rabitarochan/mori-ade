import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getStatus, listBranches, listRemotes, listTags, listWorktrees, stashList } from './git.js';
import { gitRead, helperEnv, sameConfig } from './gitRead.js';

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

describe('gitRead: git コマンドと同じ答えを返す', { timeout: 60_000 }, () => {
  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mori-gitread-')));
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

  it.runIf(process.platform !== 'win32')('実行権限の変更・シンボリックリンク・大文字小文字だけ違う名前', async () => {
    setup('posix');
    fs.symlinkSync('a.txt', path.join(repo, 'link'));
    commit('link');
    fs.chmodSync(path.join(repo, 'a.txt'), 0o755);
    fs.rmSync(path.join(repo, 'link'));
    write('link', 'file\n');
    fs.symlinkSync('b.txt', path.join(repo, 'untracked-link'));
    write('B.TXT', 'x\n');
    await sameStatus();
  });

  it('作業ツリーの一覧: ロック・detached・フォルダーが消えたもの、どの作業ツリーから読んでも同じ', async () => {
    setup('worktrees');
    git('worktree', 'add', '-q', '-b', 'feat/b', '../wt-B 日本語');
    git('worktree', 'add', '-q', '--detach', '../wt-a');
    git('worktree', 'add', '-q', '-b', 'gone', '../wt-gone');
    git('worktree', 'lock', '../wt-a');
    git('pack-refs', '--all');
    fs.rmSync(path.join(root, 'wt-gone'), { recursive: true });
    for (const dir of [repo, path.join(root, 'wt-a')]) {
      const list = await gitRead('worktrees', dir);
      expect(list).toEqual(await withCli(() => listWorktrees(dir)));
      expect(list).toHaveLength(4);
      expect(await gitRead('branches', dir)).toEqual(await withCli(() => listBranches(dir)));
    }
    git('switch', '-q', '--orphan', 'empty');
    expect(await gitRead('worktrees', repo)).toBeNull();
  });

  it('ブランチの一覧: 上流との差・push 先・消えた上流・名前の重なり', async () => {
    setup('branches');
    const remote = path.join(root, 'branches-remote.git');
    git('init', '-q', '--bare', '-b', 'main', remote);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', '-u', 'origin', 'main');
    git('remote', 'set-head', 'origin', 'main');
    git('branch', '-q', '--track', 'local-upstream', 'main');
    git('branch', '-q', '--track', 'other-name', 'origin/main');
    git('switch', '-q', '-c', 'gone');
    git('push', '-q', '-u', 'origin', 'gone');
    git('update-ref', '-d', 'refs/remotes/origin/gone');
    git('config', 'branch.no-merge.remote', 'origin');
    git('branch', 'no-merge');
    git('switch', '-q', 'main');
    write('a.txt', 'ahead\n');
    commit('ahead');
    const same = async () => {
      const read = await gitRead('branches', repo);
      expect(read).not.toBeNull();
      expect(read).toEqual(await withCli(() => listBranches(repo)));
      return read!;
    };
    const list = await same();
    expect(list.find((b) => b.name === 'main')).toMatchObject({ current: true, ahead: 1, behind: 0, pushRef: 'refs/remotes/origin/main' });
    expect(list.find((b) => b.name === 'gone')).toMatchObject({ upstreamGone: true, ahead: null });
    git('switch', '-q', '--detach');
    await same();

    git('tag', 'main');
    expect(await gitRead('branches', repo)).toBeNull();
    git('tag', '-d', 'main');
    git('config', 'push.default', 'current');
    expect(await gitRead('branches', repo)).toBeNull();
  });

  it('スタッシュの一覧', async () => {
    setup('stash');
    expect(await gitRead('stashes', repo)).toEqual([]);
    for (const args of [[], ['-m', '日本語 の説明']]) {
      write('a.txt', `${args.length}\n`);
      git('stash', 'push', '-q', ...args);
    }
    const list = await gitRead('stashes', repo);
    expect(list).toEqual(await withCli(() => stashList(repo)));
    expect(list).toHaveLength(2);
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

describe('sameConfig', () => {
  it('読み取りに関わる設定だけを、順序によらず比べる', () => {
    const git: [string, string][] = [['core.autocrlf', 'true'], ['core.autocrlf', 'input'], ['credential.helper', 'osxkeychain']];
    expect(sameConfig(git, [['core.autocrlf', 'input'], ['core.autocrlf', 'true'], ['user.name', 'x']])).toBe(true);
    expect(sameConfig(git, [['core.autocrlf', 'input']])).toBe(false);
    expect(sameConfig([['includeif.hasconfig:remote.*.url:x.path', 'y']], [])).toBe(false);
  });
});

describe.runIf(process.platform === 'win32')('helperEnv', () => {
  it('git 本体を PATH の先頭に置き、ホームを git が使う 1 つに揃える', () => {
    const env = helperEnv({ Path: 'C:\\shims', HOME: 'C:\\h', HOMEDRIVE: 'C:', HOMEPATH: '\\other', USERPROFILE: 'C:\\u', X: '1' }, 'C:\\Git');
    expect(env).toEqual({ PATH: `${path.join('C:\\Git', 'cmd')};C:\\shims`, HOME: 'C:\\h', USERPROFILE: 'C:\\h', HOMEDRIVE: 'C:', HOMEPATH: '\\h', X: '1' });
  });
});
