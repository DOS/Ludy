// SPDX-License-Identifier: AGPL-3.0-only
// Wave 16C Slice 3 (#8048, #8045): keyboard-first navigation matcher, inline Priority & Due Date
// popovers, and Keyboard Shortcuts dialog SSR checks.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  matchMyWorkKeyboardShortcut,
  type MyWorkKeyboardEventLike,
} from '../src/lib/my-work-keyboard.ts';
import {
  MyWorkInlineDueMenu,
  MyWorkInlineDuePopover,
  MyWorkInlinePriorityMenu,
  MyWorkInlinePriorityPopover,
} from '../src/components/my-work/my-work-inline-popovers.tsx';
import {
  MyWorkShortcutsDialog,
  MyWorkShortcutsLegend,
} from '../src/components/my-work/my-work-shortcuts-dialog.tsx';

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

interface MockTarget {
  tagName: string;
  isContentEditable?: boolean | undefined;
  closest?: ((selector: string) => object | null) | undefined;
}

function makeKeyEvent(
  key: string,
  overrides: Omit<Partial<MyWorkKeyboardEventLike>, 'target'> & { target?: MockTarget | null | undefined } = {},
): MyWorkKeyboardEventLike {
  const target: EventTarget | null =
    overrides.target === undefined
      ? ({ tagName: 'DIV', closest: () => null } as unknown as EventTarget)
      : ((overrides.target ?? null) as unknown as EventTarget | null);
  return {
    key,
    altKey: overrides.altKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    metaKey: overrides.metaKey ?? false,
    shiftKey: overrides.shiftKey ?? false,
    repeat: overrides.repeat ?? false,
    target,
  };
}

describe('matchMyWorkKeyboardShortcut', () => {
  it('matches all My Work keyboard-first shortcuts', () => {
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j'))).toBe('next');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('k'))).toBe('previous');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('Enter'))).toBe('open');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('e'))).toBe('open');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('x'))).toBe('toggleComplete');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('1'))).toBe('priority1');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('2'))).toBe('priority2');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('3'))).toBe('priority3');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('4'))).toBe('priority4');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('c'))).toBe('quickAdd');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('n'))).toBe('quickAdd');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('/'))).toBe('search');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('d'))).toBe('toggleDisplay');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('v'))).toBe('toggleLayout');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('s'))).toBe('toggleSplitCalendar');
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('?', { shiftKey: true }))).toBe('toggleShortcuts');
  });

  it('ignores shell shortcuts and unknown keys', () => {
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('['))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('q', { altKey: true }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('z'))).toBeNull();
  });

  it('guards against inputs, textareas, selects, and contenteditable targets', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { target: { tagName } }))).toBeNull();
      expect(matchMyWorkKeyboardShortcut(makeKeyEvent('?', { shiftKey: true, target: { tagName } }))).toBeNull();
    }
    expect(
      matchMyWorkKeyboardShortcut(makeKeyEvent('x', { target: { tagName: 'DIV', isContentEditable: true } })),
    ).toBeNull();
    expect(
      matchMyWorkKeyboardShortcut(
        makeKeyEvent('c', {
          target: {
            tagName: 'SPAN',
            closest: (selector: string) => (selector === '[contenteditable="true"]' ? {} : null),
          },
        }),
      ),
    ).toBeNull();
  });

  it('guards against dialogs unless closing the shortcuts dialog with ?', () => {
    const insideDialog: MockTarget = {
      tagName: 'DIV',
      closest: (selector: string) => (selector === '[role="dialog"]' ? {} : null),
    };
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { target: insideDialog }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('?', { shiftKey: true, target: insideDialog }))).toBeNull();
    expect(
      matchMyWorkKeyboardShortcut(makeKeyEvent('?', { shiftKey: true, target: insideDialog }), {
        shortcutsDialogOpen: true,
      }),
    ).toBe('toggleShortcuts');
  });

  it('guards against modifier keys, repeated events, and Enter on buttons/links', () => {
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { ctrlKey: true }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { metaKey: true }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { altKey: true }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { shiftKey: true }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('j', { repeat: true }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('Enter', { target: { tagName: 'BUTTON' } }))).toBeNull();
    expect(matchMyWorkKeyboardShortcut(makeKeyEvent('Enter', { target: { tagName: 'A' } }))).toBeNull();
  });
});

describe('MyWork inline popovers & shortcuts dialog SSR', () => {
  it('renders inline priority trigger preserving todo-priority-badge for P1-P3 and menu options P1-P4', () => {
    const triggerVi = renderWithIntl(
      'vi',
      <MyWorkInlinePriorityPopover
        todoId="todo-1"
        todoTitle="Nộp tờ khai"
        priority={1}
        editable={true}
        pending={false}
        onSelectPriority={() => {}}
      />,
    );
    expect(triggerVi).toContain('data-testid="todo-inline-priority-trigger-todo-1"');
    expect(triggerVi).toContain('data-testid="todo-priority-badge"');
    expect(triggerVi).toContain('P1');

    const p4ReadOnly = renderWithIntl(
      'vi',
      <MyWorkInlinePriorityPopover
        todoId="todo-2"
        todoTitle="Việc thường"
        priority={4}
        editable={false}
        pending={false}
        onSelectPriority={() => {}}
      />,
    );
    expect(p4ReadOnly).toBe('');

    const menuVi = renderWithIntl(
      'vi',
      <MyWorkInlinePriorityMenu currentPriority={2} pending={false} onSelectPriority={() => {}} />,
    );
    expect(menuVi).toContain('data-testid="todo-inline-priority-popover"');
    expect(menuVi).toContain('data-testid="todo-inline-priority-option-1"');
    expect(menuVi).toContain('data-testid="todo-inline-priority-option-4"');
    expect(menuVi).toContain('Mức ưu tiên');
  });

  it('renders inline due date trigger and presets including Clear date when dueOn is set', () => {
    const triggerHtml = renderWithIntl(
      'vi',
      <MyWorkInlineDuePopover
        todoTitle="Gửi báo giá"
        dueOn="2026-12-11"
        today="2026-12-11"
        tomorrow="2026-12-12"
        thisWeekend="2026-12-12"
        nextMonday="2026-12-14"
        locale="vi"
        open={false}
        onOpenChange={() => {}}
        pending={false}
        onSelectDueOn={() => {}}
      />,
    );
    expect(triggerHtml).toContain('data-testid="todo-inline-due-trigger"');

    const menuVi = renderWithIntl(
      'vi',
      <MyWorkInlineDueMenu
        todoTitle="Gửi báo giá"
        dueOn="2026-12-11"
        today="2026-12-11"
        tomorrow="2026-12-12"
        thisWeekend="2026-12-12"
        nextMonday="2026-12-14"
        locale="vi"
        pending={false}
        onSelectDueOn={() => {}}
        onClose={() => {}}
      />,
    );
    expect(menuVi).toContain('data-testid="todo-inline-due-popover"');
    expect(menuVi).toContain('data-testid="todo-inline-due-today"');
    expect(menuVi).toContain('data-testid="todo-inline-due-tomorrow"');
    expect(menuVi).toContain('data-testid="todo-inline-due-weekend"');
    expect(menuVi).toContain('data-testid="todo-inline-due-next-monday"');
    expect(menuVi).toContain('data-testid="todo-inline-due-clear"');
    expect(menuVi).toContain('Xóa ngày');

    const menuNoDue = renderWithIntl(
      'en',
      <MyWorkInlineDueMenu
        todoTitle="Send quote"
        dueOn={null}
        today="2026-12-11"
        tomorrow="2026-12-12"
        thisWeekend="2026-12-12"
        nextMonday="2026-12-14"
        locale="en"
        pending={false}
        onSelectDueOn={() => {}}
        onClose={() => {}}
      />,
    );
    expect(menuNoDue).not.toContain('data-testid="todo-inline-due-clear"');
    expect(menuNoDue).toContain('Today');
  });

  it('renders keyboard shortcuts legend and dialog wrapper in VI and EN', () => {
    const legendVi = renderWithIntl('vi', <MyWorkShortcutsLegend />);
    expect(legendVi).toContain('data-testid="my-work-shortcuts-legend"');
    expect(legendVi).toContain('Chọn dòng tiếp theo');
    expect(legendVi).toContain('Đặt ưu tiên P1 đến P4');
    expect(legendVi).toContain('Alt+Q');

    const legendEn = renderWithIntl('en', <MyWorkShortcutsLegend />);
    expect(legendEn).toContain('Focus next row');
    expect(legendEn).toContain('Set priority P1 to P4');

    const closedDialog = renderWithIntl(
      'vi',
      <MyWorkShortcutsDialog open={false} onOpenChange={() => {}} />,
    );
    expect(typeof closedDialog).toBe('string');
  });
});
