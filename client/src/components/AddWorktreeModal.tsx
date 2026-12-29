import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { api } from '../api';
import type { BranchOrigin } from '../branchSource';
import { useT } from '../i18n';
import { useDeck } from '../store';
import type { ActiveRepo, BranchInfo } from '../types';
import BranchSelect from './BranchSelect';
import NewBranchFields, { useNewBranch } from './NewBranchFields';

const NO_BRANCHES: BranchInfo[] = [];

export default function AddWorktreeModal({
  repo,
  origin,
  initialBranches = NO_BRANCHES,
  onCreated,
  onClose,
}: {
  repo: ActiveRepo;
  /** 作成元として選んでおくコミットかブランチ。省略時はいまのブランチ */
  origin?: BranchOrigin;
  /** 呼び出し側が持っている一覧。取り直すまでのあいだ使う */
  initialBranches?: BranchInfo[];
  onCreated?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const refresh = useDeck((s) => s.refresh);
  const [branches, setBranches] = useState(initialBranches);
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const form = useNewBranch(branches, origin);
  const [pickedExisting, setPickedExisting] = useState<string | null>(null);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .branches(repo.id)
      .then(setBranches)
      .catch((e: Error) => setError(e.message));
  }, [repo.id]);

  const locals = branches.filter((b) => !b.remote).sort((a, b) => a.name.localeCompare(b.name));
  const free = locals.filter((b) => !b.worktreePath);
  const originName = origin && 'branch' in origin ? origin.branch.name : undefined;
  const existing = pickedExisting ?? (free.find((b) => b.name === originName) ?? free[0])?.name ?? '';
  const ready = mode === 'new' ? form.ready : existing !== '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      const { name, base, track } = form.request;
      await api.addWorktree(repo.id, {
        ...(mode === 'new' ? { newBranch: name, base, track } : { branch: existing }),
        path: path.trim() || undefined,
      });
      await refresh();
      onCreated?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const tab = (value: typeof mode, label: string) => (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={mode === value}
      className={cn(
        'flex cursor-default items-center justify-center rounded-sm text-sm outline-none select-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        mode === value
          ? 'bg-card text-foreground font-medium shadow-sm dark:bg-input'
          : 'text-muted-foreground hover:text-foreground',
      )}
      onClick={() => setMode(value)}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        setMode(value);
      }}
    >
      {label}
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          nameRef.current?.focus();
          nameRef.current?.select();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('addWorktree.title', { name: repo.name })}</DialogTitle>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={(e) => void submit(e)}>
          <div className="bg-muted dark:bg-transparent grid h-9 grid-cols-2 gap-1 rounded-md border border-border p-1" role="tablist">
            {tab('new', t('addWorktree.newBranchOption'))}
            {tab('existing', t('addWorktree.existingBranchOption'))}
          </div>
          {mode === 'new' ? (
            <NewBranchFields form={form} nameRef={nameRef} />
          ) : (
            <div className="grid grid-cols-[130px_minmax(0,1fr)] items-center gap-3">
              <Label htmlFor="wt-branch">{t('addWorktree.branchLabel')}</Label>
              <BranchSelect
                id="wt-branch"
                groups={[
                  locals.map((b) => ({
                    value: b.name,
                    label: b.worktreePath ? b.name + t('addWorktree.inUseSuffix') : b.name,
                    disabled: !!b.worktreePath,
                  })),
                ]}
                value={existing}
                onChange={setPickedExisting}
              />
            </div>
          )}
          <div className="grid grid-cols-[130px_minmax(0,1fr)] items-center gap-3">
            <Label htmlFor="wt-path">{t('addWorktree.pathLabel')}</Label>
            <Input
              id="wt-path"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder={t('addWorktree.pathPlaceholder', { name: repo.name })}
            />
          </div>
          {error && <div className="text-sm wrap-anywhere text-[var(--status-red)]">⚠ {error}</div>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy || !ready}>
              {busy ? t('addWorktree.creating') : t('git.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
