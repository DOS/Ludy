// SPDX-License-Identifier: AGPL-3.0-only
// Todoist-style P1-P4 circular checkbox for personal to-dos (Wave 14C Slice 2, #6950).
// Uses semantic @ludy/ui color tokens and maintains 44px mobile touch targets (WCAG 2.2 AA).
import type { TodoPriority } from '@ludy/kernel-contract';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';

const CIRCLE_RING: Record<TodoPriority, { unchecked: string; checked: string }> = {
  1: {
    unchecked: 'border-destructive bg-destructive/10 text-destructive hover:bg-destructive/20',
    checked: 'border-destructive bg-destructive text-destructive-foreground',
  },
  2: {
    unchecked: 'border-warning bg-warning/10 text-warning hover:bg-warning/20',
    checked: 'border-warning bg-warning text-primary-foreground',
  },
  3: {
    unchecked: 'border-label-blue bg-label-blue/10 text-label-blue hover:bg-label-blue/20',
    checked: 'border-label-blue bg-label-blue text-primary-foreground',
  },
  4: {
    unchecked: 'border-muted-foreground/50 bg-transparent text-muted-foreground hover:border-primary hover:bg-primary/10',
    checked: 'border-primary bg-primary text-primary-foreground',
  },
};

export interface TodoPriorityCheckboxProps {
  priority: TodoPriority;
  checked: boolean;
  disabled?: boolean | undefined;
  ariaLabel: string;
  onCheckedChange: (checked: boolean) => void;
}

export function TodoPriorityCheckbox({
  priority,
  checked,
  disabled = false,
  ariaLabel,
  onCheckedChange,
}: TodoPriorityCheckboxProps) {
  const palette = CIRCLE_RING[priority];
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-testid="todo-priority-checkbox"
      data-priority={String(priority)}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'group/chk inline-flex shrink-0 items-center justify-center rounded-full focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
        'size-11 -m-2.5 md:m-0 md:size-6',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'flex size-[18px] items-center justify-center rounded-full border-2 transition-[color,background-color,border-color,scale,transform] duration-(--dur-fast) ease-(--ease-out-expo) motion-safe:group-active/chk:scale-90 motion-reduce:transition-none',
          checked && 'motion-safe:animate-[ludy-check-pop_var(--dur-med)_var(--ease-out-expo)_both]',
          checked ? palette.checked : palette.unchecked,
        )}
      >
        <ProjectIcon
          name="check"
          className={cn(
            'size-3 motion-safe:transition-[opacity,scale,transform] motion-safe:duration-(--dur-fast) motion-safe:ease-(--ease-out-expo) motion-reduce:transition-none',
            '[&_path]:[stroke-dasharray:24] motion-safe:[&_path]:transition-[stroke-dashoffset] motion-safe:[&_path]:duration-(--dur-med) motion-safe:[&_path]:ease-(--ease-out-expo) motion-reduce:[&_path]:transition-none motion-reduce:[&_path]:[stroke-dashoffset:0]',
            checked
              ? 'opacity-100 scale-100 [&_path]:[stroke-dashoffset:0]'
              : 'opacity-0 scale-90 [&_path]:[stroke-dashoffset:24] group-hover/chk:opacity-60 group-hover/chk:scale-100 group-hover/chk:[&_path]:[stroke-dashoffset:0]',
          )}
        />
      </span>
    </button>
  );
}
