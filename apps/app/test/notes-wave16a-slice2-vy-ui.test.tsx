// SPDX-License-Identifier: AGPL-3.0-only
// Wave 16A Slice 2 (#7873, Refs #7871): deterministic client selection tools,
// NoteSelectionVy triggers/preview/undo UI rendering, and exact EN/VI i18n key parity.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import {
  NoteSelectionVyPanel,
  NoteSelectionVyTriggers,
  NoteSelectionVyUndoBar,
} from '../src/components/note-selection-vy.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  insertAfterSelectionRange,
  replaceSelectionRange,
  transformSelectionDeterministic,
} from '../src/lib/note-selection-tools.ts';

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

describe('note-selection-tools deterministic fallback (#7873)', () => {
  it('shortens text by removing duplicate lines and filler phrases', () => {
    const input = '  Noi dung chinh.\n*   Basically kiem tra bao gia\n*   Basically kiem tra bao gia\n\n';
    const res = transformSelectionDeterministic(input, 'shorten', 'vi');
    expect(res.outputText).toBe('Noi dung chinh.\n- kiem tra bao gia');
    expect(res.actionItems).toEqual([]);
  });

  it('polishes markdown headings, bullets, checkboxes, and excessive blank lines', () => {
    const input = '##Tieu de  \n*  Muc mot\n+ [X]  Da xong\n\n\n\nDoan cuoi  ';
    const res = transformSelectionDeterministic(input, 'polish', 'vi');
    expect(res.outputText).toBe('## Tieu de\n- Muc mot\n- [x] Da xong\n\nDoan cuoi');
  });

  it('summarizes passage with extractive lead sentence and bullets in vi and en', () => {
    const input = '# Hop tuan\nCan chot lich phat hanh.\n- Hoan thanh QA\n- Gui thong bao khach hang';
    const viRes = transformSelectionDeterministic(input, 'summarize', 'vi');
    expect(viRes.outputText).toContain('Tóm tắt:');
    expect(viRes.outputText).toContain('- Hoan thanh QA');

    const enRes = transformSelectionDeterministic(input, 'summarize', 'en');
    expect(enRes.outputText).toContain('Summary:');
  });

  it('extracts deduplicated action items with zero AI calls', () => {
    const input = '- [ ] Gui hop dong cho khach\nCan goi lai anh Minh\n- [ ] gui hop dong cho khach';
    const res = transformSelectionDeterministic(input, 'action_items', 'vi');
    expect(res.actionItems).toEqual(['Gui hop dong cho khach', 'Can goi lai anh Minh']);
    expect(res.outputText).toBe('- [ ] Gui hop dong cho khach\n- [ ] Can goi lai anh Minh');
  });

  it('replaces and inserts selection ranges accurately', () => {
    const body = 'Alpha Beta Gamma';
    const replaced = replaceSelectionRange(body, { start: 6, end: 10 }, 'BETA');
    expect(replaced).toEqual({ value: 'Alpha BETA Gamma', start: 6, end: 10 });

    const inserted = insertAfterSelectionRange(body, { start: 6, end: 10 }, 'Extra');
    expect(inserted?.value).toBe('Alpha Beta\n\nExtra Gamma');
  });
});

describe('NoteSelectionVy UI components (#7873)', () => {
  it('renders @Vy trigger and all 4 mode buttons when expanded', () => {
    const html = renderWithIntl(
      'vi',
      <NoteSelectionVyTriggers defaultOpen onSelectMode={vi.fn()} />,
    );
    expect(html).toContain('data-testid="note-selection-vy-trigger"');
    expect(html).toContain('data-testid="note-selection-vy-mode-shorten"');
    expect(html).toContain('data-testid="note-selection-vy-mode-polish"');
    expect(html).toContain('data-testid="note-selection-vy-mode-summarize"');
    expect(html).toContain('data-testid="note-selection-vy-mode-action_items"');
    expect(html).toContain('Rút gọn');
    expect(html).toContain('Chỉnh mạch lạc');
    expect(html).toContain('Tóm tắt');
    expect(html).toContain('Trích việc');
  });

  it('renders tainted Suggested badge and action buttons when AI was used with actionItems', () => {
    const html = renderWithIntl(
      'vi',
      <NoteSelectionVyPanel
        result={{
          ai: 'used',
          mode: 'action_items',
          outputText: '- [ ] Gui bao gia',
          actionItems: ['Gui bao gia'],
          tainted: true,
        }}
        canCreateTodos
        onReplace={vi.fn()}
        onInsert={vi.fn()}
        onCreateTodos={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="note-selection-vy-panel"');
    expect(html).toContain('Đề xuất');
    expect(html).toContain('data-testid="note-selection-vy-replace"');
    expect(html).toContain('data-testid="note-selection-vy-insert"');
    expect(html).toContain('data-testid="note-selection-vy-create-todos"');
    expect(html).toContain('data-testid="note-selection-vy-dismiss"');
  });

  it('renders Local cleanup badge when deterministic fallback ran', () => {
    const html = renderWithIntl(
      'vi',
      <NoteSelectionVyPanel
        result={{
          ai: 'off',
          mode: 'polish',
          outputText: '## Tieu de',
          actionItems: [],
          tainted: false,
        }}
        onReplace={vi.fn()}
        onInsert={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(html).toContain('Chuẩn hóa cục bộ');
    expect(html).not.toContain('data-testid="note-selection-vy-create-todos"');
  });

  it('renders 1-click Undo bar when visible', () => {
    const html = renderWithIntl(
      'vi',
      <NoteSelectionVyUndoBar visible onUndo={vi.fn()} onDismiss={vi.fn()} />,
    );
    expect(html).toContain('data-testid="note-selection-vy-undo"');
    expect(html).toContain('Hoàn tác');
  });

  it('maintains exact EN/VI key parity for notes.selectionVy', () => {
    const viKeys = Object.keys(viMessages.notes.selectionVy).sort();
    const enKeys = Object.keys(en.notes.selectionVy).sort();
    expect(viKeys).toEqual(enKeys);
    expect(Object.keys(viMessages.notes.selectionVy.modes).sort()).toEqual(
      Object.keys(en.notes.selectionVy.modes).sort(),
    );
    expect(Object.keys(viMessages.notes.selectionVy.fallback).sort()).toEqual(
      Object.keys(en.notes.selectionVy.fallback).sort(),
    );
  });
});
