import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { api } from '../api';
import type { BranchOrigin } from '../branchSource';
import { useT } from '../i18n';
import type { BranchInfo } from '../types';
import NewBranchFields, { useNewBranch } from './NewBranchFields';

/** コミットかブランチから新しいブランチを作って切り替える (git switch -c)。失敗はここに出し、開いたままにする。 */
export default function CreateBranchModal({
  dir,
  branches,
  origin,
  onCreated,
  onClose,
}: {
  dir: string;
  branches: BranchInfo[];
  origin: BranchOrigin;
  onCreated: (name: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const form = useNewBranch(branches, origin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !form.ready) return;
    setBusy(true);
    setError('');
    try {
      await api.createBranch(dir, form.request);
      onCreated(form.request.name);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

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
          <DialogTitle>{t('git.createBranchTitle')}</DialogTitle>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={(e) => void submit(e)}>
          <NewBranchFields form={form} nameRef={nameRef} />
          {error && <div className="text-sm wrap-anywhere text-[var(--status-red)]">⚠ {error}</div>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy || !form.ready}>
              OK
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
