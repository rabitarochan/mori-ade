import fs from 'node:fs';
import path from 'node:path';
import {
  openDefaultConfig,
  openRepository,
  type Commit,
  type Config,
  type IndexStage,
  type Repository,
  type Status,
} from 'es-git';
import type { BranchInfo, BranchStatus, RemoteInfo, StashEntry, StatusFile, TagInfo, TreeStatusEntry, WorktreeInfo } from './git.js';

/**
 * Git の読み取りだけを libgit2 (es-git) で行う補助プロセス。gitRead.ts が fork する。
 *
 * git コマンドと同じ答えを出せない条件では、近い答えを返さずに例外を投げる。親が git コマンドで
 * 読み直す。値の import は es-git と Node の標準だけにする (開発時は Node の型除去で .ts のまま起動されるので、
 * './x.js' を解決できない)。
 *
 * es-git は 0.8.0 に上げない: glibc の Linux 用のビルド済みファイルが、設定やリポジトリーを開くと異常終了する
 * (Ubuntu 24.04、Node 22 と 24 で実測。0.7.0 では起きない)。
 */

export interface GitReadResults {
  status: { branch: BranchStatus; files: StatusFile[] };
  tags: TagInfo[];
  remotes: RemoteInfo[];
  worktrees: WorktreeInfo[];
  branches: BranchInfo[];
  stashes: StashEntry[];
  tree: TreeStatusEntry[];
  files: string[];
  message: string;
  /** content が null = その版にファイルが無い */
  blob: { content: Uint8Array | null };
}
export type GitReadOp = keyof GitReadResults;
export interface GitReadRequest { id: number; op: GitReadOp; dir: string; args: string[] }
export type GitReadReply =
  | { ready: true; config: [name: string, value: string][] }
  | { id: number; value: GitReadResults[GitReadOp] }
  | { id: number; error: string };

const HEADS = 'refs/heads/';
/** インデックスの拡張フラグ (gitformat-index) */
const INTENT_TO_ADD = 1 << 13;

function unsupported(reason: string): never {
  throw new Error(`unsupported: ${reason}`);
}

/** es-git 0.7.0 の反復子は、型の上では for-of に渡せない。 */
function collect<T>(iterator: { next(): IteratorResult<T, void> }): T[] {
  const out: T[] = [];
  for (let item = iterator.next(); !item.done; item = iterator.next()) out.push(item.value);
  return out;
}

function configValues(config: Config, glob: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const entry of collect(config.entries(glob))) {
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

/** 上流の参照。消えていても git は名前を出すので、参照ではなく設定から組み立てる。 */
function upstreamOf(settings: Map<string, string[]>, branch: string): { remote: string; merge: string; ref: string } | null {
  const remote = settings.get(`branch.${branch}.remote`)?.at(-1);
  const merges = settings.get(`branch.${branch}.merge`);
  if (!remote || !merges) return null;
  const merge = merges[0];
  if (merges.length > 1 || !merge.startsWith(HEADS)) unsupported('上流が 1 つのブランチではない');
  if (remote === '.') return { remote, merge, ref: merge };
  const fetch = settings.get(`remote.${remote}.fetch`);
  if (fetch?.length !== 1 || fetch[0] !== `+refs/heads/*:refs/remotes/${remote}/*`) unsupported('標準と違う fetch の設定');
  return { remote, merge, ref: `refs/remotes/${remote}/${merge.slice(HEADS.length)}` };
}

const branchSettings = (repo: Repository) => configValues(repo.config(), '^(branch|remote)\\.');

const shorten = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, '');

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

  const tracked = upstreamOf(branchSettings(repo), branch.branch);
  if (!tracked) return branch;
  branch.upstream = shorten(tracked.ref);
  const upstream = repo.findReference(tracked.ref)?.target();
  if (upstream) [branch.ahead, branch.behind] = aheadBehind(repo, head, upstream);
  return branch;
}

const indexState = (s: Status): string =>
  s.indexNew ? 'A' : s.indexModified ? 'M' : s.indexDeleted ? 'D' : s.indexTypechange ? 'T' : '.';
const worktreeState = (s: Status): string =>
  s.wtModified ? 'M' : s.wtDeleted ? 'D' : s.wtTypechange ? 'T' : '.';

/** untracked / ignored のうち、末尾が `/` のものはディレクトリー。 */
function scanStatus(repo: Repository): { changed: StatusFile[]; conflicted: StatusFile[]; untracked: string[]; ignored: string[] } {
  if (repo.submodules().length > 0) unsupported('サブモジュール');
  if (repo.config().findString('core.sparsecheckout') === 'true') unsupported('sparse checkout');
  const changed: StatusFile[] = [];
  const conflicted: StatusFile[] = [];
  const untracked: string[] = [];
  const ignored: string[] = [];

  // git は、無視されたディレクトリーの中を「!」で戻せない。libgit2 は戻してしまうことがある
  // (例: `*` と `!Templates/*`) ので、親のどれかが無視されていれば無視とする
  const ignoredDirs = new Map<string, boolean>();
  const insideIgnored = (file: string): boolean => {
    const slash = file.replace(/\/$/, '').lastIndexOf('/');
    if (slash < 0) return false;
    const parent = file.slice(0, slash);
    let result = ignoredDirs.get(parent);
    if (result === undefined) {
      result = insideIgnored(parent) || repo.isPathIgnored(`${parent}/`);
      ignoredDirs.set(parent, result);
    }
    return result;
  };

  const entries = collect(repo.statuses().iter()).map((entry) => ({ file: entry.path(), s: entry.status() }));
  entries.sort((a, b) => (a.file < b.file ? -1 : 1));
  for (const { file, s } of entries) {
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
      changed.push({ ...base, staged, unstaged, untracked: false, conflicted: false });
    }
    // libgit2 は、ファイルがまだ無い入れ子のリポジトリーを「無視」と答える。git は未追跡とする
    const emptyRepo = s.ignored && file.endsWith('/') && !repo.isPathIgnored(file) && fs.existsSync(path.join(repo.workdir()!, file, '.git'));
    if (s.wtNew || s.ignored) ((s.wtNew || emptyRepo) && !insideIgnored(file) ? untracked : ignored).push(file);
  }
  // 名前の変更と見なす基準が git と揃う保証がない
  for (const side of ['staged', 'unstaged'] as const) {
    if (changed.some((f) => f[side] === 'A') && changed.some((f) => f[side] === 'D')) unsupported('追加と削除の両方がある');
  }
  return { changed, conflicted, untracked, ignored };
}

function readStatus(repo: Repository): GitReadResults['status'] {
  const branch = readBranch(repo);
  const { changed, conflicted, untracked } = scanStatus(repo);
  branch.staged = changed.filter((f) => f.staged !== '.').length;
  branch.unstaged = changed.filter((f) => f.unstaged !== '.').length;
  branch.conflicted = conflicted.length;
  branch.untracked = untracked.length;
  return {
    branch,
    files: [...changed, ...conflicted, ...untracked.map((file) => (
      { path: file, origPath: null, staged: '.', unstaged: '?', untracked: true, conflicted: false }
    ))],
  };
}

/** `a/b/c` の親を、上から順に `a/`、`a/b/` と返す。 */
function parents(file: string): string[] {
  const out: string[] = [];
  for (let i = file.indexOf('/'); i >= 0 && i < file.length - 1; i = file.indexOf('/', i + 1)) out.push(file.slice(0, i + 1));
  return out;
}

function hasFile(dir: string): boolean {
  return fs.readdirSync(dir, { withFileTypes: true }).some((e) => !e.isDirectory() || hasFile(path.join(dir, e.name)));
}

/** libgit2 は Windows と macOS で大文字小文字を区別せずに並べるので、git と同じ順に並べ直す。 */
const indexPaths = (repo: Repository): string[] => collect(repo.index().entries()).map((entry) => entry.path.toString('utf8')).sort();

/** `git status --ignored` と同じく、中身がすべて未追跡 (または無視) のディレクトリーは 1 件にまとめる。 */
function readTree(repo: Repository): TreeStatusEntry[] {
  if ((repo.config().findString('status.showuntrackedfiles') ?? 'normal') !== 'normal') unsupported('未追跡ファイルの表示の設定');
  const { changed, conflicted, untracked, ignored } = scanStatus(repo);
  const occupied = new Set(indexPaths(repo).flatMap(parents));
  // libgit2 は、この中にある無視されたファイルを答えない
  if ([...occupied].some((dir) => repo.isPathIgnored(dir))) unsupported('無視されたディレクトリーに追跡中のファイルがある');
  const collapse = (files: string[]) => [...new Set(files.map((file) => parents(file).find((dir) => !occupied.has(dir)) ?? file))].sort();
  const entry = (state: TreeStatusEntry['state']) => (file: string): TreeStatusEntry => (
    file.endsWith('/') ? { path: file.slice(0, -1), state, dir: true } : { path: file, state, dir: false }
  );

  const news = collapse(untracked).map(entry('new'));
  for (const file of untracked) for (const dir of parents(file)) occupied.add(dir);
  // git は、ファイルが 1 つも無いディレクトリーを出さない
  const visible = ignored.filter((file) => !file.endsWith('/') || hasFile(path.join(repo.workdir()!, file)));
  return [
    ...changed.map((f) => entry(f.staged === 'A' || f.unstaged === 'A' ? 'new' : 'modified')(f.path)),
    ...conflicted.map((f) => entry('modified')(f.path)),
    ...news,
    ...collapse(visible).map(entry('ignored')),
  ];
}

function findCommit(repo: Repository, rev: string): Commit {
  const oid = repo.revparseSingle(rev);
  if (repo.findReference(`refs/replace/${oid}`)) unsupported('置き換えられたコミット');
  return repo.getCommit(oid);
}

function readMessage(repo: Repository, hash: string): string {
  const message = findCommit(repo, hash).message();
  // ISO-2022-JP は UTF-8 としても読めてしまう。git は文字コードを変換して返す
  if (message.includes('\x1b')) unsupported('UTF-8 以外のコミットメッセージ');
  return `${message}\n`; // git log は末尾に改行を足す
}

const STAGES: Record<string, IndexStage> = { ':0': 'Normal', ':1': 'Ancestor', ':2': 'Ours', ':3': 'Theirs' };

function readBlob(repo: Repository, rev: string, file: string): GitReadResults['blob'] {
  if (file.includes('\\') || file.split('/').some((part) => part === '' || part === '.' || part === '..')) unsupported('特別な意味を持つパス');
  let oid: string | undefined;
  if (rev.startsWith(':')) {
    const entry = repo.index().getByPath(file, STAGES[rev]);
    // Windows と macOS では大文字小文字を区別せずに見つけてしまう
    if (entry && entry.path.toString('utf8') !== file) unsupported('大文字小文字だけ違うパス');
    oid = entry?.id;
  } else {
    const entry = findCommit(repo, rev).tree().getPath(file);
    if (entry && entry.type() !== 'Blob') unsupported('ファイルではないパス');
    oid = entry?.id();
  }
  return { content: oid === undefined ? null : repo.getObject(oid).peelToBlob().content() };
}

function readTags(repo: Repository): TagInfo[] {
  const tags: (TagInfo & { date: number })[] = [];
  repo.tagForeach((oid, ref) => {
    const name = ref.replace(/^refs\/tags\//, '');
    const object = repo.getObject(oid);
    const commit = object.asCommit();
    const date = commit ? commit.committer().timestamp : repo.findTag(oid)?.tagger()?.timestamp ?? 0;
    tags.push({ name, hash: oid, date });
    return true;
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
    return { name, fetchUrl, pushUrl: remote.pushurl() ?? fetchUrl };
  });
}

/** libgit2 の一覧にはメインと HEAD が含まれないので、git と同じファイルを読む。path は git と同じ `/` 区切り。 */
function readWorktrees(repo: Repository): (WorktreeInfo & { ref: string | null })[] {
  const gitDir = repo.path();
  const commonFile = path.join(gitDir, 'commondir');
  const common = fs.realpathSync.native(fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir);
  if (path.basename(common) !== '.git' || repo.config().findString('core.bare') === 'true') unsupported('メインの作業ツリーが標準の場所に無い');

  const readOne = (adminDir: string, dir: string, isMain: boolean) => {
    const head = fs.readFileSync(path.join(adminDir, 'HEAD'), 'utf8').trim();
    const ref = head.startsWith('ref: ') ? head.slice(5) : null;
    const oid = ref === null ? head : repo.findReference(ref)?.target();
    if (!oid) unsupported('コミットがまだ無い');
    return {
      path: dir.replaceAll(path.sep, '/'),
      head: oid.slice(0, 7),
      branch: ref?.replace(HEADS, '') ?? null,
      isMain,
      locked: !isMain && fs.existsSync(path.join(adminDir, 'locked')),
      ref,
    };
  };
  const linkedDir = path.join(common, 'worktrees');
  const linked = (fs.existsSync(linkedDir) ? fs.readdirSync(linkedDir) : []).map((name) => {
    const adminDir = path.join(linkedDir, name);
    return readOne(adminDir, path.dirname(path.resolve(adminDir, fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim())), false);
  });
  const ignoreCase = repo.config().findString('core.ignorecase') === 'true';
  const sortKey = (w: WorktreeInfo) => (ignoreCase ? w.path.toLowerCase() : w.path);
  linked.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
  return [readOne(common, path.dirname(common), true), ...linked];
}

function readBranches(repo: Repository): BranchInfo[] {
  const settings = branchSettings(repo);
  if ((repo.config().findString('push.default') ?? 'simple') !== 'simple'
    || [...settings.keys()].some((key) => /^remote\.pushdefault$|^branch\..*\.pushremote$|^remote\..*\.(push|mirror)$/.test(key))) {
    unsupported('push 先の設定');
  }
  const worktrees = readWorktrees(repo).filter((w) => w.ref !== null);
  const checkedOut = new Map(worktrees.map((w) => [w.ref, w.path]));
  if (checkedOut.size !== worktrees.length) unsupported('同じブランチを使う作業ツリーが複数ある');
  const current = repo.findReference('HEAD')?.symbolicTarget();

  const refs = collect(repo.branches()).map((b) => (b.type === 'Remote' ? 'refs/remotes/' : HEADS) + b.name);
  const known = new Set(refs);
  repo.tagForeach((_oid, ref) => known.add(ref) !== undefined);
  /** git は、短い名前がほかの参照とも読めるときだけ `heads/<name>` のように長くする */
  const shortName = (ref: string): string => {
    const name = shorten(ref);
    if ([`refs/tags/${name}`, HEADS + name, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`].some((r) => r !== ref && known.has(r))
      || repo.findReference(`refs/${name}`) || (/^[A-Z_]+$/.test(name) && repo.findReference(name))) {
      unsupported('短い名前がほかの参照と重なる');
    }
    return name;
  };

  return refs.sort((a, b) => (a < b ? -1 : 1)).flatMap((ref) => {
    const hash = repo.findReference(ref)?.target();
    if (!hash) return []; // refs/remotes/origin/HEAD などの別名
    const remote = !ref.startsWith(HEADS);
    const tracked = remote ? null : upstreamOf(settings, ref.slice(HEADS.length));
    const upstream = tracked && repo.findReference(tracked.ref)?.target();
    const [ahead, behind] = upstream ? aheadBehind(repo, hash, upstream) : tracked ? [null, null] : [0, 0];
    return [{
      name: shortName(ref),
      hash,
      current: ref === current,
      remote,
      worktreePath: checkedOut.get(ref) ?? null,
      upstream: tracked && shortName(tracked.ref),
      upstreamFullRef: tracked?.ref ?? null,
      upstreamRemote: tracked?.remote ?? null,
      upstreamRemoteRef: tracked?.merge ?? null,
      ahead,
      behind,
      upstreamGone: tracked !== null && !upstream,
      pushRemote: (!remote && settings.get(`branch.${ref.slice(HEADS.length)}.remote`)?.at(-1)) || null,
      // push.default=simple: 上流が同じ名前のブランチのときだけ push 先が決まる
      pushRef: tracked && tracked.remote !== '.' && tracked.merge === ref ? tracked.ref : null,
    }];
  });
}

function readStashes(repo: Repository): StashEntry[] {
  if (!repo.findReference('refs/stash')) return [];
  return collect(repo.reflog('refs/stash').iter()).map((entry, i) => ({
    ref: `stash@{${i}}`, message: repo.getCommit(entry.idNew()).summary() ?? '',
  }));
}

async function read({ op, dir, args }: GitReadRequest): Promise<GitReadResults[GitReadOp]> {
  const repo = await openRepository(dir);
  if (repo.isBare()) unsupported('作業ツリーが無い');
  if (op === 'tags') return readTags(repo);
  if (op === 'remotes') return readRemotes(repo);
  if (op === 'worktrees') return readWorktrees(repo).map(({ ref: _ref, ...w }) => ({ ...w, path: path.resolve(w.path) }));
  if (op === 'branches') return readBranches(repo);
  if (op === 'stashes') return readStashes(repo);
  if (op === 'message') return readMessage(repo, args[0]);
  if (op === 'blob') return readBlob(repo, args[0], args[1]);
  if (op === 'tree') return readTree(repo);
  if (op === 'files') return [...scanStatus(repo).untracked, ...indexPaths(repo)];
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
send({ ready: true, config: collect(openDefaultConfig().entries()).map((entry) => [entry.name, entry.value ?? '']) });
