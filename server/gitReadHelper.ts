import {
  findSystemConfigPath,
  openRepository,
  type Config,
  type Repository,
  type Status,
} from 'es-git';
import type { BranchStatus, RemoteInfo, StatusFile, TagInfo } from './git.js';

/**
 * Git の読み取りだけを libgit2 (es-git) で行う補助プロセス。gitRead.ts が fork する。
 *
 * git コマンドと同じ答えを出せない条件では、近い答えを返さずに例外を投げる。親が git コマンドで
 * 読み直す。値の import は es-git だけにする (開発時は Node の型除去で .ts のまま起動されるので、
 * './x.js' を解決できない)。
 */

export type GitReadOp = 'status' | 'tags' | 'remotes';
export interface GitReadResults {
  status: { branch: BranchStatus; files: StatusFile[] };
  tags: TagInfo[];
  remotes: RemoteInfo[];
}
export interface GitReadRequest { id: number; op: GitReadOp; dir: string }
export type GitReadReply =
  | { ready: true; systemConfig: string | null }
  | { id: number; value: GitReadResults[GitReadOp] }
  | { id: number; error: string };

const HEADS = 'refs/heads/';
/** インデックスの拡張フラグ (gitformat-index) */
const INTENT_TO_ADD = 1 << 13;

function unsupported(reason: string): never {
  throw new Error(`unsupported: ${reason}`);
}

function configValues(config: Config, glob: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const entry of config.entries(glob)) {
    const values = out.get(entry.name) ?? [];
    values.push(entry.value ?? '');
    out.set(entry.name, values);
  }
  return out;
}

/** コミットの組に対する結果は変わらないので、ずっと使い回せる。 */
const aheadBehindCache = new Map<string, [number, number]>();

function countCommits(repo: Repository, from: string, hidden: string): number {
  const walk = repo.revwalk().push(from).hide(hidden);
  let count = 0;
  while (walk.next() !== null) count++;
  return count;
}

function aheadBehind(repo: Repository, local: string, upstream: string): [number, number] {
  if (local === upstream) return [0, 0];
  const key = `${local} ${upstream}`;
  let counts = aheadBehindCache.get(key);
  if (!counts) {
    counts = [countCommits(repo, local, upstream), countCommits(repo, upstream, local)];
    if (aheadBehindCache.size >= 1000) aheadBehindCache.clear();
    aheadBehindCache.set(key, counts);
  }
  return counts;
}

function readBranch(repo: Repository): BranchStatus {
  const branch: BranchStatus = {
    branch: '(detached)', upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
  };
  const ref = repo.findReference('HEAD')?.symbolicTarget();
  if (!ref) return branch;
  if (!ref.startsWith(HEADS)) unsupported('HEAD がブランチ以外を指している');
  branch.branch = ref.slice(HEADS.length);
  const head = repo.findReference(ref)?.target();
  if (!head) unsupported('コミットがまだ無い');

  const config = repo.config();
  const remote = config.findString(`branch.${branch.branch}.remote`);
  const merge = config.findString(`branch.${branch.branch}.merge`);
  if (!remote || !merge) return branch;
  if (!merge.startsWith(HEADS)) unsupported('上流がブランチではない');
  let upstreamRef = merge;
  if (remote !== '.') {
    // 上流が消えていても git は名前を出すので、参照ではなく設定から組み立てる
    if (config.findString(`remote.${remote}.fetch`) !== `+refs/heads/*:refs/remotes/${remote}/*`) {
      unsupported('標準と違う fetch の設定');
    }
    upstreamRef = `refs/remotes/${remote}/${merge.slice(HEADS.length)}`;
  }
  branch.upstream = upstreamRef.replace(/^refs\/(heads|remotes)\//, '');
  const upstream = repo.findReference(upstreamRef)?.target();
  if (upstream) [branch.ahead, branch.behind] = aheadBehind(repo, head, upstream);
  return branch;
}

const indexState = (s: Status): string =>
  s.indexNew ? 'A' : s.indexModified ? 'M' : s.indexDeleted ? 'D' : s.indexTypechange ? 'T' : '.';
const worktreeState = (s: Status): string =>
  s.wtModified ? 'M' : s.wtDeleted ? 'D' : s.wtTypechange ? 'T' : '.';

function readStatus(repo: Repository): GitReadResults['status'] {
  const config = repo.config();
  if (config.findString('core.sparsecheckout') === 'true') unsupported('sparse checkout');
  const branch = readBranch(repo);
  const changed: StatusFile[] = [];
  const conflicted: StatusFile[] = [];
  const untracked: StatusFile[] = [];

  // git は、無視されたディレクトリーの中を「!」で戻せない。libgit2 は戻してしまうことがある
  // (例: `*` と `!Templates/*`) ので、親のどれかが無視されていれば外す
  const ignoredDirs = new Map<string, boolean>();
  const insideIgnored = (file: string): boolean => {
    const slash = file.replace(/\/$/, '').lastIndexOf('/');
    if (slash < 0) return false;
    const parent = file.slice(0, slash);
    let ignored = ignoredDirs.get(parent);
    if (ignored === undefined) {
      ignored = insideIgnored(parent) || repo.isPathIgnored(`${parent}/`);
      ignoredDirs.set(parent, ignored);
    }
    return ignored;
  };

  let added = false;
  let deleted = false;
  for (const entry of repo.statuses({ includeIgnored: false, sortCaseSensitively: true })) {
    const file = entry.path();
    const s = entry.status();
    const base = { path: file, origPath: null };
    if (s.conflicted) {
      conflicted.push({ ...base, staged: 'U', unstaged: 'U', untracked: false, conflicted: true });
      continue;
    }
    let staged = indexState(s);
    let unstaged = worktreeState(s);
    // `git add -N` は libgit2 では「追加」になる。git は、ステージには無く作業ツリーで追加と答える
    if (staged === 'A' && ((repo.index().getByPath(file)?.flagsExtended ?? 0) & INTENT_TO_ADD)) {
      staged = '.';
      unstaged = s.wtDeleted ? 'D' : 'A';
    }
    if (staged !== '.' || unstaged !== '.') {
      // libgit2 は外部フィルター (Git LFS など) を実行しないので、変更の有無を正しく判定できない
      if (s.wtModified && (typeof repo.getAttr(file, 'filter') === 'string'
        || typeof repo.getAttr(file, 'working-tree-encoding') === 'string')) {
        unsupported('外部フィルターか文字コード変換の対象ファイル');
      }
      added ||= staged === 'A';
      deleted ||= staged === 'D';
      changed.push({ ...base, staged, unstaged, untracked: false, conflicted: false });
    }
    if (s.wtNew && !insideIgnored(file)) {
      untracked.push({ ...base, staged: '.', unstaged: '?', untracked: true, conflicted: false });
    }
  }
  // 名前の変更と見なす基準が git と揃う保証がない
  if (added && deleted) unsupported('ステージに追加と削除の両方がある');

  branch.staged = changed.filter((f) => f.staged !== '.').length;
  branch.unstaged = changed.filter((f) => f.unstaged !== '.').length;
  branch.conflicted = conflicted.length;
  branch.untracked = untracked.length;
  return { branch, files: [...changed, ...conflicted, ...untracked] };
}

function readTags(repo: Repository): TagInfo[] {
  const tags: (TagInfo & { date: number })[] = [];
  repo.tagForeach((oid, ref) => {
    const name = ref.replace(/^refs\/tags\//, '');
    const object = repo.getObject(oid);
    const commit = object.asCommit();
    const date = commit ? commit.committer().timestamp : repo.findTag(oid)?.tagger()?.timestamp ?? 0;
    // 画面ではツールチップにだけ出る。git は大きいリポジトリーで 7 桁より長くする
    tags.push({ name, hash: oid.slice(0, 7), date });
  });
  tags.sort((a, b) => b.date - a.date || (a.name < b.name ? -1 : 1));
  for (const { name } of tags) {
    // 同名のブランチがあると git は `tags/<name>` と表示する
    if (repo.findReference(HEADS + name) || repo.findReference(`refs/remotes/${name}`)) unsupported('ブランチと同名のタグ');
  }
  return tags.map(({ name, hash }) => ({ name, hash }));
}

function readRemotes(repo: Repository): RemoteInfo[] {
  const config = repo.config();
  if (configValues(config, '^url\\..*insteadof$').size > 0) unsupported('URL の書き換え設定');
  for (const values of configValues(config, '^remote\\..*\\.(push)?url$').values()) {
    if (values.length > 1) unsupported('URL が複数あるリモート');
  }
  return repo.remoteNames().sort().map((name) => {
    const remote = repo.getRemote(name);
    const fetchUrl = remote.url();
    return { name, fetchUrl, pushUrl: remote.pushUrl() ?? fetchUrl };
  });
}

async function read({ op, dir }: GitReadRequest): Promise<GitReadResults[GitReadOp]> {
  const repo = await openRepository(dir);
  if (repo.isBare()) unsupported('作業ツリーが無い');
  if (op === 'tags') return readTags(repo);
  if (op === 'remotes') return readRemotes(repo);
  if (repo.submodules().length > 0) unsupported('サブモジュール');
  return readStatus(repo);
}

const send = (reply: GitReadReply): void => { process.send?.(reply); };
/**
 * es-git には閉じる操作が無く、回収されるまで pack を開いたままにする。Windows ではその間、
 * `git gc` やリポジトリーの削除が失敗する (実測)。StatusEntry → Statuses → Repository のように
 * 参照が連なっていて 1 回の GC では 1 段しか外れないため、何度か回す。
 */
async function releaseRepositories(): Promise<void> {
  for (let i = 0; i < 5 && active === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    globalThis.gc?.();
  }
}

let active = 0;
process.on('message', async (request: GitReadRequest) => {
  active += 1;
  let reply: GitReadReply;
  try {
    reply = { id: request.id, value: await read(request) };
  } catch (err) {
    reply = { id: request.id, error: err instanceof Error ? err.message : String(err) };
  }
  send(reply);
  active -= 1;
  void releaseRepositories();
});
send({ ready: true, systemConfig: findSystemConfigPath() });
