// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, prototype/XSS/CSV-formula safety, decimal.js money,
// bilingual VI/EN i18n parity, 375px mobile >=44px touch-target/a11y, and 100% AI-off QA suite
// for eSign Waves 42 and 43 (Wave 44E, Slice 143, #12564).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { SIGN_STARTER_TEMPLATE_KINDS } from '@ludy/kernel-contract';
import { SignBulkPreflightPanel } from '../src/components/sign/SignBulkPreflightPanel.tsx';
import { SignBulkTeamPicker } from '../src/components/sign/SignBulkTeamPicker.tsx';
import { SignCeremonyStepper } from '../src/components/sign/SignCeremonyStepper.tsx';
import { SignStudioRoleBalanceBar } from '../src/components/sign/SignStudioRoleBalanceBar.tsx';
import {
  SignTemplateHealthBadge,
  SignTemplateHealthCallout,
  SignTemplateHealthEmptyState,
  SignTemplateNeedsReviewFilterChip,
} from '../src/components/sign/SignTemplateHealthBadge.tsx';
import {
  ACTING_DELEGATE_PRESETS,
  ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS,
  formatActingDelegateMemoSummary,
  formatActingDelegateRoleLabel,
  formatActingDelegateRoleLabelWithMeta,
  isActingDelegateWindowInvalid,
  parseActingDelegateRoleLabel,
  summarizeActingDelegateSigners,
} from '../src/features/sign/acting-delegate.ts';
import {
  analyzeBulkPreflight,
  buildPreflightErrorRowsCsv,
  cleanBulkDraftRows,
  escapePreflightCsvCell,
} from '../src/features/sign/bulk-csv-preflight.ts';
import {
  buildTeamBulkDraftRows,
  countTeamMembersByRole,
  filterTeamMembers,
  normalizeTeamMembers,
  selectTeamRosterIds,
  type BulkTeamMemberCandidate,
} from '../src/features/sign/bulk-team-roster.ts';
import {
  buildCeremonyStepperState,
  hasCeremonySharedSummary,
} from '../src/features/sign/ceremony-stepper.ts';
import {
  buildEnvelopeCoverSheet,
  formatCoverSheetMoney,
  redactCoverSheetText,
  type CoverSheetEnvelopeLike,
  type CoverSheetSignerLike,
} from '../src/features/sign/envelope-cover-sheet.ts';
import {
  SIGNATURE_CAPTION_MAX_CHARS,
  composeSignatureCaption,
  computeSignatureCaptionLayout,
  sanitizeSignatureCaption,
} from '../src/features/sign/signature-caption.ts';
import {
  compareStudioFieldsForJump,
  computeStudioRoleBalance,
  normalizeStudioSignerRole,
} from '../src/features/sign/studio-role-balance.ts';
import {
  evaluateTemplateHealth,
  filterTemplatesNeedingReview,
  shouldPollTemplateList,
  summarizeLibraryHealth,
  type TemplateHealthInput,
} from '../src/features/sign/template-health.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignCaSettingsResult } from '../src/lib/sign-api.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  clientForOrg: () => ({}),
  orglessClient: {},
  getCurrentOrg: () => 'acme',
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  apiFetch: vi.fn(),
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  type DialogProps = Record<string, unknown> & { children?: ReactNode; open?: boolean };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: DialogProps) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: DialogProps) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

const { SignEnvelopeCoverSheetDialog } = await import(
  '../src/components/sign/SignEnvelopeCoverSheetDialog.tsx'
);
const { SignaturePadModal } = await import('../src/components/sign/signature-pad-modal.tsx');
const { isSignerWorkspaceMemberRole, mergeSignerDirectoryOptions } = await import(
  '../src/components/sign/signer-panel.tsx'
);
const { SignStarterGallery } = await import('../src/components/sign/sign-starter-gallery.tsx');
const { SignSettingsView, buildLiveCredentials, canManageSignCa } = await import(
  '../src/routes/sign-settings.tsx'
);

const NOW_MS = Date.parse('2026-12-24T12:00:00.000Z');
const DAY_MS = 86_400_000;
const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    h(IntlProvider, {
      locale,
      messages: catalog(locale),
      timeZone: 'Asia/Ho_Chi_Minh',
      children: element,
    }),
  );
}

function extractButtonOpeningTags(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

function extractHtmlIds(html: string): string[] {
  return [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1] ?? '').filter(Boolean);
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
  const matches = [...message.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeCoverEnvelope(overrides: Partial<CoverSheetEnvelopeLike> = {}): CoverSheetEnvelopeLike {
  return {
    id: overrides.id ?? 'env-cover-1',
    title: overrides.title ?? 'Hợp đồng cung cấp dịch vụ kế toán 2026',
    status: overrides.status ?? 'completed',
    sourceKind: overrides.sourceKind ?? 'standalone',
    routingMode: overrides.routingMode ?? 'sequential',
    sealStatus: overrides.sealStatus ?? 'sealed',
    pageCount: overrides.pageCount ?? 4,
    certificateCode: overrides.certificateCode ?? 'LD-2026-8899',
    sealedSha256: overrides.sealedSha256 ?? 'a'.repeat(64),
    createdAt: overrides.createdAt ?? '2026-12-20T02:00:00.000Z',
    sentAt: overrides.sentAt ?? '2026-12-20T03:00:00.000Z',
    completedAt: overrides.completedAt ?? '2026-12-21T09:30:00.000Z',
    ...overrides,
  };
}

function makeTemplateHealthInput(overrides: Partial<TemplateHealthInput> = {}): TemplateHealthInput {
  return {
    id: overrides.id ?? 'tpl-1',
    status: overrides.status ?? 'active',
    inspectStatus: overrides.inspectStatus ?? 'passed',
    roleCount: overrides.roleCount ?? 1,
    nonCcRoleCount: overrides.nonCcRoleCount ?? 1,
    signerRoleCount: overrides.signerRoleCount ?? 1,
    signerRolesWithoutFields: overrides.signerRolesWithoutFields ?? 0,
    signerRolesWithoutSignature: overrides.signerRolesWithoutSignature ?? 0,
    anyDocumentInspectFailed: overrides.anyDocumentInspectFailed ?? false,
    anyDocumentInspectPending: overrides.anyDocumentInspectPending ?? false,
    fieldCount: overrides.fieldCount ?? 2,
    directLink: overrides.directLink ?? null,
    createdAt: overrides.createdAt ?? new Date(NOW_MS - 15 * DAY_MS).toISOString(),
    updatedAt: overrides.updatedAt ?? new Date(NOW_MS - 5 * DAY_MS).toISOString(),
    ...overrides,
  };
}

describe('Wave 44E QA (1): Ceremony Stepper (42A) + Filing Cover Sheet (42B) & Acting Delegate (43D) integration (#12564)', () => {
  it('transitions ceremony stepper cleanly across consent -> fill -> submit, approver mode, and clamped counts', () => {
    const step1 = buildCeremonyStepperState({
      consentChecked: false,
      requiredFieldProgress: {
        total: 3,
        completed: 0,
        remaining: 3,
        isComplete: false,
        firstIncompleteField: { id: 'f-1' } as never,
      },
      canSubmit: false,
    });
    expect(step1.activeStepId).toBe('consent');
    expect(step1.activeStepIndex).toBe(1);
    expect(step1.steps[0].badgeKind).toBe('required');
    expect(step1.steps[1].status).toBe('upcoming');
    expect(step1.steps[2].isCompleted).toBe(false);

    const step2 = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: {
        total: 3,
        completed: 1,
        remaining: 2,
        isComplete: false,
        firstIncompleteField: { id: 'f-2' } as never,
      },
      canSubmit: false,
      hasSharedSummary: true,
    });
    expect(step2.activeStepId).toBe('fill');
    expect(step2.activeStepIndex).toBe(2);
    expect(step2.steps[0].isCompleted).toBe(true);
    expect(step2.steps[1].badgeKind).toBe('field_progress');
    expect(step2.steps[1].nextFieldId).toBe('f-2');
    expect(step2.hasSharedSummary).toBe(true);

    const step3 = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: {
        total: 0,
        completed: 0,
        remaining: 0,
        isComplete: true,
        firstIncompleteField: null,
      },
      canSubmit: true,
      isApproverCeremony: true,
    });
    expect(step3.activeStepId).toBe('submit');
    expect(step3.activeStepIndex).toBe(3);
    expect(step3.steps[1].badgeKind).toBe('no_fields');
    expect(step3.steps[2].badgeKind).toBe('ready');
    expect(step3.isApproverCeremony).toBe(true);

    const clamped = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: {
        total: Number.NaN,
        completed: -5,
        remaining: Number.POSITIVE_INFINITY,
        isComplete: true,
        firstIncompleteField: null,
      },
      canSubmit: false,
      submitting: true,
    });
    expect(clamped.steps[1].totalCount).toBe(0);
    expect(clamped.steps[1].completedCount).toBe(0);
    expect(clamped.steps[2].badgeKind).toBe('submitting');

    expect(hasCeremonySharedSummary(null)).toBe(false);
    expect(hasCeremonySharedSummary({ summaryText: '   ', keyTerms: [] } as never)).toBe(false);
    expect(
      hasCeremonySharedSummary({
        summaryText: 'Tóm tắt điều khoản thanh toán',
        keyTerms: [],
      } as never),
    ).toBe(true);
  });

  it('integrates KT./TL. acting delegates into Filing Cover Sheet, protects confidential envelopes, redacts secrets, and formats decimal.js money', () => {
    const ktRole = formatActingDelegateRoleLabel({
      mode: 'kt',
      principalTitle: 'Giám đốc',
      delegateTitle: 'Phó Giám đốc',
      authorizationRef: 'GUQ 15/2026',
      validFrom: '2026-01-01',
      validUntil: '2026-12-31',
    });
    const signers: readonly CoverSheetSignerLike[] = [
      {
        id: 's-1',
        name: 'Nguyễn Văn An',
        roleLabel: ktRole,
        signerRole: 'signer',
        routingOrder: 1,
        status: 'signed',
        signedAt: '2026-12-21T09:00:00.000Z',
        otpVerifiedAt: '2026-12-21T08:59:00.000Z',
      },
      {
        id: 's-2',
        name: 'Trần Thị Bình',
        roleLabel: 'Kế toán trưởng',
        signerRole: 'approver',
        routingOrder: 2,
        status: 'signed',
        signedAt: '2026-12-21T09:15:00.000Z',
      },
    ];

    const model = buildEnvelopeCoverSheet({
      envelope: makeCoverEnvelope({
        title: 'Hợp đồng dịch vụ https://app.ludy.vn/-/sign#secret-tok?otp=123456',
      }),
      signers,
      contractValue: { amount: '9007199254740993.50', currency: 'VND' },
      deposit: {
        amountMode: 'fixed',
        amount: '25000000',
        currency: 'VND',
        signerProofFilename: 'unc-123.pdf',
      },
      orgName: 'Công ty TNHH Bình An',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
      generatedAtIso: '2026-12-24T12:00:00.000Z',
    });

    expect(model.actingDelegateCount).toBe(1);
    expect(model.signers[0]?.actingDelegate?.mode).toBe('kt');
    expect(model.signers[0]?.actingDelegate?.authorizationRef).toBe('GUQ 15/2026');
    expect(model.title).not.toContain('secret-tok');
    expect(model.title).not.toContain('123456');
    expect(model.financials?.contractValueDecimal).toBe('9007199254740993.5');
    expect(model.financials?.depositProofRecorded).toBe(true);
    expect(model.verifyQrUrl).toContain('https://app.ludy.vn/-/sign/verify#sha256=');

    for (const confidentialKind of ['hr_contract', 'meeting_minutes'] as const) {
      const confModel = buildEnvelopeCoverSheet({
        envelope: makeCoverEnvelope({
          sourceKind: confidentialKind,
          sharedSummary: { summaryText: 'Lương bí mật 50.000.000 VND', keyTerms: [{ label: 'Lương', value: '50M' }] },
        }),
        signers,
        contractValue: { amount: '50000000', currency: 'VND' },
        deposit: { amountMode: 'fixed', amount: '5000000', currency: 'VND' },
        locale: 'vi',
      });
      expect(confModel.isConfidential).toBe(true);
      expect(confModel.financials).toBeNull();
      expect(confModel.approvedSummary).toBeNull();
    }

    expect(formatCoverSheetMoney('-100', 'VND', 'vi')).toBeNull();
    expect(formatCoverSheetMoney('NaN', 'VND', 'vi')).toBeNull();
    expect(formatCoverSheetMoney('1500000', 'VND', 'vi')).toContain('1.500.000');

    const redacted = redactCoverSheetText(
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc_def-123 OTP: 849201 https://app.ludy.vn/-/sign/d#tok',
    );
    expect(redacted).not.toContain('eyJhbGci');
    expect(redacted).not.toContain('849201');
    expect(redacted).not.toContain('/-/sign/d#tok');
  });
});

describe('Wave 44E QA (2): Template Health Badges (42C) + Studio Role Balance (42E) (#12564)', () => {
  it('evaluates template library health issues, stale threshold, archived exclusion, and polling', () => {
    const okTpl = makeTemplateHealthInput({ id: 'tpl-ok' });
    const failedTpl = makeTemplateHealthInput({
      id: 'tpl-fail',
      inspectStatus: 'failed',
      anyDocumentInspectFailed: true,
      signerRolesWithoutSignature: 1,
      directLink: { enabled: true },
      updatedAt: new Date(NOW_MS - 120 * DAY_MS).toISOString(),
    });
    const archivedTpl = makeTemplateHealthInput({
      id: 'tpl-arch',
      status: 'archived',
      inspectStatus: 'failed',
    });

    const summary = summarizeLibraryHealth([okTpl, failedTpl, archivedTpl], { nowMs: NOW_MS });
    expect(summary.okCount).toBe(1);
    expect(summary.needsReviewCount).toBe(1);
    expect(summary.archivedCount).toBe(1);
    expect(summary.issueCounts.inspection_failed).toBe(1);
    expect(summary.issueCounts.missing_signature_field).toBe(1);
    expect(summary.issueCounts.stale_template).toBe(1);

    const failedHealth = evaluateTemplateHealth(failedTpl, { nowMs: NOW_MS });
    expect(failedHealth.needsReview).toBe(true);
    expect(failedHealth.primaryIssue?.code).toBe('inspection_failed');

    const reviewOnly = filterTemplatesNeedingReview([okTpl, failedTpl, archivedTpl], summary.healthById);
    expect(reviewOnly.map((t) => t.id)).toEqual(['tpl-fail']);

    expect(shouldPollTemplateList({ items: [{ status: 'active', inspectStatus: 'pending' }] })).toBe(2000);
    expect(shouldPollTemplateList({ items: [{ status: 'active', inspectStatus: 'passed' }] })).toBe(false);
    expect(shouldPollTemplateList(null)).toBe(false);
  });

  it('computes studio role balance warnings strictly for signer roles and sorts multi-doc jump fields', () => {
    expect(normalizeStudioSignerRole('approver')).toBe('approver');
    expect(normalizeStudioSignerRole('cc')).toBe('cc');
    expect(normalizeStudioSignerRole('unknown')).toBe('signer');

    const balance = computeStudioRoleBalance({
      signers: [
        { id: 'sig-1', name: 'Nguyễn Văn An', signerRole: 'signer', routingOrder: 1 },
        { id: 'sig-2', name: 'Trần Thị Bình', signerRole: 'signer', routingOrder: 2 },
        { id: 'app-1', name: 'Lê Hoàng Cường', signerRole: 'approver', routingOrder: 3 },
        { id: 'cc-1', name: 'Phòng Kế toán', signerRole: 'cc', routingOrder: 4 },
      ],
      fields: [
        { localId: 'f-2', signerId: 'sig-1', fieldType: 'text', pageNumber: 2, required: true, yNorm: 0.2 },
        { localId: 'f-1', signerId: 'sig-1', fieldType: 'signature', pageNumber: 1, required: true, yNorm: 0.8 },
        { localId: 'f-3', signerId: 'sig-1', fieldType: 'formula', pageNumber: 1, required: true, yNorm: 0.1 },
      ],
    });

    expect(balance.totalPlacedFields).toBe(3);
    expect(balance.allSignersCovered).toBe(false);
    expect(balance.warningSignerIds).toEqual(['sig-2']);
    expect(balance.ccEntries.map((e) => e.signerId)).toEqual(['cc-1']);

    const sig1 = balance.entries.find((e) => e.signerId === 'sig-1');
    const app1 = balance.entries.find((e) => e.signerId === 'app-1');
    expect(sig1?.requiredFields).toBe(2);
    expect(sig1?.signatureFields).toBe(1);
    expect(sig1?.firstFieldId).toBe('f-3');
    expect(app1?.hasZeroFieldWarning).toBe(false);

    expect(
      compareStudioFieldsForJump(
        { localId: 'a', signerId: 's', fieldType: 'signature', pageNumber: 1, docIndex: 1, yNorm: 0.2, xNorm: 0.5 },
        { localId: 'b', signerId: 's', fieldType: 'signature', pageNumber: 1, docIndex: 2, yNorm: 0.1, xNorm: 0.1 },
      ),
    ).toBeLessThan(0);
  });
});

describe('Wave 44E QA (3): Bulk CSV Preflight (42D) + All-Staff Policy Batch (43B) cross-feature pipeline (#12564)', () => {
  it('runs team roster normalization -> filter -> selection -> bulk draft rows -> CSV preflight -> auto-clean -> formula-safe error CSV', () => {
    const rawMembers: readonly BulkTeamMemberCandidate[] = [
      { userId: 'u-1', email: '  an@example.com ', displayName: '  Nguyễn   Văn An ', role: 'owner' },
      { userId: 'u-2', email: 'binh@example.com', displayName: 'Trần Thị Bình', role: 'member' },
      { userId: 'u-3', email: 'AN@EXAMPLE.COM', displayName: 'An Duplicate', role: 'member' },
      { userId: 'u-4', email: 'bad-email', displayName: '=SUM(A1:A2)', role: 'viewer' },
    ];

    const normalized = normalizeTeamMembers(rawMembers);
    expect(normalized.members.length).toBe(3);
    expect(normalized.skippedDuplicateEmails).toBe(1);

    const roleCounts = countTeamMembersByRole(normalized.members);
    expect(roleCounts).toEqual({ all: 3, owner: 1, admin: 0, member: 1, viewer: 1 });

    const diacriticMatch = filterTeamMembers(normalized.members, { role: 'all', search: 'tran thi binh' });
    expect(diacriticMatch.map((m) => m.userId)).toEqual(['u-2']);

    const capped = selectTeamRosterIds({
      allMembers: normalized.members,
      filteredMembers: normalized.members,
      selectedIds: [],
      action: 'select_all_active',
      maxRecipients: 2,
    });
    expect(capped.selectedIds).toEqual(['u-1', 'u-2']);
    expect(capped.capped).toBe(true);
    expect(capped.skippedOverCap).toBe(1);

    const built = buildTeamBulkDraftRows({
      members: normalized.members,
      selectedIds: ['u-1', 'u-2', 'u-4'],
    });
    expect(built.rows.length).toBe(3);

    const report = analyzeBulkPreflight({
      rows: built.rows,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });
    expect(report.totalRows).toBe(3);
    expect(report.errorRows).toBe(1);
    expect(report.extraWhitespaceRows).toBe(1);
    expect(report.canAutoClean).toBe(true);

    const cleaned = cleanBulkDraftRows(built.rows);
    expect(cleaned.changed).toBe(true);
    expect(cleaned.rows[0]?.name).toBe('Nguyễn Văn An');
    expect(cleaned.rows[0]?.email).toBe('an@example.com');

    const errorCsv = buildPreflightErrorRowsCsv({
      report,
      locale: 'vi',
      formatIssue: (issue) => issue.code,
    });
    expect(errorCsv.startsWith('\uFEFF')).toBe(true);
    expect(errorCsv).toContain("'=SUM(A1:A2)");
    expect(errorCsv).toContain('invalid_email');

    expect(escapePreflightCsvCell('=1+1')).toBe('"\'=1+1"');
    expect(escapePreflightCsvCell('@cmd')).toBe('"\'@cmd"');
    expect(escapePreflightCsvCell('+84 912 345 678')).toBe('"+84 912 345 678"');
    expect(escapePreflightCsvCell('-123.45')).toBe('"-123.45"');
  });

  it('guards team roster counts and mergeOverrides against Object.prototype pollution keys', () => {
    const poisoned = [
      { userId: 'constructor', email: 'c@example.com', displayName: 'Constructor User', role: 'constructor' as never },
      { userId: 'toString', email: 't@example.com', displayName: 'ToString User', role: 'member' as const },
    ];

    const counts = countTeamMembersByRole(poisoned);
    expect(counts.all).toBe(2);
    expect(counts.member).toBe(1);
    expect(Object.hasOwn(counts, 'constructor')).toBe(false);

    const built = buildTeamBulkDraftRows({
      members: poisoned,
      selectedIds: ['constructor', 'toString'],
      mergeOverrides: {},
    });
    expect(built.rows[0]?.mergeValues).toEqual({});
    expect(built.rows[1]?.mergeValues).toEqual({});
  });
});

describe('Wave 44E QA (4): Team Member Picker (43A) + KT./TL. Acting Delegate (43D) (#12564)', () => {
  it('merges workspace team members ahead of past signers and CRM contacts while preserving phone numbers', () => {
    expect(isSignerWorkspaceMemberRole('owner')).toBe(true);
    expect(isSignerWorkspaceMemberRole('viewer')).toBe(true);
    expect(isSignerWorkspaceMemberRole('superadmin')).toBe(false);
    expect(isSignerWorkspaceMemberRole(null)).toBe(false);

    const merged = mergeSignerDirectoryOptions(
      [{ name: 'Nguyễn Văn An', email: 'an@example.com', phone: '0909123456' }],
      [{ name: 'Khách hàng CRM', email: 'crm@example.com', phone: '0900000111' }],
      [{ userId: 'u-1', displayName: 'Nguyễn Văn An', email: 'AN@EXAMPLE.COM', role: 'admin' }],
    );

    const teamEntry = merged.find((o) => o.email?.toLowerCase() === 'an@example.com');
    expect(teamEntry?.source).toBe('team');
    expect(teamEntry?.memberRole).toBe('admin');
    expect(teamEntry?.phone).toBe('0909123456');
    expect(merged.some((o) => o.source === 'crm' && o.email === 'crm@example.com')).toBe(true);
  });

  it('round-trips all 4 KT./TL. acting delegate presets, enforces 100-char cap, and flags invalid date windows', () => {
    expect(ACTING_DELEGATE_PRESETS.length).toBe(4);

    for (const preset of ACTING_DELEGATE_PRESETS) {
      const formatted = formatActingDelegateRoleLabel({
        mode: preset.mode,
        principalTitle: preset.principalTitle,
        delegateTitle: preset.delegateTitle,
        authorizationRef: 'GUQ 08/2026',
        validFrom: '2026-01-01',
        validUntil: '2026-12-31',
      });
      expect(formatted.length).toBeLessThanOrEqual(ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS);
      const parsed = parseActingDelegateRoleLabel(formatted);
      expect(parsed?.mode).toBe(preset.mode);
      expect(parsed?.principalTitle).toBe(preset.principalTitle);
      expect(parsed?.authorizationRef).toBe('GUQ 08/2026');
      expect(formatActingDelegateMemoSummary(parsed!, 'vi')).toContain('GUQ 08/2026');
      expect(formatActingDelegateMemoSummary(parsed!, 'en')).toContain('GUQ 08/2026');
    }

    const longResult = formatActingDelegateRoleLabelWithMeta({
      mode: 'tl',
      principalTitle: 'Tổng Giám đốc Điều hành Khu vực Đông Nam Á và Miền Nam',
      delegateTitle: 'Phó Tổng Giám đốc Thường trực Phụ trách Tài chính Kế toán',
      authorizationRef: 'GUQ-2026-999999',
    });
    expect(longResult.formatted.length).toBeLessThanOrEqual(ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS);
    expect(longResult.truncated).toBe(true);

    expect(isActingDelegateWindowInvalid('2026-12-31', '2026-01-01')).toBe(true);
    expect(isActingDelegateWindowInvalid('2026-01-01', '2026-12-31')).toBe(false);

    const summary = summarizeActingDelegateSigners([
      { roleLabel: 'KT. Giám đốc - Phó Giám đốc' },
      { roleLabel: 'TL. Giám đốc - Trưởng phòng Nhân sự' },
      { roleLabel: 'Kế toán trưởng' },
    ]);
    expect(summary.count).toBe(2);
    expect(summary.hasKt).toBe(true);
    expect(summary.hasTl).toBe(true);
  });
});

describe('Wave 44E QA (5): Saved Signature Caption (43C), Internal Starter Pack (43E), & Personal CA Settings UI (43-CA) (#12564)', () => {
  it('sanitizes bidi/control chars in signature captions, scales font layout, and escapes XSS in SignaturePadModal SSR', () => {
    const dirty = 'Giám đốc\u202E\u200B\x07 - Phòng Kinh doanh   Miền Nam';
    const clean = sanitizeSignatureCaption(dirty);
    expect(clean).toBe('Giám đốc - Phòng Kinh doanh Miền Nam');
    expect(clean).not.toContain('\u202E');

    const overlong = sanitizeSignatureCaption('A'.repeat(120));
    expect(overlong.length).toBe(SIGNATURE_CAPTION_MAX_CHARS);

    expect(composeSignatureCaption('Kế toán trưởng', 'Phòng Tài chính')).toBe(
      'Kế toán trưởng - Phòng Tài chính',
    );
    expect(composeSignatureCaption('Giám đốc', '')).toBe('Giám đốc');

    const layout = computeSignatureCaptionLayout({
      caption: 'Phó Tổng Giám đốc Thường trực - Phòng Tài chính Kế toán',
    });
    expect(layout.hasCaption).toBe(true);
    expect(layout.captionBandHeight).toBeGreaterThan(0);

    const xssHtml = renderLocale(
      h(SignaturePadModal, {
        open: true,
        defaultName: 'Nguyễn Văn An',
        defaultCaption: '<script>alert(1)</script> - Phòng IT',
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }),
      'vi',
    );
    expect(xssHtml).not.toContain('<script>alert(1)</script>');
    expect(xssHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(xssHtml).toContain('[overflow-wrap:anywhere]');
  });

  it('verifies all 5 Wave 43E internal employee starter templates in contract and SignStarterGallery SSR', () => {
    const internalKinds = [
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ] as const;

    for (const kind of internalKinds) {
      expect(SIGN_STARTER_TEMPLATE_KINDS).toContain(kind);
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const galleryHtml = renderLocale(
      h(
        QueryClientProvider,
        { client: qc },
        h(SignStarterGallery, { defaultExpanded: true }),
      ),
      'vi',
    );
    for (const kind of internalKinds) {
      expect(galleryHtml).toContain(`starter-install-${kind}`);
    }
  });

  it('enforces member vs org scope permissions, unique HTML IDs, password masking, and credential validation in Personal CA Settings UI', () => {
    expect(canManageSignCa('owner')).toBe(true);
    expect(canManageSignCa('admin')).toBe(true);
    expect(canManageSignCa('member')).toBe(false);
    expect(canManageSignCa('viewer')).toBe(false);

    const emptyForm = {
      label: '',
      certRef: '',
      spId: '',
      spPassword: '',
      clientId: '',
      clientSecret: '',
      clientKey: '',
      userId: '',
      profileId: '',
      serialNumber: '',
      username: '',
      password: '',
      taxCode: '',
      baseUrl: '',
    };
    expect(buildLiveCredentials('vnpt_smartca', emptyForm)).toBeNull();
    expect(
      buildLiveCredentials('vnpt_smartca', {
        ...emptyForm,
        spId: ' sp-1 ',
        spPassword: 'secret-value',
        userId: ' 0101234567 ',
      }),
    ).toEqual({
      provider: 'vnpt_smartca',
      spId: 'sp-1',
      spPassword: 'secret-value',
      userId: '0101234567',
    });

    const settings: SignCaSettingsResult = {
      liveCaEnabled: true,
      brokerAvailable: true,
      connections: [],
    };

    const memberEditableHtml = renderLocale(
      h(SignSettingsView, { role: 'member', scope: 'member', settings }),
      'vi',
    );
    expect(memberEditableHtml).toContain('sign-member-ca-settings-section');
    expect(memberEditableHtml).not.toContain('sign-member-ca-readonly-banner');
    expect(memberEditableHtml).toContain('type="password"');
    expect(memberEditableHtml).toContain('autoComplete="new-password"');

    const memberReadOnlyHtml = renderLocale(
      h(SignSettingsView, { role: 'viewer', scope: 'member', settings }),
      'vi',
    );
    expect(memberReadOnlyHtml).toContain('sign-member-ca-readonly-banner');

    const orgHtml = renderLocale(
      h(SignSettingsView, { role: 'owner', scope: 'org', settings }),
      'vi',
    );
    const orgIds = new Set(extractHtmlIds(orgHtml));
    const memberIds = extractHtmlIds(memberEditableHtml);
    const collisions = memberIds.filter((id) => orgIds.has(id));
    expect(collisions, `Duplicate HTML IDs between org and member CA views: ${collisions.join(', ')}`).toEqual([]);
  });
});

describe('Wave 44E QA (6): Bilingual VI/EN i18n parity & 375px mobile >=44px touch-target/a11y checks (#12564)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, and zero em dashes across all Wave 42-43 namespaces', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave42_43Subtrees = [
      'sign.ceremony.stepper',
      'sign.coverSheet',
      'sign.templates.health',
      'sign.bulk.preflight',
      'sign.prepareStudio.roleBalance',
      'sign.signer.actingDelegate',
      'sign.signer.directoryMemberRoles',
      'sign.bulk.teamRoles',
    ] as const;

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave42_43Subtrees) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      const enKeys = Object.keys(enLeaves).sort();

      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(enKeys);
      expect(viKeys.length, `Expected non-empty subtree ${subtreePath}`).toBeGreaterThan(0);

      for (const key of viKeys) {
        const viVal = viLeaves[key]!;
        const enVal = enLeaves[key]!;
        expect(viVal.trim().length, `Empty VI value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `Empty EN value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(
          extractIcuPlaceholders(viVal),
          `ICU placeholder mismatch at ${subtreePath}.${key}`,
        ).toEqual(extractIcuPlaceholders(enVal));
        expect(viVal, `Em dash found in VI ${subtreePath}.${key}`).not.toContain('\u2014');
        expect(enVal, `Em dash found in EN ${subtreePath}.${key}`).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    const individualKeys: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['sign.signer', ['directorySourceTeam', 'directorySearchPlaceholder']],
      ['sign.cloneDialog', ['directorySourceTeam']],
      [
        'sign.bulk',
        [
          'sourceTabTeam',
          'teamEmptyHint',
          'teamFilteredEmptyHint',
          'teamSearchLabel',
          'teamSearchPlaceholder',
          'teamRoleFilterLabel',
          'teamRoleAll',
          'teamSelectAllActive',
          'teamSelectFiltered',
          'teamClearSelection',
          'teamSelectedCount',
          'teamCapNotice',
        ],
      ],
      ['sign.ceremony', ['captionLabel', 'captionPlaceholder', 'captionHint']],
      [
        'sign.settings',
        [
          'signatureCaptionLabel',
          'signatureCaptionPlaceholder',
          'signatureCaptionHint',
          'signatureCaptionPreviewLabel',
        ],
      ],
      [
        'sign.ca',
        [
          'memberTitle',
          'memberSubtitle',
          'memberReadOnlyNotice',
          'applyPersonalPadesButton',
          'personalActiveProvider',
        ],
      ],
      ['sign.vnSmeStarterLibrary', ['categoryInternalTeam']],
      [
        'sign.drafter',
        ['categoryFilterLabel', 'categoryAll', 'categoryCommercial', 'categoryInternalTeam'],
      ],
    ];

    for (const [namespace, keys] of individualKeys) {
      const viRec = readNestedRecord(viCatalog, namespace);
      const enRec = readNestedRecord(enCatalog, namespace);
      for (const key of keys) {
        const viVal = viRec[key];
        const enVal = enRec[key];
        expect(typeof viVal, `Missing VI ${namespace}.${key}`).toBe('string');
        expect(typeof enVal, `Missing EN ${namespace}.${key}`).toBe('string');
        expect((viVal as string).trim().length).toBeGreaterThan(0);
        expect((enVal as string).trim().length).toBeGreaterThan(0);
        expect(extractIcuPlaceholders(viVal as string)).toEqual(extractIcuPlaceholders(enVal as string));
        expect(viVal as string).not.toContain('\u2014');
        expect(enVal as string).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(200);
  });

  it('verifies >=44px (min-h-11 / h-11) interactive touch targets, ARIA landmarks, and 375px wrap safety across all Wave 42-43 components in VI and EN', () => {
    const stepperState = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: {
        total: 2,
        completed: 1,
        remaining: 1,
        isComplete: false,
        firstIncompleteField: { id: 'f-1' } as never,
      },
      canSubmit: false,
      hasSharedSummary: true,
    });

    const failingHealth = evaluateTemplateHealth(
      makeTemplateHealthInput({
        id: 'tpl-long',
        inspectStatus: 'failed',
        anyDocumentInspectFailed: true,
        signerRolesWithoutSignature: 1,
        roles: [
          {
            id: 'r-1',
            signerRole: 'signer',
            roleLabel: 'SuperLongUnbrokenRoleLabelFor375pxMobileViewportOverflowCheck_2026',
          },
        ],
        fields: [],
      }),
      { nowMs: NOW_MS },
    );

    const preflightReport = analyzeBulkPreflight({
      rows: [
        {
          rowIndex: 1,
          name: 'UnbrokenVeryLongRecipientNameFor375pxViewportOverflowCheck2026',
          email: 'invalid-email-address-very-long-unbroken-token',
          phone: '',
          crmPartyId: null,
          mergeValues: {},
          rawCells: {},
        },
        {
          rowIndex: 2,
          name: '  Nguyễn Văn An  ',
          email: 'an@example.com',
          phone: '',
          crmPartyId: null,
          mergeValues: {},
          rawCells: {},
        },
      ],
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });

    const teamMembers: readonly BulkTeamMemberCandidate[] = [
      {
        userId: 'u-long',
        email: 'very.long.employee.email.address.for.375px.check@example.com',
        displayName: 'Nguyễn Văn An',
        role: 'member',
      },
    ];

    const caSettings: SignCaSettingsResult = {
      liveCaEnabled: true,
      brokerAvailable: true,
      connections: [],
    };

    const components: readonly {
      name: string;
      element: ReactElement;
      minButtons: number;
      requiredMarkers: readonly string[];
    }[] = [
      {
        name: 'SignCeremonyStepper',
        element: h(SignCeremonyStepper, {
          state: stepperState,
          onSelectStep: vi.fn(),
          onJumpToSharedSummary: vi.fn(),
        }),
        minButtons: 4,
        requiredMarkers: ['<nav', 'aria-current="step"', 'min-w-0', 'break-words'],
      },
      {
        name: 'SignEnvelopeCoverSheetDialog',
        element: h(SignEnvelopeCoverSheetDialog, {
          open: true,
          onOpenChange: vi.fn(),
          envelope: makeCoverEnvelope(),
          signers: [
            {
              id: 's-1',
              name: 'Nguyễn Văn An',
              roleLabel: 'KT. Giám đốc - Phó Giám đốc (GUQ 15/2026)',
              signerRole: 'signer',
              routingOrder: 1,
              status: 'signed',
            },
          ],
          origin: 'https://app.ludy.vn',
          generatedAtIso: '2026-12-24T12:00:00.000Z',
        }),
        minButtons: 3,
        requiredMarkers: ['sign-cover-sheet-acting-delegate-badge', '[overflow-wrap:anywhere]'],
      },
      {
        name: 'SignTemplateHealthBadge',
        element: h(SignTemplateHealthBadge, { health: failingHealth }),
        minButtons: 0,
        requiredMarkers: ['sr-only'],
      },
      {
        name: 'SignTemplateNeedsReviewFilterChip',
        element: h(SignTemplateNeedsReviewFilterChip, {
          active: true,
          onToggle: vi.fn(),
          needsReviewCount: 2,
          okCount: 5,
          visibleCount: 2,
          totalCount: 7,
        }),
        minButtons: 1,
        requiredMarkers: ['role="group"', 'aria-pressed="true"', 'role="status"', 'aria-live="polite"'],
      },
      {
        name: 'SignTemplateHealthEmptyState',
        element: h(SignTemplateHealthEmptyState, { onClearFilter: vi.fn() }),
        minButtons: 1,
        requiredMarkers: ['sign-tpl-health-clear-btn'],
      },
      {
        name: 'SignTemplateHealthCallout',
        element: h(SignTemplateHealthCallout, {
          health: failingHealth,
          templateTitle: 'Hợp đồng mẫu 2026',
          canOpenStudio: true,
          onFixInStudio: vi.fn(),
        }),
        minButtons: 1,
        requiredMarkers: ['sign-tpl-health-callout', '[overflow-wrap:anywhere]'],
      },
      {
        name: 'SignBulkPreflightPanel',
        element: h(SignBulkPreflightPanel, {
          report: preflightReport,
          onAutoClean: vi.fn(),
          onDownloadErrorCsv: vi.fn(),
        }),
        minButtons: 5,
        requiredMarkers: ['overflow-auto', '[overflow-wrap:anywhere]', 'role="region"'],
      },
      {
        name: 'SignStudioRoleBalanceBar',
        element: h(SignStudioRoleBalanceBar, {
          signers: [
            { id: 'sig-1', name: 'Nguyễn Văn An', signerRole: 'signer', routingOrder: 1 },
            { id: 'cc-1', name: 'Kế toán', signerRole: 'cc', routingOrder: 2 },
          ],
          fields: [],
          activeSignerId: 'sig-1',
          onSelectRole: vi.fn(),
        }),
        minButtons: 1,
        requiredMarkers: ['role="toolbar"', 'aria-orientation="horizontal"', 'overflow-x-auto', 'aria-pressed='],
      },
      {
        name: 'SignBulkTeamPicker',
        element: h(SignBulkTeamPicker, {
          members: teamMembers,
          skippedDuplicateEmails: 1,
          selectedIds: ['u-long'],
          roleFilter: 'member',
          onRoleFilterChange: vi.fn(),
          search: '',
          onSearchChange: vi.fn(),
          onSelectAllActive: vi.fn(),
          onSelectFiltered: vi.fn(),
          onClearSelection: vi.fn(),
          onToggleMember: vi.fn(),
          capHit: false,
          hasMergeVariables: true,
        }),
        minButtons: 3,
        requiredMarkers: ['flex-col', '[overflow-wrap:anywhere]', 'min-w-0'],
      },
      {
        name: 'SignaturePadModal',
        element: h(SignaturePadModal, {
          open: true,
          defaultName: 'Nguyễn Văn An',
          defaultCaption: 'Giám đốc - Phòng Điều hành',
          onOpenChange: vi.fn(),
          onConfirm: vi.fn(),
        }),
        minButtons: 4,
        requiredMarkers: ['signature-caption-live-preview', '[overflow-wrap:anywhere]'],
      },
      {
        name: 'SignSettingsView (member CA)',
        element: h(SignSettingsView, {
          role: 'member',
          scope: 'member',
          settings: caSettings,
        }),
        minButtons: 4,
        requiredMarkers: ['sign-member-ca-settings-section', 'type="password"', 'autoComplete="new-password"'],
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      for (const entry of components) {
        const html = renderLocale(entry.element, locale);
        expect(html.length, `${entry.name} (${locale}) should render non-empty markup`).toBeGreaterThan(0);

        for (const marker of entry.requiredMarkers) {
          expect(html, `${entry.name} (${locale}) missing marker ${marker}`).toContain(marker);
        }

        const buttonTags = extractButtonOpeningTags(html);
        expect(
          buttonTags.length,
          `${entry.name} (${locale}) expected at least ${entry.minButtons} buttons`,
        ).toBeGreaterThanOrEqual(entry.minButtons);

        for (const tag of buttonTags) {
          if (tag.includes('role="checkbox"')) {
            continue;
          }
          const has44pxTarget = /\b(?:min-h-11|h-11|max-md:min-h-11)\b/.test(tag);
          expect(
            has44pxTarget,
            `${entry.name} (${locale}) button lacks 44px mobile touch target (min-h-11/h-11): ${tag}`,
          ).toBe(true);
        }
      }
    }
  });
});

describe('Wave 44E QA (7): 100% AI-off deterministic parity across all Wave 42-43 modules (#12564)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across all Wave 42-43 helpers and pure UI components', () => {
    const wave42_43SourceFiles = [
      'features/sign/ceremony-stepper.ts',
      'features/sign/envelope-cover-sheet.ts',
      'features/sign/template-health.ts',
      'features/sign/bulk-csv-preflight.ts',
      'features/sign/studio-role-balance.ts',
      'features/sign/bulk-team-roster.ts',
      'features/sign/signature-caption.ts',
      'features/sign/acting-delegate.ts',
      'components/sign/SignCeremonyStepper.tsx',
      'components/sign/SignEnvelopeCoverSheetDialog.tsx',
      'components/sign/SignTemplateHealthBadge.tsx',
      'components/sign/SignBulkPreflightPanel.tsx',
      'components/sign/SignStudioRoleBalanceBar.tsx',
      'components/sign/SignBulkTeamPicker.tsx',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of wave42_43SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('produces identical deterministic outputs across repeated pure helper executions with zero network access', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 42-43 helpers');
    });

    try {
      const stepperInput = {
        consentChecked: true,
        requiredFieldProgress: {
          total: 2,
          completed: 1,
          remaining: 1,
          isComplete: false,
          firstIncompleteField: { id: 'f-1' } as never,
        },
        canSubmit: false,
      };
      expect(buildCeremonyStepperState(stepperInput)).toEqual(buildCeremonyStepperState(stepperInput));

      const tpl = makeTemplateHealthInput({ id: 'det-tpl', inspectStatus: 'failed', anyDocumentInspectFailed: true });
      expect(evaluateTemplateHealth(tpl, { nowMs: NOW_MS })).toEqual(
        evaluateTemplateHealth(tpl, { nowMs: NOW_MS }),
      );

      const members: readonly BulkTeamMemberCandidate[] = [
        { userId: 'u-1', email: 'an@example.com', displayName: 'Nguyễn Văn An', role: 'owner' },
      ];
      expect(normalizeTeamMembers(members)).toEqual(normalizeTeamMembers(members));

      const delegateInput = {
        mode: 'kt' as const,
        principalTitle: 'Giám đốc',
        delegateTitle: 'Phó Giám đốc',
        authorizationRef: 'GUQ 01/2026',
      };
      expect(formatActingDelegateRoleLabel(delegateInput)).toBe(formatActingDelegateRoleLabel(delegateInput));

      expect(computeSignatureCaptionLayout({ caption: 'Giám đốc - Phòng Kinh doanh' })).toEqual(
        computeSignatureCaptionLayout({ caption: 'Giám đốc - Phòng Kinh doanh' }),
      );

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
