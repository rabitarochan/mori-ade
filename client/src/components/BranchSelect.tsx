import { Fragment, useEffect, useState, type KeyboardEvent } from 'react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { BranchOption } from '../branchSource';
import { useT } from '../i18n';

/** 絞り込みのできるブランチ選択。グループのあいだに区切り線を引く。長い名前は、ボタンでは省略し、一覧では折り返して全部見せる。 */
export default function BranchSelect({
  id,
  groups,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  groups: BranchOption[][];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const options = groups.flatMap((group, i) => group.map((option) => ({ ...option, group: i })));
  const q = query.trim().toLowerCase();
  const items = options.filter((o) => o.label.toLowerCase().includes(q));
  const label = options.find((o) => o.value === value)?.label ?? value;

  useEffect(() => {
    if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, query, id]);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setQuery('');
    setActive(Math.max(0, options.findIndex((o) => o.value === value)));
  };

  const pick = (o: BranchOption | undefined) => {
    if (!o || o.disabled) return;
    onChange(o.value);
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
        <Button id={id} variant="outline" className="w-full min-w-0 justify-between px-3 font-normal" title={label}>
          <span className="truncate">{label || placeholder}</span>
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
        <div id={`${id}-list`} role="listbox" className="mt-1 max-h-60 overflow-y-auto">
          {items.map((o, i) => (
            <Fragment key={`${o.group}:${o.value}`}>
              {i > 0 && o.group !== items[i - 1].group && <div role="separator" className="bg-border my-1 h-px" />}
              <div
                id={`${id}-${i}`}
                role="option"
                aria-selected={o.value === value}
                aria-disabled={o.disabled}
                className={cn(
                  'cursor-default rounded-sm px-2 py-1.5 text-sm wrap-anywhere',
                  i === active && 'bg-accent text-accent-foreground',
                  o.value === value && 'font-semibold',
                  o.disabled && 'opacity-50',
                )}
                onClick={() => pick(o)}
                onMouseMove={() => setActive(i)}
              >
                {o.label}
              </div>
            </Fragment>
          ))}
        </div>
        {items.length === 0 && (
          <div className="text-muted-foreground py-4 text-center text-sm">{t('addWorktree.noMatchingBranches')}</div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
