import { useState, type Ref } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { sourceOptions, type BranchOrigin } from '../branchSource';
import { useT } from '../i18n';
import type { BranchInfo } from '../types';
import BranchSelect from './BranchSelect';

/** 新しいブランチの作成元・名前・追跡の入力。NewBranchFields で描き、request を API へ渡す。 */
export function useNewBranch(branches: BranchInfo[], origin?: BranchOrigin) {
  // null = まだ触っていない (既定値を使う)。一覧があとから届いても、既定値がそのまま追従する
  const [picked, setPicked] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [track, setTrack] = useState(true);

  const { groups, selected } = sourceOptions(branches, origin);
  const source = picked ?? selected;
  const option = groups.flat().find((o) => o.value === source);
  const isRemote = option?.localName !== undefined;
  const name = typed ?? option?.localName ?? '';
  const trimmed = name.trim();
  const duplicate = branches.some((b) => !b.remote && b.name === trimmed);

  return {
    groups,
    source,
    pickSource: (value: string) => {
      setPicked(value);
      // リモートブランチを選んだら、名前もそのブランチのものへ切り替える
      if (groups.flat().find((o) => o.value === value)?.localName !== undefined) setTyped(null);
    },
    name,
    setName: setTyped,
    track,
    setTrack,
    isRemote,
    duplicate,
    ready: trimmed !== '' && !duplicate,
    request: { name: trimmed, base: source || undefined, track: isRemote ? track : undefined },
  };
}

/** 作成元 / 新しいブランチ名 / 追跡。2 列のグリッドの行として並ぶ。 */
export default function NewBranchFields({
  form,
  nameRef,
}: {
  form: ReturnType<typeof useNewBranch>;
  nameRef: Ref<HTMLInputElement>;
}) {
  const t = useT();
  return (
    <>
      <div className="grid grid-cols-[130px_minmax(0,1fr)] items-center gap-3">
        <Label htmlFor="nb-source">{t('newBranch.sourceLabel')}</Label>
        <BranchSelect
          id="nb-source"
          groups={form.groups}
          value={form.source}
          onChange={form.pickSource}
          placeholder="HEAD"
        />
      </div>
      <div className="grid grid-cols-[130px_minmax(0,1fr)] items-center gap-3">
        <Label htmlFor="nb-name">{t('newBranch.nameLabel')}</Label>
        <Input
          id="nb-name"
          ref={nameRef}
          value={form.name}
          onChange={(e) => form.setName(e.target.value)}
          placeholder="feature/awesome"
          spellCheck={false}
          aria-invalid={form.duplicate}
        />
        {form.duplicate && (
          <div className="col-start-2 text-sm wrap-anywhere text-[var(--status-red)]">
            {t('newBranch.duplicate', { name: form.name.trim() })}
          </div>
        )}
        <label className="col-start-2 flex items-center gap-1.5 text-sm has-disabled:opacity-50">
          <input
            type="checkbox"
            checked={form.isRemote && form.track}
            disabled={!form.isRemote}
            onChange={(e) => form.setTrack(e.target.checked)}
          />
          {t('newBranch.track')}
        </label>
      </div>
    </>
  );
}
