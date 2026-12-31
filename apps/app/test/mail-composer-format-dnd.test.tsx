// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Mail composer plain-text formatting toolbar, strict link validation,
// and drag-and-drop file attachment dropzone (#13883).
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addSessionAttachmentFailure,
  applyPlainTextList,
  attachmentStashKey,
  clearSessionAttachmentFailure,
  computeMinimalTextDiff,
  extractDroppedFiles,
  formatSessionAttachmentFailureSummary,
  hasDraggedFiles,
  hasSessionUploadFailureSince,
  insertPlainTextLink,
  partitionDroppedFilesBySize,
  rebindSessionAttachmentFailures,
  remainingUnattachedSlice,
  validateMailLinkUrl,
} from '../src/components/mail/mail-composer-format.ts';
import { MailComposer } from '../src/components/mail/mail-composer.tsx';
import type { MailComposerDraft } from '../src/components/mail/types.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setNodeSelection(node: FakeDomNode, start: number, end: number): void {
  const target = node as unknown as {
    selectionStart: number;
    selectionEnd: number;
    setSelectionRange: (s: number, e: number) => void;
  };
  target.selectionStart = start;
  target.selectionEnd = end;
  target.setSelectionRange = (s: number, e: number) => {
    target.selectionStart = s;
    target.selectionEnd = e;
  };
}

const SAMPLE_DRAFT: MailComposerDraft = {
  draftId: null,
  threadId: null,
  mode: 'new',
  replyToMessageId: null,
  to: ['khach@example.com'],
  cc: [],
  bcc: [],
  subject: 'Báo giá tháng 12',
  bodyText: 'Dòng một\nDòng hai',
  attachments: [],
  signatureId: null,
  draftVersion: 0,
  draftContentHash: '',
  visibility: 'author_only',
};

describe('mail-composer-format helpers (#13883)', () => {
  it('validates https:, http:, and mailto: URLs strictly and blocks unsafe schemes and control chars', () => {
    expect(validateMailLinkUrl('https://ludy.vn/pricing')).toEqual({
      ok: true,
      url: 'https://ludy.vn/pricing',
      protocol: 'https:',
    });
    expect(validateMailLinkUrl('HTTP://example.com/docs?a=1')).toEqual({
      ok: true,
      url: 'http://example.com/docs?a=1',
      protocol: 'http:',
    });
    expect(validateMailLinkUrl('mailto:sales@example.com')).toEqual({
      ok: true,
      url: 'mailto:sales@example.com',
      protocol: 'mailto:',
    });
    expect(validateMailLinkUrl('mailto:sales@example.com?subject=Hello%20World')).toEqual({
      ok: true,
      url: 'mailto:sales@example.com?subject=Hello%20World',
      protocol: 'mailto:',
    });

    expect(validateMailLinkUrl('')).toEqual({ ok: false, reason: 'empty' });
    expect(validateMailLinkUrl('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateMailLinkUrl('javascript:alert(1)')).toEqual({
      ok: false,
      reason: 'invalid_scheme',
    });
    expect(validateMailLinkUrl('JAVASCRIPT:alert(1)')).toEqual({
      ok: false,
      reason: 'invalid_scheme',
    });
    expect(validateMailLinkUrl('data:text/html,<script>alert(1)</script>')).toEqual({
      ok: false,
      reason: 'invalid_scheme',
    });
    expect(validateMailLinkUrl('vbscript:msgbox(1)')).toEqual({
      ok: false,
      reason: 'invalid_scheme',
    });
    expect(validateMailLinkUrl('blob:https://ludy.vn/123')).toEqual({
      ok: false,
      reason: 'invalid_scheme',
    });
    expect(validateMailLinkUrl('ftp://files.example.com/a.pdf')).toEqual({
      ok: false,
      reason: 'invalid_scheme',
    });
    expect(validateMailLinkUrl('//evil.example.com/phish')).toEqual({
      ok: false,
      reason: 'invalid_url',
    });
    expect(validateMailLinkUrl('https://user:pass@example.com')).toEqual({
      ok: false,
      reason: 'invalid_url',
    });
    expect(validateMailLinkUrl('https://example.com\\path')).toEqual({
      ok: false,
      reason: 'invalid_url',
    });
    expect(validateMailLinkUrl('mailto:not-an-email')).toEqual({
      ok: false,
      reason: 'invalid_url',
    });
    expect(validateMailLinkUrl('https://example.com/\r\nInjected')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(validateMailLinkUrl('https://example.com/a b')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(validateMailLinkUrl('https://example.com/\u202eevil')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(validateMailLinkUrl('mailto:sales@example.com?subject=a\u2028b')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(validateMailLinkUrl('mailto:sales@example.com?subject=a\u00a0b')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
  });

  it('inserts plain-text links without raw Markdown syntax and strips all control/format chars from labels', () => {
    const withLabel = insertPlainTextLink(
      'Xem tại đây nhé',
      4,
      11,
      'https://ludy.vn/quote',
      'Báo\u202e giá\r\nT12\u2066',
    );
    expect(withLabel.text).toBe('Xem Báo giá T12 (https://ludy.vn/quote) nhé');
    expect(withLabel.text).not.toContain('](');
    expect(withLabel.text).not.toContain('\u202e');
    expect(withLabel.text).not.toContain('\u2066');

    const clearedLabel = insertPlainTextLink(
      'https://old.example.com',
      0,
      23,
      'https://new.example.com/',
      '',
    );
    expect(clearedLabel.text).toBe('https://new.example.com/');

    const bareUrl = insertPlainTextLink('Link: ', 6, 6, 'https://ludy.vn/');
    expect(bareUrl.text).toBe('Link: https://ludy.vn/');

    const matchingMailto = insertPlainTextLink(
      'sales@example.com',
      0,
      17,
      'mailto:sales@example.com',
      'sales@example.com',
    );
    expect(matchingMailto.text).toBe('mailto:sales@example.com');
  });

  it('toggles plain-text bulleted and numbered lists across lines and respects trailing newlines', () => {
    const bulleted = applyPlainTextList('Alpha\nBeta\nGamma', 0, 11, 'bullet');
    expect(bulleted.text).toBe('- Alpha\n- Beta\nGamma');

    const unbulleted = applyPlainTextList(bulleted.text, 0, 14, 'bullet');
    expect(unbulleted.text).toBe('Alpha\nBeta\nGamma');

    const numbered = applyPlainTextList(bulleted.text, 0, 14, 'number');
    expect(numbered.text).toBe('1. Alpha\n2. Beta\nGamma');

    const unnumbered = applyPlainTextList(numbered.text, 0, 16, 'number');
    expect(unnumbered.text).toBe('Alpha\nBeta\nGamma');

    const emptyLineBullet = applyPlainTextList('', 0, 0, 'bullet');
    expect(emptyLineBullet.text).toBe('- ');
    expect(emptyLineBullet.selectionStart).toBe(2);

    const emptyLineToggleOff = applyPlainTextList(emptyLineBullet.text, 2, 2, 'bullet');
    expect(emptyLineToggleOff.text).toBe('');

    const indented = applyPlainTextList('  Item 1\n  Item 2', 0, 17, 'bullet');
    expect(indented.text).toBe('  - Item 1\n  - Item 2');

    // Forwarded drafts begin with "\n\n"; caret at 0 must not duplicate newlines or overlap slices.
    const leadingNewline = applyPlainTextList('\n\nQuoted', 0, 0, 'bullet');
    expect(leadingNewline.text).toBe('- \n\nQuoted');
    expect(leadingNewline.selectionStart).toBe(2);
    expect(leadingNewline.selectionEnd).toBe(2);

    const leadingNewlineNumbered = applyPlainTextList('\n\nQuoted', 0, 0, 'number');
    expect(leadingNewlineNumbered.text).toBe('1. \n\nQuoted');
  });

  it('computes minimal diff slices and filters non-file drags', () => {
    expect(computeMinimalTextDiff('Hello world', 'Hello - world')).toEqual({
      start: 6,
      end: 6,
      replacement: '- ',
    });

    expect(hasDraggedFiles({ types: ['text/plain', 'text/uri-list'] })).toBe(false);
    expect(hasDraggedFiles({ types: ['Files'] })).toBe(true);

    const sampleFile = new File(['hello'], 'invoice.pdf', { type: 'application/pdf' });
    expect(
      extractDroppedFiles({
        types: ['text/plain'],
        files: [sampleFile] as unknown as FileList,
      }),
    ).toEqual([]);
    expect(
      extractDroppedFiles({
        types: ['Files'],
        files: [sampleFile] as unknown as FileList,
      }),
    ).toEqual([sampleFile]);

    const smallFile = { name: 'ok.pdf', size: 100 };
    const largeFile = { name: 'huge.pdf', size: 700 * 1024 + 1 };
    expect(partitionDroppedFilesBySize([smallFile, largeFile], 700 * 1024)).toEqual({
      accepted: [smallFile],
      oversized: [largeFile],
    });
  });

  it('tracks per-file session attachment failures across drops, same-name collisions, retries, reloads, and session isolation', () => {
    const hint = 'Dismiss this notice to send without the unattached files.';
    const fileA = { name: 'a.pdf', size: 100, lastModified: 1 };
    const fileB = { name: 'b.pdf', size: 200, lastModified: 2 };
    const fileC = { name: 'c.pdf', size: 300, lastModified: 3 };
    const huge = { name: 'huge.pdf', size: 900_000, lastModified: 4 };

    // Consecutive failing drops accumulate without overwriting earlier filenames.
    let state = addSessionAttachmentFailure(null, 1, fileA, 'Conflict');
    state = addSessionAttachmentFailure(state, 1, fileB, 'Skipped');
    state = addSessionAttachmentFailure(state, 1, fileC, 'Skipped');
    const conflictSummary = formatSessionAttachmentFailureSummary(state, 1, hint);
    expect(conflictSummary).toContain('a.pdf');
    expect(conflictSummary).toContain('b.pdf');
    expect(conflictSummary).toContain('c.pdf');
    expect(conflictSummary).toContain(hint);

    // Oversized file in a second drop stays alongside prior failures.
    state = addSessionAttachmentFailure(state, 1, huge, 'Too large');
    expect(state.failures.map((f) => f.filename)).toEqual(['a.pdf', 'b.pdf', 'c.pdf', 'huge.pdf']);

    // Distinct same-name files (different size/lastModified) never clear each other's failure.
    const dupFail = { name: 'invoice.pdf', size: 800_000, lastModified: 10 };
    const dupOk = { name: 'invoice.pdf', size: 10_000, lastModified: 20 };
    let dupState = addSessionAttachmentFailure(null, 1, dupFail, 'Too large');
    dupState = clearSessionAttachmentFailure(dupState, 1, dupOk)!;
    expect(dupState).not.toBeNull();
    expect(dupState.failures.map((f) => f.filename)).toEqual(['invoice.pdf']);

    // Retrying and succeeding on the exact failed file clears it; clearing the last unblocks Send.
    let cleared = clearSessionAttachmentFailure(state, 1, fileA);
    cleared = clearSessionAttachmentFailure(cleared, 1, fileB);
    cleared = clearSessionAttachmentFailure(cleared, 1, fileC);
    expect(formatSessionAttachmentFailureSummary(cleared, 1, hint)).toContain('huge.pdf');
    cleared = clearSessionAttachmentFailure(cleared, 1, huge);
    expect(cleared).toBeNull();
    expect(formatSessionAttachmentFailureSummary(cleared, 1, hint)).toBeNull();

    // Reloading a draft or restoring a parked mailbox draft rebinds unresolved failures to the new session id.
    const rebound = rebindSessionAttachmentFailures(state, 5);
    expect(rebound?.sessionId).toBe(5);
    expect(formatSessionAttachmentFailureSummary(rebound, 5, hint)).toContain('a.pdf');

    // A failure in composer session B must NOT abort queued send for session A.
    const counts = new Map<number, { count: number; lastError: string | null }>([
      [2, { count: 1, lastError: 'Too large (huge.pdf)' }],
    ]);
    expect(hasSessionUploadFailureSince(counts, 1, 0)).toEqual({
      failed: false,
      lastError: null,
    });
    expect(hasSessionUploadFailureSince(counts, 2, 0)).toEqual({
      failed: true,
      lastError: 'Too large (huge.pdf)',
    });

    // Draft-keyed stash isolates saved drafts from unrelated drafts in the same mailbox.
    expect(attachmentStashKey('draft-42', 'mb-1')).toBe('draft:draft-42');
    expect(attachmentStashKey(null, 'mb-1')).toBe('mailbox:mb-1');

    // Mid-batch abort includes the in-flight file when not uploaded, and skips it when uploaded.
    expect(remainingUnattachedSlice([fileA, fileB, fileC], 0, 'aborted')).toEqual([fileA, fileB, fileC]);
    expect(remainingUnattachedSlice([fileA, fileB, fileC], 0, 'uploaded')).toEqual([fileB, fileC]);
    expect(remainingUnattachedSlice([fileA, fileB, fileC], 2, 'uploaded')).toEqual([]);
  });
});

describe('MailComposer toolbar, shortcuts, and drag-and-drop (#13883)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
  });

  function createContainer() {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    return { container, root };
  }

  it('renders plain-text toolbar without native title= or raw Bold/Italic Markdown buttons and formats lists', async () => {
    const { container, root } = createContainer();

    await act(async () => {
      root.render(<MailComposer initialDraft={SAMPLE_DRAFT} onSend={() => undefined} />);
    });

    const toolbar = container.querySelector('[data-testid="mail-composer-format-toolbar"]')!;
    expect(toolbar).not.toBeNull();

    const buttons = toolbar.querySelectorAll('button');
    expect(buttons.length).toBe(3);
    for (const btn of buttons) {
      expect(btn.getAttribute('aria-label')).toBeTruthy();
      expect(btn.getAttribute('title')).toBeNull();
    }

    const textarea = container.querySelector('textarea[data-testid="mail-composer-body-input"]')!;
    setNodeSelection(textarea, 0, SAMPLE_DRAFT.bodyText.length);

    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-bullet-list-btn"]')!);
    });
    expect(textarea.value).toBe('- Dòng một\n- Dòng hai');

    setNodeSelection(textarea, 0, textarea.value.length);
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-numbered-list-btn"]')!);
    });
    expect(textarea.value).toBe('1. Dòng một\n2. Dòng hai');

    await act(async () => {
      root.unmount();
    });
  });

  it('opens inline link panel on Cmd/Ctrl+K (ignoring IME), rejects unsafe URLs, and inserts valid plain-text links', async () => {
    const { container, root } = createContainer();

    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={{ ...SAMPLE_DRAFT, bodyText: 'Xem báo giá tại đây' }}
          onSend={() => undefined}
        />,
      );
    });

    const textarea = container.querySelector('textarea[data-testid="mail-composer-body-input"]')!;
    setNodeSelection(textarea, 4, 11);

    // Suppressed during IME composition.
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'k',
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container.querySelector('[data-testid="mail-composer-link-panel"]')).toBeNull();

    // Opens with Ctrl+K, stops propagation so global command palette does not toggle, and pre-fills selected text as label.
    const bubbleSpy = vi.fn();
    document.addEventListener('keydown', bubbleSpy);
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'k',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    document.removeEventListener('keydown', bubbleSpy);
    expect(bubbleSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mail-composer-link-panel"]')).not.toBeNull();
    const linkBtn = container.querySelector('button[data-testid="mail-composer-link-btn"]')!;
    const linkPanel = container.querySelector('[data-testid="mail-composer-link-panel"]')!;
    expect(linkBtn.getAttribute('aria-controls')).toBe(linkPanel.getAttribute('id'));

    const urlInput = container.querySelector('input[data-testid="mail-composer-link-url-input"]')!;
    const labelInput = container.querySelector('input[data-testid="mail-composer-link-label-input"]')!;
    expect(labelInput.value).toBe('báo giá');

    // Rejects javascript: scheme cleanly.
    await act(async () => {
      setInputValue(urlInput, 'javascript:alert(1)');
    });
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-link-submit-btn"]')!);
    });
    expect(container.querySelector('[data-testid="mail-composer-link-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-composer-link-panel"]')).not.toBeNull();

    // Accepts valid https: URL and inserts plain-text "label (url)".
    await act(async () => {
      setInputValue(urlInput, 'https://ludy.vn/bao-gia');
    });
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-link-submit-btn"]')!);
    });
    expect(container.querySelector('[data-testid="mail-composer-link-panel"]')).toBeNull();
    expect(textarea.value).toBe('Xem báo giá (https://ludy.vn/bao-gia) tại đây');

    await act(async () => {
      root.unmount();
    });
  });

  it('ignores non-file drags and routes dropped files cleanly through onDropFiles', async () => {
    const { container, root } = createContainer();
    const onDropFiles = vi.fn();

    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={SAMPLE_DRAFT}
          onDropFiles={onDropFiles}
          onSend={() => undefined}
        />,
      );
    });

    const composer = container.querySelector('[data-testid="mail-composer"]')!;

    // Non-file drag must be ignored.
    await act(async () => {
      composer.dispatchEvent({
        type: 'dragenter',
        bubbles: true,
        cancelable: true,
        dataTransfer: { types: ['text/plain'], files: [] },
      });
    });
    expect(container.querySelector('[data-testid="mail-composer-dropzone-overlay"]')).toBeNull();

    const file = new File(['%PDF-1.7'], 'bao-gia.pdf', { type: 'application/pdf' });

    // Nested file dragenter shows overlay without flickering on single dragleave.
    await act(async () => {
      composer.dispatchEvent({
        type: 'dragenter',
        bubbles: true,
        cancelable: true,
        dataTransfer: { types: ['Files'], files: [] },
      });
      composer.dispatchEvent({
        type: 'dragenter',
        bubbles: true,
        cancelable: true,
        dataTransfer: { types: ['Files'], files: [] },
      });
    });
    expect(container.querySelector('[data-testid="mail-composer-dropzone-overlay"]')).not.toBeNull();

    await act(async () => {
      composer.dispatchEvent({ type: 'dragleave', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="mail-composer-dropzone-overlay"]')).not.toBeNull();

    await act(async () => {
      composer.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { types: ['Files'], files: [file] },
      });
    });
    expect(container.querySelector('[data-testid="mail-composer-dropzone-overlay"]')).toBeNull();
    expect(onDropFiles).toHaveBeenCalledTimes(1);
    expect(onDropFiles).toHaveBeenCalledWith([file]);

    await act(async () => {
      root.unmount();
    });
  });

  it('prevents browser navigation and hides drop overlay when read-only, sending, or in conflict', async () => {
    const { container, root } = createContainer();
    const onDropFiles = vi.fn();

    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={SAMPLE_DRAFT}
          conflict={{ code: 'DRAFT_CONFLICT', message: 'Conflict' }}
          onDropFiles={onDropFiles}
          onSend={() => undefined}
        />,
      );
    });

    const composer = container.querySelector('[data-testid="mail-composer"]')!;
    const dragTransfer = { types: ['Files'], files: [], dropEffect: 'copy' };
    let enterNotCancelled = true;
    let overNotCancelled = true;
    await act(async () => {
      enterNotCancelled = composer.dispatchEvent({
        type: 'dragenter',
        bubbles: true,
        cancelable: true,
        dataTransfer: dragTransfer,
      });
      overNotCancelled = composer.dispatchEvent({
        type: 'dragover',
        bubbles: true,
        cancelable: true,
        dataTransfer: dragTransfer,
      });
    });
    expect(enterNotCancelled).toBe(false);
    expect(overNotCancelled).toBe(false);
    expect(dragTransfer.dropEffect).toBe('none');
    expect(container.querySelector('[data-testid="mail-composer-dropzone-overlay"]')).toBeNull();

    const file = new File(['%PDF-1.7'], 'blocked.pdf', { type: 'application/pdf' });
    await act(async () => {
      composer.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { types: ['Files'], files: [file] },
      });
    });
    expect(onDropFiles).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('ships matching EN and VI composer i18n keys', () => {
    const enMail = (catalog('en') as { ludyMail: Record<string, string> }).ludyMail;
    const viMail = (catalog('vi') as { ludyMail: Record<string, string> }).ludyMail;
    const keys = [
      'attachmentsDismissToSendHint',
      'composerFormatToolbarLabel',
      'composerBulletListLabel',
      'composerBulletListAria',
      'composerNumberedListLabel',
      'composerNumberedListAria',
      'composerInsertLinkLabel',
      'composerInsertLinkAria',
      'composerPlainTextNote',
      'composerLinkPanelLabel',
      'composerLinkUrlLabel',
      'composerLinkUrlPlaceholder',
      'composerLinkTextLabel',
      'composerLinkTextPlaceholder',
      'composerLinkInsertSubmit',
      'composerLinkCancel',
      'composerLinkErrorEmpty',
      'composerLinkErrorControlChars',
      'composerLinkErrorInvalidScheme',
      'composerLinkErrorInvalidUrl',
      'composerDropzoneTitle',
      'composerDropzoneHint',
    ];
    for (const key of keys) {
      expect(typeof enMail[key]).toBe('string');
      expect(enMail[key]!.length).toBeGreaterThan(0);
      expect(typeof viMail[key]).toBe('string');
      expect(viMail[key]!.length).toBeGreaterThan(0);
      expect(enMail[key]).not.toContain('\u2014');
      expect(viMail[key]).not.toContain('\u2014');
    }
  });
});

describe('MailComposer shared-mailbox drafts (#13987)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
  });

  async function render(node: ReactNode) {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(node);
    });
    return container;
  }

  async function renderWithRoot(node: ReactNode) {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(node);
    });
    return { container, root };
  }

  const SHARE = 'button[data-testid="mail-composer-share-btn"]';

  it('shares a draft and lets its author take it back after confirmation without firing duplicate onDraftChange', async () => {
    const onSaveDraft = vi.fn();
    const onDraftChange = vi.fn();
    const { container, root } = await renderWithRoot(
      <MailComposer
        initialDraft={SAMPLE_DRAFT}
        shareable
        onSend={() => undefined}
        onSaveDraft={onSaveDraft}
        onDraftChange={onDraftChange}
      />,
    );
    const badge = () => container.querySelector('[data-testid="mail-composer-visibility-badge"]')!.textContent;
    const shareBtn = () => container.querySelector(SHARE)!;

    await act(async () => {
      // Rapid same-tick double-click before re-render must still fire only one save (#14074).
      clickNode(shareBtn());
      clickNode(shareBtn());
    });
    // Saved at once, and no duplicate debounced change; once idle without confirmation the author may still revert (#14074).
    expect(onSaveDraft).toHaveBeenCalledTimes(1);
    expect(onSaveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: 'shared' }));
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(badge()).toBe('Chưa lưu quyền xem');
    expect(shareBtn().disabled).toBe(false);

    // Server confirms shared visibility: author can take it back.
    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={{ ...SAMPLE_DRAFT, visibility: 'shared', confirmedVisibility: 'shared' }}
          shareable
          onSend={() => undefined}
          onSaveDraft={onSaveDraft}
          onDraftChange={onDraftChange}
        />,
      );
    });
    expect(badge()).toBe('Nháp chung');
    expect(shareBtn().disabled).toBe(false);

    await act(async () => {
      clickNode(shareBtn());
    });
    expect(onSaveDraft).toHaveBeenCalledTimes(2);
    expect(onSaveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: 'author_only' }));
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(badge()).toBe('Chưa lưu quyền xem');
    expect(shareBtn().disabled).toBe(false);

    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={{ ...SAMPLE_DRAFT, visibility: 'author_only', confirmedVisibility: 'author_only' }}
          shareable
          onSend={() => undefined}
          onSaveDraft={onSaveDraft}
          onDraftChange={onDraftChange}
        />,
      );
    });
    expect(badge()).toBe('Nháp riêng tư');
    expect(shareBtn().disabled).toBe(false);
  });

  it('keeps visibility locked while saving and lets the author revert after a failed save (#13989, #14074)', async () => {
    const onSaveDraft = vi.fn();
    // New local drafts start at draftVersion 1 with draftId null, matching the app.
    const unsavedDraft: MailComposerDraft = { ...SAMPLE_DRAFT, draftId: null, draftVersion: 1 };
    const { container, root } = await renderWithRoot(
      <MailComposer
        initialDraft={unsavedDraft}
        shareable
        saving={false}
        onSend={() => undefined}
        onSaveDraft={onSaveDraft}
      />,
    );
    const badge = () => container.querySelector('[data-testid="mail-composer-visibility-badge"]')!.textContent;
    const shareBtn = () => container.querySelector(SHARE)!;

    await act(async () => {
      clickNode(shareBtn());
      root.render(
        <MailComposer
          initialDraft={unsavedDraft}
          shareable
          saving
          onSend={() => undefined}
          onSaveDraft={onSaveDraft}
        />,
      );
    });
    expect(badge()).toBe('Chưa lưu quyền xem');
    expect(shareBtn().disabled).toBe(true);
    expect(onSaveDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      clickNode(shareBtn());
    });
    expect(onSaveDraft).toHaveBeenCalledTimes(1);

    // Save finishes without confirming shared (e.g. network or 5xx error): badge stays unconfirmed
    // AND the toggle unlocks so the author can revert back to private (#14074).
    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={unsavedDraft}
          shareable
          saving={false}
          onSend={() => undefined}
          onSaveDraft={onSaveDraft}
        />,
      );
    });
    expect(badge()).toBe('Chưa lưu quyền xem');
    expect(shareBtn().disabled).toBe(false);

    await act(async () => {
      clickNode(shareBtn());
    });
    expect(onSaveDraft).toHaveBeenCalledTimes(2);
    expect(onSaveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: 'author_only' }));
    // Until the server confirms the revert, keep badge unconfirmed even when
    // local visibility matches the stale confirmedVisibility (#14074).
    expect(badge()).toBe('Chưa lưu quyền xem');

    // First server save keeps draftVersion at 1 while assigning draftId: must confirm and unlock.
    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={{
            ...unsavedDraft,
            draftId: 'draft-1',
            draftVersion: 1,
            visibility: 'author_only',
            confirmedVisibility: 'author_only',
          }}
          shareable
          saving={false}
          onSend={() => undefined}
          onSaveDraft={onSaveDraft}
        />,
      );
    });
    expect(badge()).toBe('Nháp riêng tư');
  });

  it('keeps failed share and take-back visibility changes marked unsaved after a remount (#13989)', async () => {
    const failedTakeBack: MailComposerDraft = { ...SAMPLE_DRAFT, draftId: 'draft-1', confirmedVisibility: 'shared' };
    const takeBackContainer = await render(<MailComposer initialDraft={failedTakeBack} shareable onSend={() => undefined} />);
    expect(takeBackContainer.querySelector('[data-testid="mail-composer-visibility-badge"]')!.textContent).toBe(
      'Chưa lưu quyền xem',
    );
    await harness!.teardownScopedDom();

    const failedShare: MailComposerDraft = {
      ...SAMPLE_DRAFT,
      draftId: 'draft-2',
      visibility: 'shared',
      confirmedVisibility: 'author_only',
    };
    const shareContainer = await render(<MailComposer initialDraft={failedShare} shareable onSend={() => undefined} />);
    expect(shareContainer.querySelector('[data-testid="mail-composer-visibility-badge"]')!.textContent).toBe(
      'Chưa lưu quyền xem',
    );
  });

  it('offers no take-back on a colleague or null-author draft, wraps header on narrow screens, and hides control outside a shared mailbox', async () => {
    const shared: MailComposerDraft = {
      ...SAMPLE_DRAFT,
      visibility: 'shared',
      confirmedVisibility: 'shared',
      authorUserId: 'user-a',
    };
    const colleague = await render(
      <MailComposer initialDraft={shared} shareable currentUserId="user-b" onSend={() => undefined} />,
    );
    expect(colleague.querySelector(SHARE)).toBeNull();
    const headerInner = colleague
      .querySelector('[data-testid="mail-composer-visibility-badge"]')!
      .parentElement!.parentElement!;
    expect(headerInner.className.split(/\s+/)).toContain('flex-wrap');
    await harness!.teardownScopedDom();

    const unknownAuthor: MailComposerDraft = {
      ...SAMPLE_DRAFT,
      visibility: 'shared',
      confirmedVisibility: 'shared',
      authorUserId: null,
    };
    const nullCurrentUser = await render(
      <MailComposer initialDraft={unknownAuthor} shareable currentUserId={null} onSend={() => undefined} />,
    );
    expect(nullCurrentUser.querySelector(SHARE)).toBeNull();
    await harness!.teardownScopedDom();

    const personal = await render(<MailComposer initialDraft={SAMPLE_DRAFT} onSend={() => undefined} />);
    expect(personal.querySelector(SHARE)).toBeNull();
  });
});
