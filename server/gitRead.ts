import { fork, type ChildProcess, type ForkOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv, envGet, selfNodeEnv } from './childEnv.js';
import type { GitReadOp, GitReadReply, GitReadRequest, GitReadResults } from './gitReadHelper.js';
import { gitRunner } from './gitRunner.js';
import { metrics } from './metrics/index.js';

/**
 * Git の読み取りのうち、繰り返し走るものと簡単に移せるものを、git を起動せずに常駐の補助プロセス (gitReadHelper.ts) で行う。
 *
 * なぜ必要か (2026-12-30 実測、Windows): `where.exe` でも起動に中央値 63ms、15〜20% の起動では
 * さらに約 850ms かかる。libgit2 なら同じ PC で `status` が 8ms で終わる。Linux と macOS でも同じ
 * 経路を使うが、git の起動が 3ms ほどで済む Linux では、大きいリポジトリーで git コマンドより遅いこともある (実測)。
 * サーバー本体や worker thread で読まないのは、es-git の `statuses()` が同期で、ネイティブ側が
 * 異常終了するとターミナルごと落ちるため。
 *
 * 答えられないときは必ず null を返し、呼び出し側が git コマンドで読む。
 */

const TIMEOUT_MS = 30_000;
const MAX_CRASHES = 3;

/** git の設定や場所を環境変数で変えているときは、libgit2 が同じ設定を読む保証がない。 */
const OVERRIDES = /^GIT_(CONFIG|DIR$|WORK_TREE$|INDEX_FILE$|COMMON_DIR$|OBJECT_DIRECTORY$|NAMESPACE$|CEILING_DIRECTORIES$)/i;

const hits = metrics.counter('git.read.hit');
const fallbacks = metrics.counter('git.read.fallback');

/** 読み取りの結果を左右する設定 */
const RELEVANT = /^(core|branch|remote|url|push|status|diff)\./;

/**
 * git が (リポジトリーの外で) 読む設定。libgit2 が読んだものと違えば補助プロセスを使わない。
 * システム設定の場所は git の配布元ごとに違い (Homebrew・Xcode・Scoop など)、libgit2 が別の
 * ファイルを見ていても、そのままでは気付けない。
 * shortcut: システム全体の gitattributes の場所は比べない。食い違いが報告されたら `git var GIT_ATTR_SYSTEM` で比べる
 */
async function gitConfig(): Promise<[string, string][]> {
  const result = await gitRunner.exec({
    cwd: path.parse(process.cwd()).root, args: ['config', '--list', '-z'], env: childEnv(), timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024,
  });
  if (result.code !== 0) throw new Error('git config --list failed');
  return result.stdout.toString('utf8').split('\0').filter(Boolean).map((entry) => {
    const i = entry.indexOf('\n');
    return i < 0 ? [entry, ''] : [entry.slice(0, i), entry.slice(i + 1)];
  });
}

export function sameConfig(git: [string, string][], libgit2: [string, string][]): boolean {
  // libgit2 はこの条件付き include を知らない
  if (git.some(([name]) => name.startsWith('includeif.hasconfig:'))) return false;
  const relevant = (entries: [string, string][]) => JSON.stringify(entries.filter(([name]) => RELEVANT.test(name)).map((e) => e.join('\n')).sort());
  return relevant(git) === relevant(libgit2);
}

/**
 * Windows での補助プロセスの環境変数。libgit2 が git と同じ設定ファイルを読むようにする。
 * - システム設定は PATH 上の git.exe の隣から探すので、Scoop などの中継ではなく本体を先頭に置く。
 *   見つからないと autocrlf が効かず、変更していないファイルまで変更ありになる (実測)
 * - 利用者の設定は HOME・HOMEDRIVE+HOMEPATH・USERPROFILE を全部見るので、git が使う 1 つに揃える
 */
export function helperEnv(env: Record<string, string>, gitRoot: string): Record<string, string> {
  const drive = envGet(env, 'HOMEDRIVE');
  const homePath = envGet(env, 'HOMEPATH');
  const joined = drive && homePath ? drive + homePath : '';
  const home = envGet(env, 'HOME') || (joined && fs.existsSync(joined) ? joined : envGet(env, 'USERPROFILE')) || '';
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^(PATH|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE)$/i.test(key)) out[key] = value;
  }
  return {
    ...out,
    PATH: `${path.join(gitRoot, 'cmd')};${envGet(env, 'PATH') ?? ''}`,
    HOME: home,
    USERPROFILE: home,
    // 消すだけだと、起動時に libuv が親プロセスの値を補う
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
  };
}

async function findGitRoot(): Promise<string | null> {
  const result = await gitRunner.exec({
    cwd: process.cwd(), args: ['--exec-path'], env: childEnv(), timeoutMs: 30_000, maxBytes: 64 * 1024,
  });
  if (result.code !== 0) return null;
  // <root>/<mingw64 など>/libexec/git-core
  const root = path.resolve(result.stdout.toString('utf8').trim(), '../../..');
  return fs.existsSync(path.join(root, 'cmd', 'git.exe')) ? root : null;
}

let helper: Promise<ChildProcess | null> | null = null;
let crashes = 0;
let nextId = 1;
const pending = new Map<number, (value: GitReadResults[GitReadOp] | null) => void>();

async function startHelper(): Promise<ChildProcess | null> {
  const env = childEnv();
  if (Object.keys(env).some((key) => OVERRIDES.test(key))) return null;
  const windows = process.platform === 'win32';
  const [root, config] = await Promise.all([windows ? findGitRoot() : null, gitConfig()]);
  if (windows && root === null) return null;

  const file = fileURLToPath(new URL(`./gitReadHelper${path.extname(import.meta.url)}`, import.meta.url));
  const child = fork(file, [], {
    env: selfNodeEnv(root === null ? env : helperEnv(env, root), process.execPath),
    execArgv: ['--expose-gc'],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true, // 型定義には無いが、fork はそのまま spawn に渡す
  } as ForkOptions);
  return new Promise((resolve) => {
    const gone = () => {
      if (child.exitCode === null) child.kill();
      if (helper === null) return;
      helper = null;
      crashes += 1;
      if (crashes === MAX_CRASHES) console.warn('[mori] Git の読み取り用プロセスを起動できないため、git コマンドだけを使います');
      for (const settle of [...pending.values()]) settle(null);
      resolve(null);
    };
    child.on('error', gone);
    child.on('exit', gone);
    child.on('message', (reply: GitReadReply) => {
      if ('ready' in reply) {
        if (!sameConfig(config, reply.config)) {
          console.warn('[mori] libgit2 が git と同じ設定を読めないため、git コマンドだけを使います');
          crashes = MAX_CRASHES; // 何度起動しても同じなので、もう試さない
          gone();
          return;
        }
        // 待機中の補助プロセスで、サーバーの終了を引き止めない (親が消えれば IPC が切れて終わる)
        child.unref();
        child.channel?.unref();
        resolve(child);
        return;
      }
      pending.get(reply.id)?.('value' in reply ? reply.value : null);
    });
  });
}

/** 補助プロセスで読む。読めない・git と同じ答えになる保証がないときは null。 */
export async function gitRead<Op extends GitReadOp>(op: Op, dir: string, ...args: string[]): Promise<GitReadResults[Op] | null> {
  if (process.env.MORI_GIT_READ === 'cli' || crashes >= MAX_CRASHES) return null;
  helper ??= startHelper().catch(() => {
    crashes += 1;
    helper = null;
    return null;
  });
  const child = await helper;
  if (child === null || !child.connected) return null;
  const id = nextId++;
  const value = await new Promise<GitReadResults[GitReadOp] | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill(); // 同期処理の中で止まっているので、待っても戻らない
      settle(null);
    }, TIMEOUT_MS);
    const settle = (result: GitReadResults[GitReadOp] | null) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(result);
    };
    pending.set(id, settle);
    child.send({ id, op, dir, args } satisfies GitReadRequest, (err) => { if (err) settle(null); });
  });
  (value === null ? fallbacks : hits).add();
  return value as GitReadResults[Op] | null;
}
