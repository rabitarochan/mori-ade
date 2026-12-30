import { describe, expect, it } from 'vitest';
import { localNameOf, sourceOptions, switchTargets } from './branchSource';
import type { BranchInfo, LogEntry } from './types';

const branch = (name: string, hash: string, extra: Partial<BranchInfo> = {}): BranchInfo =>
  ({ name, hash: hash.padEnd(40, '0'), remote: false, current: false, worktreePath: null, upstreamFullRef: null, ...extra }) as BranchInfo;
const remote = (name: string, hash: string) => branch(name, hash, { remote: true });
const commit = (hash: string): LogEntry =>
  ({ hash: hash.padEnd(40, '0'), shortHash: hash, subject: 'subject' }) as LogEntry;

const branches = [
  branch('main', 'aaaaaaa', { current: true }),
  branch('feat/b', 'bbbbbbb', { upstreamFullRef: 'refs/remotes/origin/feat/a' }),
  branch('dev', 'aaaaaaa'),
  remote('origin/main', 'aaaaaaa'),
  remote('origin/feat/a', 'ccccccc'),
  remote('origin/dev', 'ccccccc'),
];
const labels = (groups: { label: string }[][]) => groups.map((g) => g.map((o) => o.label));
const LOCALS = ['dev', 'feat/b', 'main'];
const REMOTES = ['origin/dev', 'origin/feat/a', 'origin/main'];

describe('sourceOptions', () => {
  it('リモートブランチの無いコミットは、ID / ローカル / リモートで、ID を選ぶ', () => {
    const { groups, selected } = sourceOptions(branches, { commit: commit('bbbbbbb') });
    expect(labels(groups)).toEqual([['bbbbbbb subject'], LOCALS, REMOTES]);
    expect(selected).toBe('bbbbbbb'.padEnd(40, '0'));
  });

  it('リモートブランチが 1 つのコミットは、ローカル / リモートで、それを選ぶ', () => {
    const { groups, selected } = sourceOptions(branches, { commit: commit('aaaaaaa') });
    expect(labels(groups)).toEqual([LOCALS, REMOTES]);
    expect(selected).toBe('origin/main');
  });

  it('リモートブランチが複数のコミットは、その場所のリモートを先頭に足し、昇順の先頭を選ぶ', () => {
    const { groups, selected } = sourceOptions(branches, { commit: commit('ccccccc') });
    expect(labels(groups)).toEqual([['origin/dev', 'origin/feat/a'], LOCALS, REMOTES]);
    expect(selected).toBe('origin/dev');
  });

  it('一覧の行はその行を、指定なしはいまのブランチを選ぶ', () => {
    expect(sourceOptions(branches, { branch: branches[4] })).toMatchObject({ selected: 'origin/feat/a' });
    expect(labels(sourceOptions(branches, { branch: branches[4] }).groups)).toEqual([LOCALS, REMOTES]);
    expect(sourceOptions(branches).selected).toBe('main');
  });

  it('新しいブランチ名の既定値は、リモートブランチにだけある', () => {
    const all = sourceOptions(branches).groups.flat();
    expect(all.find((o) => o.value === 'origin/feat/a')?.localName).toBe('feat/a');
    expect(all.find((o) => o.value === 'dev')?.localName).toBeUndefined();
    expect(localNameOf('origin/feat/ISSUE-1')).toBe('feat/ISSUE-1');
  });
});

describe('switchTargets', () => {
  it('コミットにあるローカルブランチから、いまのブランチを除く', () => {
    expect(switchTargets(branches, { commit: commit('aaaaaaa') }, 'main')).toEqual(['dev']);
    expect(switchTargets(branches, { commit: commit('aaaaaaa') }, null)).toEqual(['dev', 'main']);
    expect(switchTargets(branches, { commit: commit('ccccccc') }, 'main')).toEqual([]);
  });

  it('リモートの行は、追跡しているか同じ名前のローカルブランチ', () => {
    expect(switchTargets(branches, { branch: branches[4] }, 'main')).toEqual(['feat/b']);
    expect(switchTargets(branches, { branch: branches[5] }, 'main')).toEqual(['dev']);
    expect(switchTargets(branches, { branch: branches[3] }, 'main')).toEqual([]);
  });

  it('ローカルの行は、いまのブランチでなければそれ自身', () => {
    expect(switchTargets(branches, { branch: branches[2] }, 'main')).toEqual(['dev']);
    expect(switchTargets(branches, { branch: branches[0] }, 'main')).toEqual([]);
  });
});
