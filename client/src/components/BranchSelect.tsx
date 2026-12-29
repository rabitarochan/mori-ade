import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useT } from '../i18n';
import type { BranchInfo } from '../types';

/** 絞り込みのできるブランチ選択。長い名前は、ボタンでは省略し、一覧では折り返して全部見せる。 */
export default function BranchSelect({
  id,
  branches,
  value,
  onChange,
  placeholder,
  disableInUse = false,
}: {
  id: string;
  branches: BranchInfo[];
  value: string;
  onChange: (name: string) => void;
  placeholder?: string;
  /** 他の worktree で使用中のブランチを選べなくする */
  disableInUse?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, query]);

  useEffect(() => {
    if (open) listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, active, items]);

  const unavailable = (b: BranchInfo) => disableInUse && !!b.worktreePath;

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setQuery('');
    setActive(Math.max(0, branches.findIndex((b) => b.name === value)));
  };

  const pick = (b: BranchInfo | undefined) => {
    if (!b || unavailable(b)) return;
    onChange(b.name);
    setOpen(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length === 0) return;
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + delta + items.length) % items.length);
    } else if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return; // IME confirm
      e.preventDefault();
      pick(items[active]);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={changeOpen}>
      <Popover.Trigger asChild>
        <Button id={id} variant="outline" className="w-full min-w-0 justify-between px-3 font-normal" title={value}>
          <span className="truncate">{value || placeholder}</span>
          <span className="codicon codicon-chevron-down shrink-0" />
        </Button>
      </Popover.Trigger>
      {/* Portal へ出さない: モーダルの Dialog は、自分の外側のホイールスクロールを止める */}
      <Popover.Content
        align="start"
        sideOffset={4}
        className="bg-popover text-popover-foreground z-10 w-(--radix-popover-trigger-width) rounded-md border border-border p-1 shadow-md outline-none"
      >
        <Input
          role="combobox"
          aria-expanded
          aria-controls={`${id}-list`}
          aria-activedescendant={items[active] ? `${id}-${active}` : undefined}
          aria-label={t('addWorktree.filterBranches')}
          placeholder={t('addWorktree.filterBranches')}
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        <div id={`${id}-list`} ref={listRef} role="listbox" className="mt-1 max-h-60 overflow-y-auto">
          {items.map((b, i) => (
            <div
              key={`${b.remote}:${b.name}`}
              id={`${id}-${i}`}
              role="option"
              aria-selected={b.name === value}
              aria-disabled={unavailable(b)}
              className={cn(
                'cursor-default rounded-sm px-2 py-1.5 text-sm wrap-anywhere',
                i === active && 'bg-accent text-accent-foreground',
                b.name === value && 'font-semibold',
                unavailable(b) && 'opacity-50',
              )}
              onClick={() => pick(b)}
              onMouseMove={() => setActive(i)}
            >
              {b.name}
              {unavailable(b) && t('addWorktree.inUseSuffix')}
            </div>
          ))}
        </div>
        {items.length === 0 && (
          <div className="text-muted-foreground py-4 text-center text-sm">{t('addWorktree.noMatchingBranches')}</div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
