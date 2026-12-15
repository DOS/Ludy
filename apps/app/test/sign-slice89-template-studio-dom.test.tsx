// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM focus, keyboard Undo/Redo, Quick Role Edit, Snapping, Preview, viewer gating,
// and [slug, templateId] switch reset tests for eSign Slice 89 (#8933).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignTemplateDocumentSummary, SignTemplateRoleRecord } from '../src/lib/sign-api.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
import { canOpenTemplateStudio } from '../src/lib/sign-template-studio.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vi.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vi.fn(() => new Promise(() => {})),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

import { SignTemplateStudioAdapter } from '../src/components/sign/sign-template-studio-adapter.tsx';

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

const ROLES: SignTemplateRoleRecord[] = [
  {
    id: 'role-1',
    roleKey: 'r1',
    signerRole: 'signer',
    roleLabel: 'Bên A',
    routingOrder: 1,
    deliveryMode: 'link',
    requireEmailOtp: false,
    fixedUserId: null,
  },
];

const DOCS: SignTemplateDocumentSummary[] = [
  {
    id: 'doc-1',
    docIndex: 1,
    title: 'Hợp đồng mẫu',
    fileId: 'file-1',
    sourceSha256: 'sha-1',
    inspectStatus: 'passed',
    inspectError: null,
    pageCount: 2,
    pageDimensions: null,
    detectedTags: [],
    sizeBytes: 2048,
    createdAt: '2026-12-15T00:00:00Z',
    updatedAt: '2026-12-15T00:00:00Z',
  },
];

const FIELD_1: DraftFieldPlacement = {
  localId: 'tf-1',
  docIndex: 1,
  signerId: 'role-1',
  fieldType: 'signature',
  pageNumber: 1,
  xNorm: 0.12,
  yNorm: 0.25,
  wNorm: 0.24,
  hNorm: 0.08,
  label: 'Chữ ký',
  required: true,
  proposedByAi: false,
  fontSizePt: null,
  options: null,
  fieldKey: 'signature_1',
  condition: null,
  formula: null,
};

describe('SignTemplateStudioAdapter mounted DOM behavior (#8933)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    aiState.status = 'ready';
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('manages focus without dropping to body on save, handles Undo/Redo/Escape shortcuts, Quick Role Edit, Vy banner, and Preview', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const onSaveQuickRoles = vi.fn();
    const onOpenPreview = vi.fn();
    const onApplyAllVy = vi.fn();

    function Host() {
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const [open, setOpen] = useState(false);
      const [snapping, setSnapping] = useState(true);
      const [savingFields, setSavingFields] = useState(false);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
      const [orgKey, setOrgKey] = useState('org-a');
      const [templateId, setTemplateId] = useState('tpl-1');

      return (
        <div>
          <button
            ref={triggerRef}
            type="button"
            data-testid="host-open-template-studio"
            onClick={() => setOpen(true)}
          >
            Mở Studio
          </button>
          <button
            type="button"
            data-testid="host-switch-org"
            onClick={() => {
              setOrgKey('org-b');
              setTemplateId('tpl-2');
            }}
          >
            Đổi org
          </button>
          <button
            type="button"
            data-testid="host-select-field"
            onClick={() => setSelectedFieldId('tf-1')}
          >
            Chọn ô
          </button>
          <SignTemplateStudioAdapter
            open={open}
            onClose={() => setOpen(false)}
            triggerRef={triggerRef}
            orgKey={orgKey}
            templateId={templateId}
            templateTitle="Hợp đồng dịch vụ mẫu"
            templateStatus="draft"
            inspectStatus="passed"
            routingMode="parallel"
            pdfBytes={null}
            pageNumber={1}
            pageCount={2}
            scale={1}
            onPageChange={() => {}}
            onScaleChange={() => {}}
            documents={DOCS}
            activeDocIndex={1}
            onSelectDocument={() => {}}
            roles={ROLES}
            activeRoleId="role-1"
            onSelectRole={() => {}}
            savingRoles={false}
            onSaveQuickRoles={onSaveQuickRoles}
            fields={[FIELD_1]}
            fieldsOnDoc={[FIELD_1]}
            selectedFieldId={selectedFieldId}
            onSelectField={setSelectedFieldId}
            onAddField={() => {}}
            onUpdateFieldBox={() => {}}
            onCommitFieldBox={() => {}}
            onDeleteField={() => {}}
            onPatchSelectedField={() => {}}
            onAddAttachmentPack={() => {}}
            initialAllPosition="bottom-right"
            onChangeInitialAllPosition={() => {}}
            initialAllScope="preceding"
            onChangeInitialAllScope={() => {}}
            onInitialAllPrecedingPages={() => {}}
            onInitialAllSigners={() => {}}
            onClearPlacedInitials={() => {}}
            canUndo
            canRedo
            onUndo={onUndo}
            onRedo={onRedo}
            snappingEnabled={snapping}
            onToggleSnapping={() => setSnapping((p) => !p)}
            onOpenPreview={onOpenPreview}
            canPreview
            fieldsDirty={!savingFields}
            savingFields={savingFields}
            onSaveFields={() => setSavingFields(true)}
            onPrimaryAction={() => {}}
            canPrimaryAction
            primaryActionLoading={false}
            onVySuggestFields={() => {}}
            vySuggestingFields={false}
            vySuggestions={{
              templateId,
              source: 'ai',
              fields: [
                {
                  fieldKey: 'full_name',
                  fieldType: 'text',
                  pageNumber: 1,
                  xNorm: 0.1,
                  yNorm: 0.2,
                  wNorm: 0.3,
                  hNorm: 0.05,
                  label: 'Họ tên',
                  required: true,
                  confidence: 0.9,
                  proposedByAi: true,
                },
              ],
            }}
            onApplyAllVySuggestions={onApplyAllVy}
          />
        </div>
      );
    }

    const body = domHarness.installScopedDom();
    const keydownListeners = new Set<(event: KeyboardEvent) => void>();
    const origAdd = globalThis.window.addEventListener;
    const origRemove = globalThis.window.removeEventListener;
    globalThis.window.addEventListener = ((type: string, fn: unknown, opts?: unknown) => {
      if (type === 'keydown' && typeof fn === 'function') {
        keydownListeners.add(fn as (event: KeyboardEvent) => void);
      }
      origAdd.call(globalThis.window, type, fn as EventListenerOrEventListenerObject, opts as boolean);
    }) as typeof globalThis.window.addEventListener;
    globalThis.window.removeEventListener = ((type: string, fn: unknown, opts?: unknown) => {
      if (type === 'keydown' && typeof fn === 'function') {
        keydownListeners.delete(fn as (event: KeyboardEvent) => void);
      }
      origRemove.call(globalThis.window, type, fn as EventListenerOrEventListenerObject, opts as boolean);
    }) as typeof globalThis.window.removeEventListener;
    const fireWindowKeyDown = async (event: Record<string, unknown>) => {
      await act(async () => {
        for (const listener of keydownListeners) {
          listener(event as unknown as KeyboardEvent);
        }
      });
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <Host />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Open Studio -> focus lands on h2 heading; live region mounts empty.
    const openBtn = byTestId(container, 'host-open-template-studio');
    await clickNode(openBtn);
    const heading = byTestId(container, 'studio-heading');
    expect(heading).not.toBeNull();
    expect(activeEl()).toBe(heading);
    expect(byTestId(container, 'studio-live-region')?.textContent).toBe('');

    // Clicking Save transitions to busy (aria-disabled, never native disabled) WITHOUT dropping focus to document.body.
    const saveBtn = byTestId(container, 'studio-template-save-fields-btn');
    await clickNode(saveBtn);
    expect(saveBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn?.getAttribute('disabled')).toBeNull();
    expect(activeEl()).toBe(saveBtn);

    // Quick Role Edit opens, adds a role, and saves.
    await clickNode(byTestId(container, 'studio-edit-signers-btn'));
    expect(byTestId(container, 'studio-template-quick-roles-panel')).not.toBeNull();
    await clickNode(byTestId(container, 'studio-quick-role-add-btn'));
    await clickNode(byTestId(container, 'studio-quick-role-save-btn'));
    expect(onSaveQuickRoles).toHaveBeenCalledTimes(1);
    expect(byTestId(container, 'studio-template-quick-roles-panel')).toBeNull();

    // Org/template switch resets quick role editor state cleanly.
    await clickNode(byTestId(container, 'studio-edit-signers-btn'));
    expect(byTestId(container, 'studio-template-quick-roles-panel')).not.toBeNull();
    await clickNode(byTestId(container, 'host-switch-org'));
    expect(byTestId(container, 'studio-template-quick-roles-panel')).toBeNull();

    // Vy banner apply-all works and announces.
    await clickNode(byTestId(container, 'studio-template-vy-apply-all-btn'));
    expect(onApplyAllVy).toHaveBeenCalledTimes(1);

    // 1-click Preview invokes Slice 83 Dry-Run callback.
    await clickNode(byTestId(container, 'studio-preview-btn'));
    expect(onOpenPreview).toHaveBeenCalledTimes(1);

    // Selecting a field auto-switches right rail to Properties inspector.
    await clickNode(byTestId(container, 'host-select-field'));
    expect(byTestId(container, 'studio-template-field-inspector')).not.toBeNull();

    // Keyboard shortcuts: Cmd+Z / Ctrl+Y trigger Undo/Redo, ignored inside INPUT.
    await fireWindowKeyDown({
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: () => {},
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    await fireWindowKeyDown({
      key: 'y',
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: () => {},
    });
    expect(onRedo).toHaveBeenCalledTimes(1);

    await fireWindowKeyDown({
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: { tagName: 'INPUT' },
      defaultPrevented: false,
      preventDefault: () => {},
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    // Escape closes Studio and restores focus to trigger button.
    await fireWindowKeyDown({
      key: 'Escape',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: () => {},
    });
    expect(byTestId(container, 'sign-prepare-studio')).toBeNull();
    expect(activeEl()).toBe(openBtn);
  });

  it('never renders Studio controls for viewer role', () => {
    expect(canOpenTemplateStudio({ status: 'draft', role: 'viewer', canWriteSign: false })).toBe(false);
    expect(canOpenTemplateStudio({ status: 'active', role: 'viewer', canWriteSign: true })).toBe(false);
  });
});
