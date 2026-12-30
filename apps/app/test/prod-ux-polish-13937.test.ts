// SPDX-License-Identifier: AGPL-3.0-only
// Regression guards for Gate 1 Production dogfooding UI/UX polish (#13937):
// 1. /<org>/projects search toolbar wraps and shrinks cleanly with zero horizontal overflow at 1440px and 375px.
// 2. /<org>/tasks inline status select keeps enough min-width so Vietnamese labels never clip.
// 3. /<org>/my-work `E` shortcut stops event propagation, skips IME composition, and defers modal open/title focus
//    to the next animation frame so the shortcut key never types into the opened title input.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const readSrc = (relPath: string): string => readFileSync(join(import.meta.dirname, '..', 'src', relPath), 'utf8');

describe('Production UX polish (#13937)', () => {
  it('allows the /projects cards toolbar and search input to wrap and shrink cleanly inside main', () => {
    const src = readSrc('routes/projects.tsx');
    expect(src).toContain('className="flex min-w-0 flex-wrap items-center justify-between gap-2"');
    expect(src).toContain('className="flex w-full min-w-0 max-w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center"');
    expect(src).toContain('className="min-w-0 max-w-full overflow-x-auto"');
    expect(src).toContain('className="min-h-11 w-full min-w-0 max-w-full sm:w-48"');
    expect(src).toContain('className="w-full min-w-0 max-w-full sm:w-52 [&>select]:min-h-11 md:[&>select]:min-h-9"');
    expect(src).toContain('className="w-full min-w-0 sm:w-64 sm:max-w-full"');
    expect(src).not.toContain('<div className="w-full sm:w-64">');
  });

  it('gives the /tasks inline status select sufficient min-width to keep Vietnamese labels legible', () => {
    const src = readSrc('routes/tasks.tsx');
    const statusCellIdx = src.indexOf('data-testid="task-status-cell"');
    expect(statusCellIdx).toBeGreaterThan(-1);
    const snippet = src.slice(statusCellIdx, statusCellIdx + 1800);
    expect(snippet).toContain('data-testid="task-inline-status"');
    expect(snippet).toContain('min-w-36');
    expect(snippet).not.toContain('className="min-w-0 max-w-full max-sm:w-full"');
  });

  it('prevents the /my-work E shortcut key from leaking into the TodoDetailEditor title input', () => {
    const myWorkSrc = readSrc('routes/my-work.tsx');
    const onKeyIdx = myWorkSrc.indexOf('let pendingOpenFrame: number | null = null;');
    expect(onKeyIdx).toBeGreaterThan(-1);
    const onKeySnippet = myWorkSrc.slice(onKeyIdx, onKeyIdx + 1400);
    expect(onKeySnippet).toContain('if (event.defaultPrevented || isImeComposing(event)) return;');
    expect(onKeySnippet).toContain('event.preventDefault();');
    expect(onKeySnippet).toContain('event.stopPropagation();');
    expect(onKeySnippet).toContain('cancelPendingOpen();');
    expect(onKeySnippet).toContain("if (action === 'open' && typeof requestAnimationFrame === 'function')");
    expect(onKeySnippet).toContain('cancelAnimationFrame(pendingOpenFrame);');

    const modalSrc = readSrc('components/todo-detail-modal.tsx');
    const focusIdx = modalSrc.indexOf('const titleRef = useRef<HTMLInputElement>(null);');
    expect(focusIdx).toBeGreaterThan(-1);
    const focusSnippet = modalSrc.slice(focusIdx, focusIdx + 500);
    expect(focusSnippet).toContain('const frame = requestAnimationFrame(() => titleRef.current?.focus());');
    expect(focusSnippet).toContain('cancelAnimationFrame(frame);');
    expect(focusSnippet).not.toContain('useEffect(() => titleRef.current?.focus(), []);');
  });
});
