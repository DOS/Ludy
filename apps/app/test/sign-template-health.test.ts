// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, mounted DOM, and i18n guardrail tests for Wave 42C (Slice 129):
// Template Library Health Badges & Needs-Review Filter (#12408).
import { readFileSync } from 'node:fs';
import { act, createElement, useMemo, useRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEMPLATE_STALE_THRESHOLD_DAYS,
  countTemplatesNeedingReview,
  evaluateTemplateHealth,
  evaluateTemplatesHealthMap,
  filterTemplatesNeedingReview,
  shouldPollTemplateList,
  summarizeLibraryHealth,
  type TemplateHealthInput,
} from '../src/features/sign/template-health.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  SignTemplateHealthBadge,
  SignTemplateHealthCallout,
  SignTemplateHealthEmptyState,
  SignTemplateNeedsReviewFilterChip,
} = await import('../src/components/sign/SignTemplateHealthBadge.tsx');

const NOW_ISO = '2026-12-24T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const DAY_MS = 86_400_000;

function isoDaysAgo(days: number): string {
  return new Date(NOW_MS - days * DAY_MS).toISOString();
}

function makeTemplate(overrides: Partial<TemplateHealthInput> = {}): TemplateHealthInput {
  return {
    id: 'tpl-default',
    status: 'active',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutFields: 0,
    signerRolesWithoutSignature: 0,
    anyDocumentInspectFailed: false,
    anyDocumentInspectPending: false,
    fieldCount: 4,
    directLink: null,
    createdAt: isoDaysAgo(20),
    updatedAt: isoDaysAgo(5),
    ...overrides,
  };
}

function renderWithIntl(element: ReturnType<typeof createElement>, locale: 'vi' | 'en'): string {
  return renderToStaticMarkup(
    createElement(IntlProvider, {
      locale,
      timeZone: 'Asia/Ho_Chi_Minh',
      messages: catalog(locale),
      children: element,
    }),
  );
}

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

describe('template-health deterministic evaluator (#12408)', () => {
  it('returns ready when server health counts or detail confirm full coverage, and ok for legacy summary without counts', () => {
    const serverCountReady = evaluateTemplateHealth(makeTemplate({ id: 'tpl-ready' }), { nowMs: NOW_MS });
    expect(serverCountReady.precision).toBe('detail');
    expect(serverCountReady.status).toBe('ready');
    expect(serverCountReady.needsReview).toBe(false);
    expect(serverCountReady.issues).toEqual([]);
    expect(serverCountReady.primaryIssue).toBeNull();
    expect(serverCountReady.daysSinceUpdate).toBe(5);

    const legacySummary = evaluateTemplateHealth(
      {
        id: 'tpl-legacy',
        status: 'active',
        inspectStatus: 'passed',
        roleCount: 2,
        nonCcRoleCount: 2,
        fieldCount: 4,
        directLink: null,
        createdAt: isoDaysAgo(20),
        updatedAt: isoDaysAgo(5),
      },
      { nowMs: NOW_MS },
    );
    expect(legacySummary.precision).toBe('summary');
    expect(legacySummary.status).toBe('ok');
    expect(legacySummary.needsReview).toBe(false);
  });

  it('never flags archived templates even when they have zero fields and are > 90 days old', () => {
    const result = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-archived',
        status: 'archived',
        roleCount: 0,
        nonCcRoleCount: 0,
        signerRoleCount: 0,
        signerRolesWithoutFields: 0,
        signerRolesWithoutSignature: 0,
        fieldCount: 0,
        directLink: { enabled: true },
        updatedAt: isoDaysAgo(200),
      }),
      { nowMs: NOW_MS },
    );
    expect(result.status).toBe('archived');
    expect(result.needsReview).toBe(false);
    expect(result.issues).toEqual([]);
    expect(result.primaryIssue).toBeNull();
  });

  it('treats field-less approver roles and approver-only templates as ready in BOTH list summary and detail paths', () => {
    // Signer with required signature + field-less approver (list summary)
    const signerPlusApproverList = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-signer-approver-list',
        roleCount: 2,
        nonCcRoleCount: 2,
        signerRoleCount: 1,
        signerRolesWithoutFields: 0,
        signerRolesWithoutSignature: 0,
        fieldCount: 1,
        directLink: { enabled: true },
      }),
      { nowMs: NOW_MS },
    );
    expect(signerPlusApproverList.status).toBe('ready');
    expect(signerPlusApproverList.needsReview).toBe(false);
    expect(signerPlusApproverList.issues).toEqual([]);

    // Signer with required signature + field-less approver (detail)
    const signerPlusApproverDetail = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-signer-approver-detail',
        roleCount: 2,
        nonCcRoleCount: 2,
        fieldCount: 1,
        directLink: { enabled: true },
        roles: [
          { id: 'r1', signerRole: 'signer', roleLabel: 'Khách hàng' },
          { id: 'r2', signerRole: 'approver', roleLabel: 'Giám đốc duyệt' },
        ],
        fields: [{ templateRoleId: 'r1', fieldType: 'signature', required: true }],
      }),
      { nowMs: NOW_MS },
    );
    expect(signerPlusApproverDetail.status).toBe('ready');
    expect(signerPlusApproverDetail.needsReview).toBe(false);
    expect(signerPlusApproverDetail.issues).toEqual([]);

    // Approver-only template with 0 fields (list summary)
    const approverOnlyList = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-approver-only-list',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 0,
        signerRolesWithoutFields: 0,
        signerRolesWithoutSignature: 0,
        fieldCount: 0,
        directLink: { enabled: true },
      }),
      { nowMs: NOW_MS },
    );
    expect(approverOnlyList.status).toBe('ready');
    expect(approverOnlyList.needsReview).toBe(false);
    expect(approverOnlyList.issues).toEqual([]);

    // Approver-only template with 0 fields (detail)
    const approverOnlyDetail = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-approver-only-detail',
        roleCount: 1,
        nonCcRoleCount: 1,
        fieldCount: 0,
        directLink: { enabled: true },
        roles: [{ id: 'r1', signerRole: 'approver', roleLabel: 'Kế toán trưởng duyệt' }],
        fields: [],
      }),
      { nowMs: NOW_MS },
    );
    expect(approverOnlyDetail.status).toBe('ready');
    expect(approverOnlyDetail.needsReview).toBe(false);
    expect(approverOnlyDetail.issues).toEqual([]);
  });

  it('produces identical issue codes in list summary and detail when 2 signers share 2 fields all on Signer A', () => {
    const listEval = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-skewed',
        roleCount: 2,
        nonCcRoleCount: 2,
        signerRoleCount: 2,
        signerRolesWithoutFields: 1,
        signerRolesWithoutSignature: 1,
        fieldCount: 2,
      }),
      { nowMs: NOW_MS },
    );
    const detailEval = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-skewed',
        roleCount: 2,
        nonCcRoleCount: 2,
        fieldCount: 2,
        roles: [
          { id: 'r1', signerRole: 'signer', roleLabel: 'Bên A' },
          { id: 'r2', signerRole: 'signer', roleLabel: 'Bên B' },
        ],
        fields: [
          { templateRoleId: 'r1', fieldType: 'signature', required: true },
          { templateRoleId: 'r1', fieldType: 'text', required: true },
        ],
      }),
      { nowMs: NOW_MS },
    );
    expect(listEval.status).toBe('needs_review');
    expect(detailEval.status).toBe('needs_review');
    expect(listEval.issues.map((i) => i.code)).toEqual(['missing_signature_field', 'unassigned_role']);
    expect(detailEval.issues.map((i) => i.code)).toEqual(['missing_signature_field', 'unassigned_role']);
    expect(listEval.issues[1]?.count).toBe(1);
    expect(detailEval.issues[1]?.roleLabels).toEqual(['Bên B']);
  });

  it('flags missing signature when signature is optional, accepts required stamp, and exempts CC roles', () => {
    const optionalSig = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-opt-sig',
        roles: [{ id: 'r1', signerRole: 'signer', roleLabel: 'Khách hàng' }],
        fields: [
          { templateRoleId: 'r1', fieldType: 'signature', required: false },
          { templateRoleId: 'r1', fieldType: 'text', required: true },
        ],
      }),
      { nowMs: NOW_MS },
    );
    expect(optionalSig.issues.map((i) => i.code)).toEqual(['missing_signature_field']);

    const stampAndCc = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-stamp-cc',
        roles: [
          { id: 'r1', signerRole: 'signer', roleLabel: 'Đại diện công ty' },
          { id: 'r2', signerRole: 'cc', roleLabel: 'Kế toán nhận bản sao' },
        ],
        fields: [{ templateRoleId: 'r1', fieldType: 'stamp', required: true }],
      }),
      { nowMs: NOW_MS },
    );
    expect(stampAndCc.status).toBe('ready');
    expect(stampAndCc.needsReview).toBe(false);

    const noRoles = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-no-roles',
        roleCount: 1,
        nonCcRoleCount: 0,
        signerRoleCount: 0,
        signerRolesWithoutFields: 0,
        signerRolesWithoutSignature: 0,
        fieldCount: 0,
      }),
      { nowMs: NOW_MS },
    );
    expect(noRoles.issues.map((i) => i.code)).toEqual(['unassigned_role']);
    expect(noRoles.issues[0]?.count).toBe(0);
  });

  it('flags direct_link_unready when direct link is enabled without ready fields, while draft, or before inspect pass', () => {
    const enabledNoFields = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-dl-empty',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        signerRolesWithoutFields: 1,
        signerRolesWithoutSignature: 1,
        fieldCount: 0,
        directLink: { enabled: true },
      }),
      { nowMs: NOW_MS },
    );
    expect(enabledNoFields.issues.map((i) => i.code)).toEqual([
      'missing_signature_field',
      'unassigned_role',
      'direct_link_unready',
    ]);

    const enabledDraft = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-dl-draft',
        status: 'draft',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        fieldCount: 2,
        directLink: { enabled: true },
      }),
      { nowMs: NOW_MS },
    );
    expect(enabledDraft.issues.map((i) => i.code)).toEqual(['direct_link_unready']);

    const enabledPendingInspect = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-dl-pending',
        status: 'active',
        inspectStatus: 'pending',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        fieldCount: 2,
        directLink: { enabled: true },
      }),
      { nowMs: NOW_MS },
    );
    expect(enabledPendingInspect.issues.map((i) => i.code)).toEqual(['direct_link_unready']);

    const enabledReady = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-dl-ready',
        status: 'active',
        inspectStatus: 'passed',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        fieldCount: 2,
        directLink: { enabled: true },
      }),
      { nowMs: NOW_MS },
    );
    expect(enabledReady.status).toBe('ready');
    expect(enabledReady.issues).toEqual([]);
  });

  it('flags inspection_failed for primary or bundled child docs (in list and detail) and never marks pending as ready', () => {
    const failedList = evaluateTemplateHealth(
      makeTemplate({ id: 'tpl-fail-list', inspectStatus: 'failed', directLink: null }),
      { nowMs: NOW_MS },
    );
    expect(failedList.status).toBe('needs_review');
    expect(failedList.issues).toEqual([{ code: 'inspection_failed', severity: 'error' }]);

    const childFailedList = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-child-fail-list',
        inspectStatus: 'passed',
        anyDocumentInspectFailed: true,
        directLink: null,
      }),
      { nowMs: NOW_MS },
    );
    expect(childFailedList.status).toBe('needs_review');
    expect(childFailedList.issues).toEqual([{ code: 'inspection_failed', severity: 'error' }]);

    const childFailedDetail = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-child-fail-detail',
        inspectStatus: 'passed',
        documents: [{ inspectStatus: 'passed' }, { inspectStatus: 'failed' }],
        directLink: null,
        roles: [{ id: 'r1', signerRole: 'signer', roleLabel: 'Khách hàng' }],
        fields: [{ templateRoleId: 'r1', fieldType: 'signature', required: true }],
      }),
      { nowMs: NOW_MS },
    );
    expect(childFailedDetail.status).toBe('needs_review');
    expect(childFailedDetail.issues).toEqual([{ code: 'inspection_failed', severity: 'error' }]);

    const childPendingList = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-child-pending-list',
        inspectStatus: 'passed',
        anyDocumentInspectPending: true,
        directLink: null,
      }),
      { nowMs: NOW_MS },
    );
    expect(childPendingList.status).toBe('ok');
    expect(childPendingList.needsReview).toBe(false);

    const pendingDetail = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-pending-detail',
        inspectStatus: 'pending',
        directLink: null,
        roles: [{ id: 'r1', signerRole: 'signer', roleLabel: 'Khách hàng' }],
        fields: [{ templateRoleId: 'r1', fieldType: 'signature', required: true }],
      }),
      { nowMs: NOW_MS },
    );
    expect(pendingDetail.status).toBe('ok');
    expect(pendingDetail.needsReview).toBe(false);

    // Polling helper keeps list refreshing while any non-archived primary or child doc is pending,
    // then stops once inspection settles to failed or passed (pending -> failed updates health).
    expect(shouldPollTemplateList(undefined)).toBe(false);
    expect(shouldPollTemplateList({ items: [makeTemplate({ id: 'p1', inspectStatus: 'pending' })] })).toBe(2000);
    expect(
      shouldPollTemplateList({
        items: [makeTemplate({ id: 'p2', inspectStatus: 'passed', anyDocumentInspectPending: true })],
      }),
    ).toBe(2000);
    expect(
      shouldPollTemplateList({
        items: [makeTemplate({ id: 'p3', status: 'archived', inspectStatus: 'pending' })],
      }),
    ).toBe(false);
    const settledFailed = makeTemplate({ id: 'p1', inspectStatus: 'failed' });
    expect(shouldPollTemplateList({ items: [settledFailed] })).toBe(false);
    expect(evaluateTemplateHealth(settledFailed, { nowMs: NOW_MS }).issues.map((i) => i.code)).toEqual([
      'inspection_failed',
    ]);
  });

  it('enforces the strict > 90 full-day staleness threshold and skips time-window checks when nowMs is null', () => {
    expect(TEMPLATE_STALE_THRESHOLD_DAYS).toBe(90);

    const exact90 = evaluateTemplateHealth(makeTemplate({ id: 'tpl-90', updatedAt: isoDaysAgo(90) }), {
      nowMs: NOW_MS,
    });
    expect(exact90.status).toBe('ready');
    expect(exact90.issues).toEqual([]);

    const ninetyAndHalf = evaluateTemplateHealth(
      makeTemplate({ id: 'tpl-90-half', updatedAt: new Date(NOW_MS - 90.5 * DAY_MS).toISOString() }),
      { nowMs: NOW_MS },
    );
    expect(ninetyAndHalf.status).toBe('ready');
    expect(ninetyAndHalf.issues).toEqual([]);

    const stale91 = evaluateTemplateHealth(makeTemplate({ id: 'tpl-91', updatedAt: isoDaysAgo(91) }), {
      nowMs: NOW_MS,
    });
    expect(stale91.status).toBe('needs_review');
    expect(stale91.issues).toEqual([{ code: 'stale_template', severity: 'warning', count: 91 }]);

    const ssrStale = evaluateTemplateHealth(makeTemplate({ id: 'tpl-ssr', updatedAt: isoDaysAgo(180) }), {
      nowMs: null,
    });
    expect(ssrStale.status).toBe('ready');
    expect(ssrStale.daysSinceUpdate).toBeNull();

    const badDate = evaluateTemplateHealth(makeTemplate({ id: 'tpl-bad-date', updatedAt: 'not-a-date' }), {
      nowMs: NOW_MS,
    });
    expect(badDate.status).toBe('ready');
  });

  it('summarizes and filters a template library in a single deterministic pass', () => {
    const library: readonly TemplateHealthInput[] = [
      makeTemplate({ id: 'ready-1', updatedAt: isoDaysAgo(10) }),
      makeTemplate({
        id: 'missing-1',
        fieldCount: 0,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        signerRolesWithoutFields: 1,
        signerRolesWithoutSignature: 1,
        updatedAt: isoDaysAgo(3),
      }),
      makeTemplate({ id: 'stale-1', updatedAt: isoDaysAgo(120) }),
      makeTemplate({ id: 'arch-1', status: 'archived', fieldCount: 0, updatedAt: isoDaysAgo(200) }),
    ];

    const summary = summarizeLibraryHealth(library, { nowMs: NOW_MS });
    expect(summary.okCount).toBe(1);
    expect(summary.needsReviewCount).toBe(2);
    expect(summary.archivedCount).toBe(1);
    expect(summary.issueCounts).toEqual({
      inspection_failed: 0,
      missing_signature_field: 1,
      unassigned_role: 1,
      direct_link_unready: 0,
      stale_template: 1,
    });

    const healthMap = evaluateTemplatesHealthMap(library, { nowMs: NOW_MS });
    expect(countTemplatesNeedingReview(healthMap)).toBe(2);
    expect(filterTemplatesNeedingReview(library, healthMap).map((item) => item.id)).toEqual([
      'missing-1',
      'stale-1',
    ]);
  });
});

describe('SignTemplateHealthBadge SSR, mounted DOM & i18n guardrails (#12408)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders ready, summary-ok, error/warning pills, filter chip, empty state, and detail callout in vi and en', () => {
    const readyHealth = evaluateTemplateHealth(makeTemplate({ id: 'tpl-ready' }), { nowMs: NOW_MS });
    const pendingHealth = evaluateTemplateHealth(
      makeTemplate({ id: 'tpl-pending', inspectStatus: 'pending' }),
      { nowMs: NOW_MS },
    );
    const multiIssueHealth = evaluateTemplateHealth(
      makeTemplate({
        id: 'tpl-broken',
        status: 'draft',
        nonCcRoleCount: 2,
        fieldCount: 0,
        directLink: { enabled: true },
        updatedAt: isoDaysAgo(110),
        roles: [
          { id: 'r1', signerRole: 'signer', roleLabel: 'Bên A' },
          { id: 'r2', signerRole: 'signer', roleLabel: 'Bên B' },
        ],
        fields: [],
      }),
      { nowMs: NOW_MS },
    );
    const archivedHealth = evaluateTemplateHealth(makeTemplate({ id: 'tpl-arch', status: 'archived' }), {
      nowMs: NOW_MS,
    });

    for (const locale of ['vi', 'en'] as const) {
      const msgs = catalog(locale).sign.templates.health;

      const readyHtml = renderWithIntl(createElement(SignTemplateHealthBadge, { health: readyHealth }), locale);
      expect(readyHtml).toContain('data-testid="sign-tpl-health-badge-tpl-ready"');
      expect(readyHtml).toContain('data-health-status="ready"');
      expect(readyHtml).toContain(msgs.badgeReady);

      const pendingHtml = renderWithIntl(createElement(SignTemplateHealthBadge, { health: pendingHealth }), locale);
      expect(pendingHtml).toContain('data-health-status="ok"');
      expect(pendingHtml).toContain(msgs.badgeSummaryOk);
      expect(pendingHtml).not.toContain(`>${msgs.badgeReady}<`);

      const brokenHtml = renderWithIntl(createElement(SignTemplateHealthBadge, { health: multiIssueHealth }), locale);
      expect(brokenHtml).toContain('data-testid="sign-tpl-health-badge-tpl-broken"');
      expect(brokenHtml).toContain('data-health-status="needs_review"');
      expect(brokenHtml).toContain('+3');
      expect(brokenHtml).toContain('class="sr-only"');

      const archivedHtml = renderWithIntl(createElement(SignTemplateHealthBadge, { health: archivedHealth }), locale);
      expect(archivedHtml).toBe('');

      const filterHtml = renderWithIntl(
        createElement(SignTemplateNeedsReviewFilterChip, {
          active: false,
          onToggle: () => {},
          needsReviewCount: 2,
          okCount: 5,
          visibleCount: 7,
          totalCount: 7,
        }),
        locale,
      );
      expect(filterHtml).toContain('data-testid="sign-tpl-filter-chip-needs_review"');
      expect(filterHtml).toContain('aria-pressed="false"');
      expect(filterHtml).toContain('min-h-11');
      expect(filterHtml).toContain('data-testid="sign-tpl-health-live-region"></div>');

      const calloutWriterHtml = renderWithIntl(
        createElement(SignTemplateHealthCallout, {
          health: multiIssueHealth,
          templateTitle: 'Hợp đồng dịch vụ',
          canOpenStudio: true,
          onFixInStudio: () => {},
        }),
        locale,
      );
      expect(calloutWriterHtml).toContain('data-testid="sign-tpl-health-callout"');
      expect(calloutWriterHtml).toContain('data-testid="sign-tpl-health-callout-fix-btn"');
      expect(calloutWriterHtml).toContain('data-testid="sign-tpl-health-issue-missing_signature_field"');
      expect(calloutWriterHtml).toContain('data-testid="sign-tpl-health-issue-unassigned_role"');
      expect(calloutWriterHtml).toContain('data-testid="sign-tpl-health-issue-stale_template"');
      expect(calloutWriterHtml).toContain('data-testid="sign-tpl-health-ai-hint"');

      const calloutViewerHtml = renderWithIntl(
        createElement(SignTemplateHealthCallout, {
          health: multiIssueHealth,
          templateTitle: 'Hợp đồng dịch vụ',
          canOpenStudio: false,
          onFixInStudio: () => {},
        }),
        locale,
      );
      expect(calloutViewerHtml).not.toContain('data-testid="sign-tpl-health-callout-fix-btn"');

      const emptyHtml = renderWithIntl(
        createElement(SignTemplateHealthEmptyState, { onClearFilter: () => {} }),
        locale,
      );
      expect(emptyHtml).toContain('data-testid="sign-tpl-health-empty"');
      expect(emptyHtml).toContain('data-testid="sign-tpl-health-clear-btn"');
    }
  });

  it('toggles Needs review filter, restores focus and announces when cleared from empty state, invokes Studio jump, and resets on org change', async () => {
    const library = [
      { ...makeTemplate({ id: 'tpl-a' }), title: 'Hợp đồng chuẩn' },
      {
        ...makeTemplate({
          id: 'tpl-b',
          fieldCount: 0,
          nonCcRoleCount: 1,
          signerRoleCount: 1,
          signerRolesWithoutFields: 1,
          signerRolesWithoutSignature: 1,
        }),
        title: 'Mẫu nháp thiếu ô',
      },
      { ...makeTemplate({ id: 'tpl-c', updatedAt: isoDaysAgo(105) }), title: 'Mẫu cũ hơn 90 ngày' },
    ];
    let jumpedTemplateId: string | null = null;

    function HealthFilterHost({ allReady = false }: { readonly allReady?: boolean }) {
      const [slug, setSlug] = useState('org-1');
      const [needsReviewOnly, setNeedsReviewOnly] = useState(false);
      const chipRef = useRef<HTMLButtonElement | null>(null);
      const source = allReady ? [library[0]!] : library;
      const summary = useMemo(() => summarizeLibraryHealth(source, { nowMs: NOW_MS }), [source]);
      const visible = useMemo(
        () => (needsReviewOnly ? filterTemplatesNeedingReview(source, summary.healthById) : source),
        [needsReviewOnly, source, summary.healthById],
      );

      return createElement(
        'div',
        null,
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'host-switch-org',
            onClick: () => {
              setSlug('org-2');
              setNeedsReviewOnly(false);
            },
          },
          'Switch',
        ),
        createElement(SignTemplateNeedsReviewFilterChip, {
          chipRef,
          active: needsReviewOnly,
          onToggle: setNeedsReviewOnly,
          needsReviewCount: summary.needsReviewCount,
          okCount: summary.okCount,
          visibleCount: visible.length,
          totalCount: source.length,
          resetKey: slug,
        }),
        needsReviewOnly && visible.length === 0
          ? createElement(SignTemplateHealthEmptyState, {
              onClearFilter: () => {
                setNeedsReviewOnly(false);
                chipRef.current?.focus();
              },
            })
          : null,
        createElement(
          'div',
          { 'data-testid': 'host-cards' },
          visible.map((item) => {
            const health = summary.healthById.get(item.id)!;
            return createElement(
              'div',
              { key: item.id, 'data-testid': `card-${item.id}` },
              createElement(SignTemplateHealthBadge, { health }),
              health.needsReview
                ? createElement(SignTemplateHealthCallout, {
                    health,
                    templateTitle: item.title,
                    canOpenStudio: true,
                    onFixInStudio: () => {
                      jumpedTemplateId = item.id;
                    },
                  })
                : null,
            );
          }),
        ),
      );
    }

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        createElement(IntlProvider, {
          locale: 'vi',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: catalog('vi'),
          children: createElement(HealthFilterHost, { allReady: false }),
        }),
      );
    });

    const chip = byTestId(container, 'sign-tpl-filter-chip-needs_review');
    const liveRegion = byTestId(container, 'sign-tpl-health-live-region');
    expect(chip?.getAttribute('aria-pressed')).toBe('false');
    expect(liveRegion?.textContent).toBe('');

    // Activate Needs review filter -> narrows to tpl-b and tpl-c
    await clickNode(chip);
    expect(chip?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'card-tpl-a')).toBeNull();
    expect(byTestId(container, 'card-tpl-b')).not.toBeNull();
    expect(byTestId(container, 'card-tpl-c')).not.toBeNull();
    expect(liveRegion?.textContent).toContain('2');

    // Click Fix in Studio inside tpl-b callout
    const fixBtn = byTestId(container, 'card-tpl-b')?.querySelector(
      '[data-testid="sign-tpl-health-callout-fix-btn"]',
    );
    await clickNode(fixBtn ?? null);
    expect(jumpedTemplateId).toBe('tpl-b');

    // Org switch clears filter and live region
    await clickNode(byTestId(container, 'host-switch-org'));
    expect(chip?.getAttribute('aria-pressed')).toBe('false');
    expect(liveRegion?.textContent).toBe('');
    expect(byTestId(container, 'card-tpl-a')).not.toBeNull();

    // Re-render all-ready library -> activate filter -> click "Show all templates" -> focus returns to chip + announces
    await act(async () => {
      root.render(
        createElement(IntlProvider, {
          locale: 'vi',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: catalog('vi'),
          children: createElement(HealthFilterHost, { allReady: true }),
        }),
      );
    });
    const readyChip = byTestId(container, 'sign-tpl-filter-chip-needs_review');
    await clickNode(readyChip);
    const clearBtn = byTestId(container, 'sign-tpl-health-clear-btn');
    expect(clearBtn).not.toBeNull();
    await clickNode(clearBtn);
    expect(readyChip?.getAttribute('aria-pressed')).toBe('false');
    expect(activeEl()).toBe(readyChip);
    expect(byTestId(container, 'sign-tpl-health-live-region')?.textContent).toContain('1');

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps vi and en sign.templates.health keys aligned with no em/en dashes, no literal Vy/Ly, and WCAG Label-in-Name', () => {
    const viHealth = catalog('vi').sign.templates.health;
    const enHealth = catalog('en').sign.templates.health;

    expect(Object.keys(viHealth).sort()).toEqual(Object.keys(enHealth).sort());

    for (const [key, value] of Object.entries(viHealth)) {
      expect(typeof value, `vi.${key}`).toBe('string');
      expect(value.length, `vi.${key} length`).toBeLessThanOrEqual(140);
      expect(value, `vi.${key} dashes`).not.toMatch(/[\u2013\u2014]/u);
      expect(value, `vi.${key} literal coworker`).not.toMatch(/\b(Vy|Ly)\b/u);
    }
    for (const [key, value] of Object.entries(enHealth)) {
      expect(typeof value, `en.${key}`).toBe('string');
      expect(value, `en.${key} dashes`).not.toMatch(/[\u2013\u2014]/u);
      expect(value, `en.${key} literal coworker`).not.toMatch(/\b(Vy|Ly)\b/u);
    }

    expect(viHealth.calloutAiHint).toContain('{name}');
    expect(enHealth.calloutAiHint).toContain('{name}');
    expect(viHealth.fixInStudioAria).toContain(viHealth.fixInStudioButton);
    expect(enHealth.fixInStudioAria).toContain(enHealth.fixInStudioButton);
  });

  it('wires selection-independent libraryHealth, detail health badge/callout, and 1-click Studio jump cleanly in sign-templates.tsx', () => {
    const routeSrc = readFileSync(new URL('../src/routes/sign-templates.tsx', import.meta.url), 'utf8');
    expect(routeSrc).toContain('summarizeLibraryHealth(items, { nowMs: healthNowMs })');
    expect(routeSrc).toContain('shouldPollTemplateList(query.state.data)');
    expect(routeSrc).toContain("['sign', 'templates', 'list-overflow']");
    expect(routeSrc).toContain('SignTemplateHealthBadge');
    expect(routeSrc).toContain('SignTemplateNeedsReviewFilterChip');
    expect(routeSrc).toContain('SignTemplateHealthCallout');
    expect(routeSrc).toContain('filterTemplatesNeedingReview');
    expect(routeSrc).toContain('handleJumpToStudio');
    expect(routeSrc).toContain('data-testid={`sign-tpl-card-fix-studio-${item.id}`}');
    expect(routeSrc).toContain('testId="sign-tpl-detail-health-badge"');
  });
});
