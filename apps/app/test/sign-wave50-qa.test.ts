// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS and confidential-doc guards, permission & scope
// fencing, bilingual VI/EN i18n parity (<=140-char copy ratchet), 375px mobile >=44px touch-target
// / wrapping / a11y, and 100% AI-off QA suite for eSign Wave 50A-50D (Wave 51E, Slice 178, #12918).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { act, createElement as h, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => createElement('div', rest, children),
    DialogHeader: pass('header'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('footer'),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'checkbox',
        disabled: Boolean(disabled),
        'aria-checked': String(Boolean(checked)),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  readVerifiedSession: vi.fn(async () => ({ token: 'tok', sessionId: 'sess-wave50-qa' })),
  subscribeSignAuthStateChange: vi.fn(() => () => {}),
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/toast.ts')>()),
  toast: vi.fn(() => 0),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');

const { SignerContactImportModal } = await import(
  '../src/components/sign/signer-contact-import-modal.tsx'
);
const {
  buildImportedSignerContacts,
  clearAllSignerContactBooks,
  detectImportDelimiter,
  executeScopedSignerContactImport,
  loadSavedSignerContacts,
  neutralizeContactText,
  parseAndValidateSignerContacts,
  saveImportedSignerContacts,
  shouldAbortContactImportSession,
  signerContactBookStorageKey,
} = await import('../src/features/sign/signer-contact-import.ts');

const { PostSignHandoverModal } = await import(
  '../src/components/sign/post-sign-handover-modal.tsx'
);
const {
  POST_SIGN_HANDOVER_DELIVERABLE_IDS,
  buildPostSignHandoverEmail,
  buildPostSignHandoverModel,
  buildPostSignHandoverZalo,
  isPostSignHandoverConfidential,
} = await import('../src/features/sign/post-sign-handover.ts');

const { SignerDeliveryHealthCard } = await import(
  '../src/components/sign/signer-delivery-health-card.tsx'
);
const {
  buildSafeDeliveryStatusSummary,
  computeDeliveryValidityWindow,
  computeSignerDeliveryHealth,
  isDeliveryHealthEligibleStatus,
  resolveSignerDeliveryChannel,
  resolveSignerLastActivity,
} = await import('../src/features/sign/signer-delivery-health.ts');

const { StudioAlignmentToolbar } = await import(
  '../src/components/sign/studio-alignment-toolbar.tsx'
);
const { STUDIO_ALIGNMENT_SHORTCUT_HINTS } = await import(
  '../src/features/sign/studio-field-alignment.ts'
);
const {
  STUDIO_FIELD_DUPLICATE_OFFSET_X,
  STUDIO_FIELD_DUPLICATE_OFFSET_Y,
  canCopyFieldToNextPage,
  copyStudioFieldToNextPage,
  duplicateStudioFieldOnSamePage,
  generateUniqueStudioFieldId,
} = await import('../src/features/sign/studio-field-duplicate.ts');

await bootstrapDom.teardownScopedDom();

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const NOW_MS = Date.parse('2026-12-25T05:00:00.000Z'); // 12:00 ICT on 25/12/2026
const XSS = '<script>alert(1)</script>';
const LONG_TITLE = `SuperLongUnbrokenContractTitle2026SuperLongUnbrokenContractTitle2026 ${XSS}`;
const SAMPLE_SEALED_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
const SAMPLE_SOURCE_SHA = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';

// Compute checksum-valid synthetic MSTs dynamically so no literal checksum-valid MSTs appear in fixtures.
function makeValidMst(prefix9: string): string {
  return `${prefix9}${String(enterpriseCheckDigit(prefix9))}`;
}

const VALID_MST = makeValidMst('012345678');
const VALID_BRANCH_MST = `${VALID_MST}-001`;
const INVALID_BRANCH_MST = `${VALID_MST}-000`;
const BAD_CHECKSUM_MST = `${VALID_MST.slice(0, 9)}${String((Number(VALID_MST[9]) + 1) % 10)}`;

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function renderLocaleStrict(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const intlErrors: string[] = [];
  const html = renderToStaticMarkup(
    h(IntlProvider, {
      locale,
      messages: catalog(locale),
      timeZone: 'Asia/Ho_Chi_Minh',
      onError: (err) => {
        intlErrors.push(err.message);
      },
      children: element,
    }),
  );
  expect(intlErrors, `Unexpected use-intl errors in locale=${locale}`).toEqual([]);
  return html;
}

function openingTag(html: string, testId: string): string {
  const tag = (html.match(/<[a-z][^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`data-testid="${testId}"`),
  );
  if (!tag) throw new Error(`Element not rendered: ${testId}`);
  return tag;
}

function assertPairedLabels(html: string, componentName: string): void {
  const labelForIds = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1] ?? ''));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/\baria-hidden="true"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    expect(
      Boolean((idMatch && labelForIds.has(idMatch[1] ?? '')) || /\baria-label="[^"]+"/.test(tag)),
      `${componentName}: unlabelled form control ${tag}`,
    ).toBe(true);
  }
}

function readNestedRecord(root: unknown, dotPath: string): Record<string, unknown> {
  let cursor: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Missing i18n subtree path: ${dotPath} (stopped at ${segment})`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (!cursor || typeof cursor !== 'object') {
    throw new Error(`Expected object at i18n subtree path: ${dotPath}`);
  }
  return cursor as Record<string, unknown>;
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, val] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, flattenLeaves(val as Record<string, unknown>, nextKey));
    } else if (typeof val === 'string') {
      out[nextKey] = val;
    } else {
      throw new Error(`Unexpected non-string i18n leaf at ${nextKey}`);
    }
  }
  return out;
}

function extractIcuPlaceholders(message: string): string[] {
  const matches = [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?=[},])/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeHandoverEnvelope(
  overrides: Partial<ComponentProps<typeof PostSignHandoverModal>['envelope']> = {},
): ComponentProps<typeof PostSignHandoverModal>['envelope'] {
  return {
    id: 'env-w50-handover',
    title: 'Hợp đồng cung cấp dịch vụ kế toán 2026',
    status: 'completed',
    sourceKind: 'standalone',
    sealStatus: 'sealed',
    sealedFileId: 'file-sealed-1',
    certificateFileId: 'file-cert-1',
    certificateCode: 'LUDY-2026-0088',
    sealedSha256: SAMPLE_SEALED_SHA,
    sourceSha256: SAMPLE_SOURCE_SHA,
    completedAt: '2026-12-25T03:30:00.000Z', // 10:30 GMT+7
    pageCount: 6,
    ...overrides,
  };
}

function makeDeliverySigner(
  overrides: Partial<ComponentProps<typeof SignerDeliveryHealthCard>['signers'][number]> = {},
): ComponentProps<typeof SignerDeliveryHealthCard>['signers'][number] {
  return {
    id: 'signer-1',
    name: 'Nguyễn Văn An',
    roleLabel: 'Bên B',
    signerRole: 'signer',
    routingOrder: 1,
    deliveryMode: 'link',
    email: 'an@example.vn',
    phone: '0901234567',
    status: 'pending',
    requireEmailOtp: false,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    otpVerifiedAt: null,
    tokenLastRemindedAt: null,
    preExpiryRemindedAt: null,
    lastAutoRemindedAt: null,
    preExpiryRemindStatus: null,
    ...overrides,
  };
}

function makeDraftField(
  overrides: Partial<DraftFieldPlacement> & Pick<DraftFieldPlacement, 'localId'>,
): DraftFieldPlacement {
  return {
    documentId: 'doc-1',
    docIndex: 1,
    pageNumber: 1,
    signerId: 'signer-1',
    fieldType: 'signature',
    xNorm: 0.2,
    yNorm: 0.3,
    wNorm: 0.24,
    hNorm: 0.08,
    label: 'Chữ ký đại diện',
    required: true,
    proposedByAi: false,
    fieldKey: null,
    fontSizePt: null,
    prefillValue: null,
    options: null,
    condition: null,
    formula: null,
    validation: null,
    ...overrides,
  };
}

type ToolbarProps = ComponentProps<typeof StudioAlignmentToolbar>;

function makeToolbarProps(overrides: Partial<ToolbarProps> = {}): ToolbarProps {
  return {
    selectedCount: 1,
    samePageCount: 2,
    canAlign: false,
    canDuplicate: true,
    canCopyToNextPage: true,
    onSelectAllOnPage: vi.fn(),
    onAlignLeft: vi.fn(),
    onAlignTop: vi.fn(),
    onMatchWidth: vi.fn(),
    onDuplicate: vi.fn(),
    onCopyToNextPage: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function mount(element: ReactElement, locale: 'vi' | 'en' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const render = (next: ReactElement) => {
    act(() => {
      root.render(
        h(IntlProvider, {
          locale,
          messages: catalog(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
          children: next,
        }),
      );
    });
  };
  render(element);
  const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
  const click = async (testId: string) => {
    const node = find(testId);
    expect(node, `Missing ${testId}`).not.toBeNull();
    await act(async () => {
      node?.focus();
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  };
  const setInput = async (testId: string, nextValue: string) => {
    const node = find(testId);
    expect(node, `Missing ${testId}`).not.toBeNull();
    await act(async () => {
      if (node!.tagName === 'INPUT' && node!.type === '') {
        node!.type = 'text';
      }
      valueSetter.call(node!, nextValue);
      node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
  };
  return { body, render, find, click, setInput };
}

describe('Wave 51E QA (1): Signer contact CSV/TSV import & Vietnam MST bulk validator (50A, #12859) (#12918)', () => {
  it('parses CSV/TSV, validates 10/13-digit Vietnam MSTs, neutralizes XSS/formulas, and deduplicates', () => {
    const tsv = [
      'Họ tên\tEmail\tSố điện thoại\tChức vụ\tCông ty\tMST',
      `Nguyễn Minh Anh\tanh@example.com\t0901234567\tGiám đốc\tCông ty A\t${VALID_MST}`,
      `=CMD|calc <b>Trần Bình</b>\tbinh@example.com\t0912345678\tKế toán\tChi nhánh 1\t${VALID_BRANCH_MST}`,
      `Lê Cảnh báo\tcanhbao@example.com\t0987654321\tPhó GĐ\tCông ty B\t${BAD_CHECKSUM_MST}`,
      `Phạm Trùng Lô\tanh@example.com\t0909000111\tNhân viên\tCông ty A\t${VALID_MST}`,
      `Hoàng Đã Có\texisting@example.com\t0909000222\tĐối tác\tCông ty C\t${VALID_MST}`,
      `Đỗ Sai Chi Nhánh\tsai@example.com\t0909000333\tĐối tác\tCông ty D\t${INVALID_BRANCH_MST}`,
      `Vũ Cá Nhân CCCD\tcccd@example.com\t0909000444\tCá nhân\t\t001234567890`,
    ].join('\n');

    expect(detectImportDelimiter(tsv)).toBe('\t');
    const result = parseAndValidateSignerContacts(tsv, {
      existingEmails: ['existing@example.com'],
    });

    expect(result.hasHeaderRow).toBe(true);
    expect(result.totalRows).toBe(7);
    expect(result.validCount).toBe(3);
    expect(result.duplicateCount).toBe(2);
    expect(result.errorCount).toBe(2);
    expect(result.warningCount).toBe(1);

    const row1 = result.rows[0]!;
    expect(row1.mst).toBe(VALID_MST);
    expect(row1.mstKind).toBe('enterprise');
    expect(row1.mstChecksumValid).toBe(true);

    const row2 = result.rows[1]!;
    expect(row2.name).toBe('CMD|calc Trần Bình');
    expect(row2.mst).toBe(VALID_BRANCH_MST);
    expect(row2.mstKind).toBe('branch');

    const row3 = result.rows[2]!;
    expect(row3.status).toBe('valid');
    expect(row3.mstChecksumValid).toBe(false);
    expect(row3.warnings.map((w) => w.code)).toContain('mst_checksum_warning');

    expect(result.rows[3]!.duplicateSource).toBe('batch');
    expect(result.rows[4]!.duplicateSource).toBe('existing');
    expect(result.rows[5]!.errors[0]?.mstErrorCode).toBe('invalid_branch_suffix');
    expect(result.rows[6]!.errors[0]?.mstErrorCode).toBe('individual_not_allowed');

    expect(neutralizeContactText(`=HYPERLINK("http://x") ${XSS}`)).toBe('HYPERLINK("http://x") alert(1)');
  });

  it('enforces org/user localStorage isolation and #12657 session fencing', async () => {
    domHarness.installScopedDom();
    const memoryStorage = createMemoryStorage();
    Object.defineProperty(globalThis.window, 'localStorage', {
      configurable: true,
      value: memoryStorage,
    });

    expect(signerContactBookStorageKey('Acme', 'User-1')).toBe('ludy:sign:signer-contact-book:v1:acme:user-1');
    expect(signerContactBookStorageKey('', 'User-1')).toBeNull();

    const parsed = parseAndValidateSignerContacts(
      `Name,Email,MST\nNguyễn An,an@example.com,${VALID_MST}`,
    );
    const contacts = buildImportedSignerContacts(parsed.validRows, '2026-12-25T05:00:00.000Z');
    const saved = saveImportedSignerContacts('acme', 'user-1', contacts);
    expect(saved.persisted).toBe(true);
    expect(saved.addedCount).toBe(1);
    expect(loadSavedSignerContacts('acme', 'user-1')).toHaveLength(1);
    expect(loadSavedSignerContacts('other-org', 'user-1')).toEqual([]);
    expect(loadSavedSignerContacts('acme', 'user-2')).toEqual([]);

    clearAllSignerContactBooks();
    expect(loadSavedSignerContacts('acme', 'user-1')).toEqual([]);

    expect(shouldAbortContactImportSession('SIGNED_OUT', null, 'sess-1')).toBe(true);
    expect(shouldAbortContactImportSession('TOKEN_REFRESHED', 'sess-1', 'sess-1')).toBe(false);
    expect(shouldAbortContactImportSession('SIGNED_IN', 'sess-2', 'sess-1')).toBe(true);
    expect(shouldAbortContactImportSession('SIGNED_IN', 'sess-1', 'sess-1')).toBe(false);

    let scopeActive = true;
    const aborted = await executeScopedSignerContactImport({
      contacts,
      isScopeCurrent: () => scopeActive,
      persist: async () => {
        scopeActive = false;
        return { addedCount: 1 };
      },
    });
    expect(aborted.status).toBe('aborted');
  });

  it('previews rows, filters by status, and imports only valid contacts in SignerContactImportModal', async () => {
    const onImportContacts = vi.fn(async (items: readonly unknown[]) => ({
      addedCount: items.length,
    }));
    const { find, click, setInput } = mount(
      h(SignerContactImportModal, {
        open: true,
        onOpenChange: vi.fn(),
        orgSlug: 'acme',
        userId: 'user-1',
        onImportContacts,
      }),
    );

    await setInput(
      'signer-contact-import-textarea',
      [
        'Name,Email,MST',
        `Nguyễn An,an@example.com,${VALID_MST}`,
        `Sai Email,not-an-email,${VALID_MST}`,
      ].join('\n'),
    );

    expect(find('signer-contact-import-count-valid')?.textContent).toContain('1');
    expect(find('signer-contact-import-count-error')?.textContent).toContain('1');

    await click('signer-contact-import-filter-error');
    expect(find('signer-contact-import-row-1')).toBeNull();
    expect(find('signer-contact-import-row-2')).not.toBeNull();

    await click('signer-contact-import-submit-btn');
    expect(onImportContacts).toHaveBeenCalledTimes(1);
    expect(onImportContacts.mock.calls[0]?.[0]).toHaveLength(1);
  });
});

describe('Wave 51E QA (2): Post-sign handover checklist & Email/Zalo composer (50B, #12860) (#12918)', () => {
  it('computes 5 deliverables, excludes approvers/cc, and never promotes sourceSha256 as sealedSha256', () => {
    const model = buildPostSignHandoverModel({
      envelope: makeHandoverEnvelope(),
      signers: [
        { id: 's1', name: 'Trần Minh Quân', signerRole: 'signer', status: 'signed' },
        { id: 's2', name: 'Lê Duyệt', signerRole: 'approver', status: 'signed' },
        { id: 's3', name: 'Kế toán CC', signerRole: 'cc', status: 'signed' },
      ],
      orgName: 'Công ty Cổ phần Sao Việt',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });

    expect(model.deliverables.map((d) => d.id)).toEqual([...POST_SIGN_HANDOVER_DELIVERABLE_IDS]);
    expect(model.readyCount).toBe(5);
    expect(model.signedParties).toEqual(['Trần Minh Quân']);
    expect(model.completedAtIct).toBe('25/12/2026 10:30 (GMT+7)');
    expect(model.verifyUrl).toContain(`#sha256=${SAMPLE_SEALED_SHA}`);

    const unsealed = buildPostSignHandoverModel({
      envelope: makeHandoverEnvelope({
        sealStatus: 'pending',
        sealedFileId: null,
        sealedSha256: null,
        sourceSha256: SAMPLE_SOURCE_SHA,
      }),
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });
    expect(unsealed.documentSha256).toBeNull();
    expect(unsealed.deliverables.find((d) => d.id === 'sha256_seal')?.ready).toBe(false);
  });

  it('redacts hr_contract and meeting_minutes details from Zalo copy in VI and EN with zero em/en dashes', () => {
    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      expect(isPostSignHandoverConfidential(sourceKind)).toBe(true);
      const model = buildPostSignHandoverModel({
        envelope: makeHandoverEnvelope({
          sourceKind,
          title: 'HĐLĐ Lương Thưởng Bí Mật 2026',
          certificateCode: 'CONF-2026-9999',
        }),
        orgName: 'Sao Việt',
        origin: 'https://app.ludy.vn',
        locale: 'vi',
      });

      for (const locale of ['vi', 'en'] as const) {
        const zalo = buildPostSignHandoverZalo(model, {
          locale,
          recipientName: 'Chị Lan',
          customNote: 'Mức lương 50 triệu',
        });
        expect(zalo.confidentialRedacted).toBe(true);
        expect(zalo.fits).toBe(true);
        expect(zalo.text).not.toContain('HĐLĐ Lương Thưởng Bí Mật 2026');
        expect(zalo.text).not.toContain('CONF-2026-9999');
        expect(zalo.text).not.toContain('Mức lương 50 triệu');
        expect(zalo.text).not.toContain(SAMPLE_SEALED_SHA.slice(0, 12));
        expect(zalo.text).not.toContain('https://app.ludy.vn');
        expect(zalo.text).not.toMatch(/[\u2013\u2014]/);

        const email = buildPostSignHandoverEmail(model, {
          locale,
          recipientName: 'Chị Lan',
          customNote: 'Ghi chú bàn giao',
        });
        expect(email.fullText).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });

  it('switches language, copies email/zalo matching preview, and keeps confidential Zalo redacted in modal', async () => {
    const copied: string[] = [];
    const onCopyText = vi.fn(async (text: string) => {
      copied.push(text);
      return true;
    });
    const { find, click } = mount(
      h(PostSignHandoverModal, {
        open: true,
        onOpenChange: vi.fn(),
        envelope: makeHandoverEnvelope({
          sourceKind: 'hr_contract',
          title: 'HĐLĐ Nguyễn Thị Mật',
          certificateCode: 'HR-2026-0077',
        }),
        orgName: 'Sao Việt',
        origin: 'https://app.ludy.vn',
        onCopyText,
      }),
    );

    expect(find('sign-post-sign-handover-zalo-confidential-alert')).not.toBeNull();
    await click('sign-post-sign-handover-copy-zalo-btn');
    await click('sign-post-sign-handover-lang-en');
    await click('sign-post-sign-handover-copy-email-btn');

    expect(copied).toHaveLength(2);
    expect(copied[0]).not.toContain('HĐLĐ Nguyễn Thị Mật');
    expect(copied[0]).not.toContain('HR-2026-0077');
    expect(copied[1]).toContain('Subject: Handover of completed document:');
    expect(find('sign-post-sign-handover-status')).not.toBeNull();
  });
});

describe('Wave 51E QA (3): Per-signer delivery channel & link health card (50C, #12861) (#12918)', () => {
  it('computes sequential turns, channels, ICT activity, validity window, and link permissions', () => {
    expect(isDeliveryHealthEligibleStatus('sent')).toBe(true);
    expect(isDeliveryHealthEligibleStatus('in_progress')).toBe(true);
    for (const status of ['draft', 'completed', 'declined', 'voided', 'expired']) {
      expect(isDeliveryHealthEligibleStatus(status), status).toBe(false);
    }

    const signers = [
      makeDeliverySigner({
        id: 's-signed',
        name: 'Trần Bích',
        routingOrder: 1,
        deliveryMode: 'email',
        status: 'signed',
        signedAt: '2026-12-25T02:30:00.000Z',
      }),
      makeDeliverySigner({
        id: 's-next',
        name: 'Lê Châu',
        routingOrder: 2,
        deliveryMode: 'link',
        status: 'pending',
        preExpiryRemindedAt: '2026-12-25T04:00:00.000Z',
      }),
      makeDeliverySigner({
        id: 's-inperson',
        name: 'Phạm Dũng',
        routingOrder: 2,
        deliveryMode: 'email',
        inPerson: true,
        status: 'viewed',
        viewedAt: '2026-12-25T04:15:00.000Z',
      }),
      makeDeliverySigner({
        id: 's-locked',
        name: 'Nội bộ Khác',
        routingOrder: 3,
        deliveryMode: 'email',
        status: 'pending',
        userId: 'other-user',
        preExpiryRemindStatus: 'bounced',
      }),
      makeDeliverySigner({
        id: 's-cc',
        name: 'Kế toán CC',
        signerRole: 'cc',
        routingOrder: 4,
        deliveryMode: 'email',
        status: 'pending',
      }),
    ];

    expect(resolveSignerDeliveryChannel(signers[2]!)).toBe('in_person');
    expect(resolveSignerLastActivity(signers[1]!, 'vi').kind).toBe('reminded');
    expect(computeDeliveryValidityWindow('2026-12-25T11:00:00.000Z', 'vi', NOW_MS)).toMatchObject({
      kind: 'hours',
      hoursRemaining: 6,
      isExpiringSoon: true,
    });

    const health = computeSignerDeliveryHealth({
      envelopeTitle: 'Hợp đồng thuê kho',
      status: 'in_progress',
      routingMode: 'sequential',
      sourceKind: 'standalone',
      expiresAt: '2026-12-27T05:00:00.000Z',
      signers,
      canManageLinks: true,
      currentUserId: 'current-user',
      locale: 'vi',
      nowMs: NOW_MS,
    });

    expect(health.eligible).toBe(true);
    expect(health.ccCount).toBe(1);
    expect(health.totalActionable).toBe(4);
    expect(health.rows.find((r) => r.id === 's-signed')?.statusPill).toBe('signed');
    expect(health.rows.find((r) => r.id === 's-next')?.statusPill).toBe('next_in_order');
    expect(health.rows.find((r) => r.id === 's-next')?.canCopyLink).toBe(true);
    expect(health.rows.find((r) => r.id === 's-locked')?.canCopyLink).toBe(false);
    expect(health.rows.find((r) => r.id === 's-locked')?.deliveryIssue).toBe(true);

    const summary = buildSafeDeliveryStatusSummary({
      envelopeTitle: 'Hợp đồng thuê kho',
      model: health,
      locale: 'vi',
    });
    expect(summary.allowed).toBe(true);
    expect(summary.text).toContain('1/4 đã ký');
    expect(summary.text).not.toMatch(/https?:\/\//);
    expect(summary.text).not.toMatch(/[\u2013\u2014]/);
  });

  it('blocks status summary on confidential docs and announces minted_copy_failed recovery in DOM', async () => {
    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const confHealth = computeSignerDeliveryHealth({
        envelopeTitle: 'Hồ sơ bảo mật',
        status: 'sent',
        routingMode: 'parallel',
        sourceKind,
        signers: [makeDeliverySigner()],
        canManageLinks: true,
        locale: 'vi',
        nowMs: NOW_MS,
      });
      expect(confHealth.confidentialSharingReminder).toBe(true);
      expect(
        buildSafeDeliveryStatusSummary({
          envelopeTitle: 'Hồ sơ bảo mật',
          model: confHealth,
          locale: 'vi',
        }),
      ).toEqual({ allowed: false, text: '' });
    }

    const onCopySignerLink = vi.fn(async () => 'minted_copy_failed' as const);
    const { find, click } = mount(
      h(SignerDeliveryHealthCard, {
        orgSlug: 'acme',
        envelopeId: 'env-1',
        envelopeTitle: 'HĐLĐ Nhân sự',
        status: 'sent',
        routingMode: 'parallel',
        sourceKind: 'hr_contract',
        signers: [makeDeliverySigner({ id: 's-hr', name: 'Trần Nhân Sự' })],
        canManageLinks: true,
        onCopySignerLink,
        nowMs: NOW_MS,
      }),
    );

    expect(find('signer-delivery-copy-summary')).toBeNull();
    expect(find('signer-delivery-confidential-reminder')).not.toBeNull();
    await click('signer-delivery-copy-link-s-hr');
    expect(onCopySignerLink).toHaveBeenCalledWith('s-hr');
    expect(find('signer-delivery-health-live')?.textContent).toContain('liên kết mới');
  });
});

describe('Wave 51E QA (4): Prepare Studio field duplication & copy-to-next-page (50D, #12862) (#12918)', () => {
  it('duplicates on same page with clamped offset and copies to next page with unique IDs and keys', () => {
    const base = makeDraftField({
      localId: 'sig-1',
      pageNumber: 1,
      xNorm: 0.72,
      yNorm: 0.88,
      wNorm: 0.24,
      hNorm: 0.1,
      fieldKey: 'chu_ky_dai_dien',
      proposedByAi: true,
    });

    expect(generateUniqueStudioFieldId(['sig-1', 'dup-sig-1'], 'sig-1')).toBe('dup-sig-2');

    const duplicated = duplicateStudioFieldOnSamePage(base, ['sig-1'], {
      existingFieldKeys: ['chu_ky_dai_dien'],
    });
    expect(duplicated.localId).toBe('dup-sig-1');
    expect(duplicated.pageNumber).toBe(1);
    expect(duplicated.signerId).toBe(base.signerId);
    expect(duplicated.fieldType).toBe(base.fieldType);
    expect(duplicated.proposedByAi).toBe(false);
    expect(duplicated.fieldKey).not.toBe(base.fieldKey);
    expect(duplicated.xNorm).toBeGreaterThanOrEqual(0);
    expect(duplicated.yNorm).toBeGreaterThanOrEqual(0);
    expect(duplicated.xNorm + duplicated.wNorm).toBeLessThanOrEqual(1);
    expect(duplicated.yNorm + duplicated.hNorm).toBeLessThanOrEqual(1);

    const interior = makeDraftField({ localId: 'sig-mid', xNorm: 0.2, yNorm: 0.3, pageNumber: 1 });
    const shifted = duplicateStudioFieldOnSamePage(interior, ['sig-mid']);
    expect(shifted.xNorm).toBeCloseTo(0.2 + STUDIO_FIELD_DUPLICATE_OFFSET_X, 6);
    expect(shifted.yNorm).toBeCloseTo(0.3 + STUDIO_FIELD_DUPLICATE_OFFSET_Y, 6);

    expect(canCopyFieldToNextPage(interior, 3)).toBe(true);
    expect(canCopyFieldToNextPage(interior, 1)).toBe(false);
    expect(canCopyFieldToNextPage({ pageNumber: 3 }, 3)).toBe(false);

    const copied = copyStudioFieldToNextPage(base, 3, ['sig-1', 'dup-sig-1'], {
      existingFieldKeys: ['chu_ky_dai_dien'],
    });
    expect(copied).not.toBeNull();
    expect(copied?.localId).toBe('dup-sig-2');
    expect(copied?.pageNumber).toBe(2);
    expect(copied?.xNorm).toBeCloseTo(base.xNorm, 6);
    expect(copied?.yNorm).toBeCloseTo(base.yNorm, 6);
    expect(copied?.proposedByAi).toBe(false);

    expect(copyStudioFieldToNextPage({ ...base, pageNumber: 3 }, 3, ['sig-1'])).toBeNull();
  });

  it('keeps copy-to-next-page and duplicate buttons focusable but inert when unavailable', async () => {
    const props = makeToolbarProps({ canDuplicate: false, canCopyToNextPage: false });
    const { find, click, render } = mount(h(StudioAlignmentToolbar, props));

    for (const testId of ['studio-duplicate-field-btn', 'studio-copy-next-page-btn']) {
      expect(find(testId)?.getAttribute('aria-disabled'), testId).toBe('true');
      expect(find(testId)?.hasAttribute('disabled'), `${testId} must stay focusable`).toBe(false);
      await click(testId);
    }
    expect(props.onDuplicate).not.toHaveBeenCalled();
    expect(props.onCopyToNextPage).not.toHaveBeenCalled();

    render(h(StudioAlignmentToolbar, { ...props, canDuplicate: true, canCopyToNextPage: true }));
    await click('studio-duplicate-field-btn');
    await click('studio-copy-next-page-btn');
    expect(props.onDuplicate).toHaveBeenCalledTimes(1);
    expect(props.onCopyToNextPage).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 51E QA (5): Bilingual VI/EN i18n parity, <=140-char copy ratchet & zero dashes across Wave 50A-50D (#12918)', () => {
  it('enforces VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');
    let totalVerifiedKeys = 0;

    for (const subtreePath of [
      'sign.signer.contactImport',
      'sign.postSignHandover',
      'sign.deliveryHealth',
      'sign.prepareStudio.selectionBar',
    ]) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(Object.keys(enLeaves).sort());

      for (const key of viKeys) {
        const viVal = viLeaves[key] ?? '';
        const enVal = enLeaves[key] ?? '';
        for (const [locale, value] of [
          ['VI', viVal],
          ['EN', enVal],
        ] as const) {
          const label = `${locale} ${subtreePath}.${key}`;
          expect(value.trim().length, `Empty value at ${label}`).toBeGreaterThan(0);
          expect(value.length, `Copy ratchet (>140 chars) exceeded at ${label}: ${value}`).toBeLessThanOrEqual(140);
          expect(value, `Em/en dash found in ${label}`).not.toMatch(/[\u2013\u2014]/);
        }
        expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${subtreePath}.${key}`).toEqual(
          extractIcuPlaceholders(enVal),
        );
        totalVerifiedKeys += 1;
      }
    }

    // 172 leaves across the 4 Wave 50 subtrees: a dropped subtree fails here.
    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(170);
  });
});

describe('Wave 51E QA (6): 375px mobile >=44px touch targets, wrapping, labels & XSS in VI and EN (#12918)', () => {
  const surfaces: readonly {
    name: string;
    element: () => ReactElement;
    minControls: number;
    wrapping: readonly string[];
    markers: readonly string[];
    hostile?: boolean;
  }[] = [
    {
      name: 'SignerContactImportModal (open)',
      element: () =>
        h(SignerContactImportModal, {
          open: true,
          onOpenChange: vi.fn(),
          orgSlug: 'acme',
          userId: 'user-1',
        }),
      minControls: 3,
      wrapping: ['signer-contact-import-textarea', 'signer-contact-import-empty'],
      markers: ['signer-contact-import-modal', 'signer-contact-import-file-btn', 'signer-contact-import-submit-btn'],
    },
    {
      name: 'PostSignHandoverModal (standalone sealed + hostile title)',
      element: () =>
        h(PostSignHandoverModal, {
          open: true,
          onOpenChange: vi.fn(),
          envelope: makeHandoverEnvelope({ title: LONG_TITLE }),
          signers: [{ id: 's1', name: LONG_TITLE, signerRole: 'signer', status: 'signed' }],
          orgName: 'Sao Việt',
          origin: 'https://app.ludy.vn',
        }),
      minControls: 7,
      wrapping: [
        'sign-post-sign-handover-title',
        'sign-post-sign-handover-completed-at',
        'sign-post-sign-handover-note-input',
        'sign-post-sign-handover-zalo-preview',
      ],
      markers: [
        'sign-post-sign-handover-modal',
        'sign-post-sign-handover-checklist',
        'sign-post-sign-handover-email-preview',
        'sign-post-sign-handover-copy-verify-btn',
      ],
      hostile: true,
    },
    {
      name: 'PostSignHandoverModal (confidential hr_contract)',
      element: () =>
        h(PostSignHandoverModal, {
          open: true,
          onOpenChange: vi.fn(),
          envelope: makeHandoverEnvelope({ sourceKind: 'hr_contract', title: 'HĐLĐ Nhân sự 2026' }),
          orgName: 'Sao Việt',
          origin: 'https://app.ludy.vn',
        }),
      minControls: 7,
      wrapping: ['sign-post-sign-handover-title', 'sign-post-sign-handover-zalo-preview'],
      markers: ['sign-post-sign-handover-zalo-confidential-alert'],
    },
    {
      name: 'SignerDeliveryHealthCard (hostile signer + link copy)',
      element: () =>
        h(SignerDeliveryHealthCard, {
          orgSlug: 'acme',
          envelopeId: 'env-w50',
          envelopeTitle: LONG_TITLE,
          status: 'in_progress',
          routingMode: 'sequential',
          sourceKind: 'standalone',
          expiresAt: '2026-12-27T05:00:00.000Z',
          signers: [
            makeDeliverySigner({
              id: 's-hostile',
              name: LONG_TITLE,
              roleLabel: LONG_TITLE,
              email: 'superlongunbrokenaddress2026@example.vn',
              status: 'pending',
            }),
          ],
          canManageLinks: true,
          onCopySignerLink: vi.fn(async () => true),
          nowMs: NOW_MS,
        }),
      minControls: 2,
      wrapping: ['signer-delivery-activity-s-hostile'],
      markers: [
        'signer-delivery-health-card',
        'signer-delivery-progress-badge',
        'signer-delivery-validity-badge',
        'signer-delivery-copy-summary',
        'signer-delivery-copy-link-s-hostile',
      ],
      hostile: true,
    },
    {
      name: 'StudioAlignmentToolbar (copy-to-next-page + shortcuts open)',
      element: () => h(StudioAlignmentToolbar, makeToolbarProps({ shortcutsOpen: true })),
      minControls: 9,
      wrapping: [
        'studio-field-align-bar',
        'studio-duplicate-field-btn',
        'studio-copy-next-page-btn',
        'studio-shortcuts-popover',
      ],
      markers: [
        'role="toolbar"',
        'flex-wrap',
        'max-w-[calc(100vw-2rem)]',
        ...STUDIO_ALIGNMENT_SHORTCUT_HINTS.map((hint) => `studio-shortcut-hint-${hint.id}`),
      ],
    },
  ];

  it.each(surfaces)('$name', ({ name, element, minControls, wrapping, markers, hostile }) => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocaleStrict(element(), locale);
      const label = `${name} (${locale})`;
      expect(html, `${label} leaked unescaped markup`).not.toContain('<script');
      if (hostile) expect(html, `${label} dropped the user text`).toContain('&lt;script&gt;');
      for (const marker of markers) {
        expect(html, `${label} missing marker ${marker}`).toContain(marker);
      }
      for (const testId of wrapping) {
        expect(openingTag(html, testId), `${label} ${testId} must wrap`).toContain('[overflow-wrap:anywhere]');
      }
      assertPairedLabels(html, label);

      const controls = (html.match(/<(?:button|a|input)\b[^>]*>/g) ?? []).filter(
        (tag) => !/\baria-hidden="true"/.test(tag) && !/\brole="checkbox"/.test(tag),
      );
      expect(controls.length, `${label} control count`).toBeGreaterThanOrEqual(minControls);
      for (const tag of controls) {
        expect(/[\s"]min-h-11(?=[\s"])/.test(tag), `${label} control lacks a 44px touch target: ${tag}`).toBe(true);
      }
    }
  });

  it('keeps 375px containers shrinkable with min-w-0 and 44px deliverable rows', () => {
    const handoverHtml = renderLocaleStrict(surfaces[1]!.element());
    expect(openingTag(handoverHtml, 'sign-post-sign-handover-modal')).toContain('min-w-0');
    for (const id of POST_SIGN_HANDOVER_DELIVERABLE_IDS) {
      expect(openingTag(handoverHtml, `sign-post-sign-handover-item-${id}`)).toContain('min-h-11');
    }

    const deliveryHtml = renderLocaleStrict(surfaces[3]!.element());
    expect(openingTag(deliveryHtml, 'signer-delivery-health-card')).toContain('min-w-0');

    const importHtml = renderLocaleStrict(surfaces[0]!.element());
    expect(openingTag(importHtml, 'signer-contact-import-modal')).toContain('min-w-0');
  });
});

describe('Wave 51E QA (7): 100% AI-off deterministic parity across Wave 50A-50D modules (#12918)', () => {
  it('contains no LLM, AI availability, or network dependency in any Wave 50A-50D module', () => {
    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
      /\borpc\b/,
      /\bsignApi\b/,
    ];
    for (const relPath of [
      'features/sign/signer-contact-import.ts',
      'components/sign/signer-contact-import-modal.tsx',
      'features/sign/post-sign-handover.ts',
      'components/sign/post-sign-handover-modal.tsx',
      'features/sign/signer-delivery-health.ts',
      'components/sign/signer-delivery-health-card.tsx',
      'features/sign/studio-field-duplicate.ts',
      'components/sign/studio-alignment-toolbar.tsx',
    ]) {
      const source = fs.readFileSync(path.join(APP_SRC_DIR, relPath), 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(false);
      }
    }
  });

  it('returns the same output for the same input with zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 50 helpers');
    });
    try {
      const run = () => {
        const imported = parseAndValidateSignerContacts(
          `Name,Email,MST\nNguyễn An,an@example.com,${VALID_MST}`,
        );
        const handoverModel = buildPostSignHandoverModel({
          envelope: makeHandoverEnvelope(),
          origin: 'https://app.ludy.vn',
          locale: 'vi',
        });
        const deliveryHealth = computeSignerDeliveryHealth({
          envelopeTitle: 'Hợp đồng thuê kho',
          status: 'in_progress',
          routingMode: 'sequential',
          sourceKind: 'standalone',
          expiresAt: '2026-12-27T05:00:00.000Z',
          signers: [makeDeliverySigner()],
          canManageLinks: true,
          locale: 'vi',
          nowMs: NOW_MS,
        });
        const baseField = makeDraftField({ localId: 'f-1' });
        return {
          imported,
          email: buildPostSignHandoverEmail(handoverModel, { locale: 'vi' }),
          zalo: buildPostSignHandoverZalo(handoverModel, { locale: 'vi' }),
          deliveryHealth,
          deliverySummary: buildSafeDeliveryStatusSummary({
            envelopeTitle: 'Hợp đồng thuê kho',
            model: deliveryHealth,
            locale: 'vi',
          }),
          duplicated: duplicateStudioFieldOnSamePage(baseField, ['f-1']),
          copiedNext: copyStudioFieldToNextPage(baseField, 3, ['f-1']),
        };
      };
      expect(run()).toEqual(run());
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
