// 「ブランチを作成」「ワークツリーを作成」の作成元の候補と、「切り替え」の行き先を決める純関数。

import type { BranchInfo, LogEntry } from './types';

/** 右クリックした場所: 履歴のコミットか、ブランチ一覧 / リモート一覧の 1 行。 */
export type BranchOrigin = { commit: LogEntry } | { branch: BranchInfo };

export interface BranchOption {
  /** git に渡す値 (ブランチ名かコミットハッシュ) */
  value: string;
  label: string;
  /** 選ばれたときに新しいブランチ名の既定値になる名前。リモートブランチのときだけある */
  localName?: string;
  disabled?: boolean;
}

/** `origin/feat/x` → `feat/x`。リモート名に `/` は入らない前提 (server の deleteRemoteBranch と同じ)。 */
export function localNameOf(remoteBranch: string): string {
  return remoteBranch.slice(remoteBranch.indexOf('/') + 1);
}

/** 昇順の選択肢にする。 */
function toOptions(branches: BranchInfo[]): BranchOption[] {
  return branches
    .map((b) => ({ value: b.name, label: b.name, localName: b.remote ? localNameOf(b.name) : undefined }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// BranchInfo.hash は短縮、LogEntry.hash は全桁
const isAt = (b: BranchInfo, commit: LogEntry) => commit.hash.startsWith(b.hash);

/**
 * 作成元の候補 (区切り線で分けるグループの並び) と、最初に選んでおく値。
 * - リモートブランチの無いコミット: [ID] / ローカル / リモート
 * - リモートブランチが 1 つのコミット: ローカル / リモート
 * - リモートブランチが複数のコミット: [その場所のリモート] / ローカル / リモート
 * - 一覧の行: ローカル / リモート (その行を選んでおく)
 * - 場所の指定なし (＋ から開いたとき): ローカル / リモート (いまのブランチを選んでおく)
 */
export function sourceOptions(
  branches: BranchInfo[],
  origin?: BranchOrigin,
): { groups: BranchOption[][]; selected: string } {
  const all = [toOptions(branches.filter((b) => !b.remote)), toOptions(branches.filter((b) => b.remote))];
  if (!origin) return { groups: all, selected: branches.find((b) => b.current)?.name ?? '' };
  if ('branch' in origin) return { groups: all, selected: origin.branch.name };

  const { commit } = origin;
  const here = toOptions(branches.filter((b) => b.remote && isAt(b, commit)));
  if (here.length === 0) {
    const id = { value: commit.hash, label: `${commit.shortHash} ${commit.subject}` };
    return { groups: [[id], ...all], selected: commit.hash };
  }
  return { groups: here.length > 1 ? [here, ...all] : all, selected: here[0].value };
}

/**
 * 「切り替え」の行き先になるローカルブランチ (いまのブランチは除く)。
 * リモート一覧の行では、そのリモートブランチを追跡しているか、同じ名前のローカルブランチ。
 */
export function switchTargets(
  branches: BranchInfo[],
  origin: BranchOrigin,
  currentBranch: string | null,
): string[] {
  const matches = (b: BranchInfo) => {
    if ('commit' in origin) return isAt(b, origin.commit);
    const at = origin.branch;
    if (!at.remote) return b.name === at.name;
    return b.upstreamFullRef === `refs/remotes/${at.name}` || b.name === localNameOf(at.name);
  };
  return branches
    .filter((b) => !b.remote && b.name !== currentBranch && matches(b))
    .map((b) => b.name)
    .sort((a, b) => a.localeCompare(b));
}
