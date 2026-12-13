// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 74 (#8404): "Save as template" from a sent, in progress or completed envelope,
// plus the #8381 polish items: Vy never silently replaces a note the person edited, the kit draft store is scoped and
// cleared on sign-out or org switch, the org name reaches the handoff kit, and the Slice 69 dossier print tab is styled
// through the app's same-origin stylesheet (its blob: tab inherits `style-src 'self'`, which blocks inline styles).
// #8426 follow-ups: saving opens the new template, the copied invite subject and message are reviewed or cleared, Vy's
// check gets no counterparty name, the missing field check is per role, and the dossier tab has no inline <style>.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import type { SignCounterpartyGroup } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { parseSignTemplatesSearch, shouldDropDeepLinkedTemplate } from '../src/lib/sign-templates-search.ts';
import {
  clearCompletionKitDrafts,
  completionKitDraftCount,
  getCompletionKitDraft,
  rememberCompletionKitDraft,
  resolveVyNoteDraft,
  type CompletionKitDraftState,
} from '../src/lib/sign-completion-handoff.ts';
import {
  buildCounterpartyDossierPrintHtml,
  buildCounterpartyDossiers,
  currentDossierStylesheetHrefs,
  openPrintableCounterpartyDossier,
} from '../src/lib/sign-counterparty-dossier.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
    takeOrgLeftNotice: () => null,
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    createTemplate: vitest.fn(),
    getTemplate: vitest.fn(),
    setTemplateFields: vitest.fn(),
    suggestTemplateFields: vitest.fn(),
  },
}));

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const {
  SAVE_AS_TEMPLATE_MESSAGE_MAX,
  SAVE_AS_TEMPLATE_SUBJECT_MAX,
  SAVE_AS_TEMPLATE_TITLE_MAX,
  SaveAsTemplateDialog,
  buildSaveAsTemplateTitle,
  classifySaveAsTemplateError,
  isSaveAsTemplateEligible,
  missingSuggestedTemplateFields,
  pickSuggestionTargetRole,
  placeSuggestedField,
  reviewedTemplateText,
  templateTextOverLimit,
} = await import('../src/components/sign/save-as-template-dialog.tsx');

const DASH_RE = /[\u2013\u2014]/;

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function suggestion(
  fieldKey: string,
  fieldType: 'signature' | 'initials' | 'stamp' | 'date' | 'text' | 'number' | 'checkbox',
  label: string,
) {
  return {
    fieldKey,
    fieldType,
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.3,
    hNorm: 0.05,
    label,
    required: true,
    confidence: null,
    proposedByAi: false,
  };
}

describe('save as template helpers (#8404)', () => {
  it('offers the action only to writers on a sent, in progress or completed, non-confidential envelope', () => {
    for (const status of ['sent', 'in_progress', 'completed']) {
      expect(isSaveAsTemplateEligible({ status, sourceKind: 'manual', canWrite: true })).toBe(true);
    }
    for (const status of ['draft', 'declined', 'voided', 'expired', '', null, undefined]) {
      expect(isSaveAsTemplateEligible({ status, sourceKind: 'manual', canWrite: true })).toBe(false);
    }
    expect(isSaveAsTemplateEligible({ status: 'completed', sourceKind: 'hr_contract', canWrite: true })).toBe(false);
    expect(isSaveAsTemplateEligible({ status: 'sent', sourceKind: 'meeting_minutes', canWrite: true })).toBe(false);
    expect(isSaveAsTemplateEligible({ status: 'completed', sourceKind: 'manual', canWrite: false })).toBe(false);
    expect(isSaveAsTemplateEligible({ status: 'completed', sourceKind: null, canWrite: true })).toBe(true);
  });

  it('sorts createTemplate failures into forbidden, limit and other', () => {
    expect(classifySaveAsTemplateError({ status: 403, code: 'FORBIDDEN' })).toBe('forbidden');
    expect(classifySaveAsTemplateError({ code: 'SIGN_FORBIDDEN' })).toBe('forbidden');
    expect(classifySaveAsTemplateError({ code: 'FORBIDDEN', data: { code: 'SIGN_FORBIDDEN' } })).toBe('forbidden');
    expect(classifySaveAsTemplateError({ code: 'BAD_REQUEST', data: { code: 'SIGN_PAGE_LIMIT_EXCEEDED' } })).toBe('limit');
    expect(classifySaveAsTemplateError({ code: 'SIGN_PACKET_SIZE_LIMIT' })).toBe('limit');
    expect(classifySaveAsTemplateError({ status: 413 })).toBe('limit');
    expect(classifySaveAsTemplateError(new Error('network down'))).toBe('other');
    expect(classifySaveAsTemplateError(null)).toBe('other');
    expect(classifySaveAsTemplateError('boom')).toBe('other');
  });

  it('maps the server status guard to its own message (#8426)', () => {
    expect(classifySaveAsTemplateError({ code: 'SIGN_ENVELOPE_NOT_ACTIVE' })).toBe('notActive');
    expect(classifySaveAsTemplateError({ status: 409, code: 'SIGN_ENVELOPE_NOT_ACTIVE' })).toBe('notActive');
    expect(classifySaveAsTemplateError({ code: 'BAD_REQUEST', data: { code: 'SIGN_ENVELOPE_NOT_ACTIVE' } })).toBe(
      'notActive',
    );
  });

  it('sends the reviewed invite text trimmed and capped, and null when cleared (#8426)', () => {
    expect(reviewedTemplateText('  Mời ký hợp đồng  ', SAVE_AS_TEMPLATE_SUBJECT_MAX)).toBe('Mời ký hợp đồng');
    expect(reviewedTemplateText('', SAVE_AS_TEMPLATE_SUBJECT_MAX)).toBeNull();
    expect(reviewedTemplateText('   \n  ', SAVE_AS_TEMPLATE_MESSAGE_MAX)).toBeNull();
    expect(reviewedTemplateText('a'.repeat(SAVE_AS_TEMPLATE_SUBJECT_MAX + 5), SAVE_AS_TEMPLATE_SUBJECT_MAX)).toHaveLength(
      SAVE_AS_TEMPLATE_SUBJECT_MAX,
    );
  });

  it('adds suggested fields to the outside party role, else the first signer, never a CC copy (#8426)', () => {
    const cc = { id: 'r-cc', signerRole: 'cc', fixedUserId: null };
    const member = { id: 'r-member', signerRole: 'signer', fixedUserId: 'u-1' };
    const outside = { id: 'r-out', signerRole: 'signer', fixedUserId: null };
    expect(pickSuggestionTargetRole([cc, member, outside])?.id).toBe('r-out');
    expect(pickSuggestionTargetRole([cc, member])?.id).toBe('r-member');
    expect(pickSuggestionTargetRole([cc])).toBeNull();
    expect(pickSuggestionTargetRole([])).toBeNull();
  });

  it('checks signature and date per role, so one party never hides the other party missing one (#8426)', () => {
    const existing = [
      { fieldKey: 'party_a_sig', fieldType: 'signature', label: 'Chữ ký', templateRoleId: 'role-a' },
      { fieldKey: 'party_a_date', fieldType: 'date', label: 'Ngày ký', templateRoleId: 'role-a' },
      { fieldKey: 'full_name', fieldType: 'text', label: 'Họ tên', templateRoleId: 'role-a' },
    ];
    const suggestions = [
      suggestion('signature', 'signature', 'Chữ ký'),
      suggestion('date', 'date', 'Ngày ký'),
      suggestion('full_name', 'text', 'Họ tên'),
    ];
    // Role B has no signature or date yet: both stay listed; a field key the template has stays covered.
    expect(missingSuggestedTemplateFields(existing, suggestions, 'role-b').map((f) => f.fieldKey)).toEqual([
      'signature',
      'date',
    ]);
    // Role A already has them.
    expect(missingSuggestedTemplateFields(existing, suggestions, 'role-a')).toEqual([]);
    // Without a target role, a field of that type on any role counts (the earlier behavior).
    expect(missingSuggestedTemplateFields(existing, suggestions)).toEqual([]);
    expect(missingSuggestedTemplateFields(existing, suggestions, null)).toEqual([]);
  });

  it('reads only a UUID template deep link from the templates page search (#8426)', () => {
    expect(parseSignTemplatesSearch({ template: '01900000-0000-7000-8000-0000000074AB' })).toEqual({
      template: '01900000-0000-7000-8000-0000000074ab',
    });
    expect(parseSignTemplatesSearch({ template: 'not-a-uuid' })).toEqual({});
    expect(parseSignTemplatesSearch({ template: 42 })).toEqual({});
    expect(parseSignTemplatesSearch({})).toEqual({});
  });

  it('trims the default title and caps it to the server limit', () => {
    expect(buildSaveAsTemplateTitle('  Hợp đồng dịch vụ (mẫu)  ')).toBe('Hợp đồng dịch vụ (mẫu)');
    const long = 'a'.repeat(SAVE_AS_TEMPLATE_TITLE_MAX + 40);
    expect(buildSaveAsTemplateTitle(long)).toHaveLength(SAVE_AS_TEMPLATE_TITLE_MAX);
  });

  it('lists only the suggested fields the template does not have yet', () => {
    const existing = [
      { fieldKey: 'party_a_sig', fieldType: 'signature', label: 'Chữ ký Bên A' },
      { fieldKey: 'Full Name', fieldType: 'text', label: 'Họ và tên' },
    ];
    const suggestions = [
      suggestion('full_name', 'text', 'Họ tên'),
      suggestion('ho_ten', 'text', 'Ho va ten'),
      suggestion('signature', 'signature', 'Chữ ký'),
      suggestion('phone', 'text', 'Số điện thoại'),
      suggestion('phone', 'text', 'Phone again'),
      suggestion('date', 'date', 'Ngày ký'),
      suggestion('', 'text', 'No key'),
    ];
    const missing = missingSuggestedTemplateFields(existing, suggestions);
    expect(missing.map((f) => f.fieldKey)).toEqual(['phone', 'date']);
    expect(missingSuggestedTemplateFields([...existing, { fieldKey: 'd1', fieldType: 'date' }], suggestions)).toHaveLength(1);
    expect(missingSuggestedTemplateFields([], [])).toEqual([]);
  });

  it('keeps a suggested field on the first document and inside the page', () => {
    const inside = placeSuggestedField({ pageNumber: 2, xNorm: 0.1, yNorm: 0.2, wNorm: 0.3, hNorm: 0.05 }, 3);
    expect(inside).toEqual({ pageNumber: 2, xNorm: 0.1, yNorm: 0.2, wNorm: 0.3, hNorm: 0.05 });
    // A page past the first document's end is pulled back to its last page; page 0 or less becomes page 1.
    expect(placeSuggestedField({ pageNumber: 9, xNorm: 0, yNorm: 0, wNorm: 0.2, hNorm: 0.05 }, 3).pageNumber).toBe(3);
    expect(placeSuggestedField({ pageNumber: 0, xNorm: 0, yNorm: 0, wNorm: 0.2, hNorm: 0.05 }, 3).pageNumber).toBe(1);
    // An unknown page count keeps the page as suggested.
    expect(placeSuggestedField({ pageNumber: 7, xNorm: 0, yNorm: 0, wNorm: 0.2, hNorm: 0.05 }, null).pageNumber).toBe(7);
    // A box running off the page is moved back inside, within the schema's [0, 1) and (0, 1] ranges.
    const edge = placeSuggestedField({ pageNumber: 1, xNorm: 0.95, yNorm: 1.2, wNorm: 0.3, hNorm: 2 }, 1);
    expect(edge.wNorm).toBe(0.3);
    expect(edge.hNorm).toBe(0.9);
    expect(edge.xNorm + edge.wNorm).toBeLessThanOrEqual(1);
    expect(edge.yNorm + edge.hNorm).toBeLessThanOrEqual(1);
    expect(edge.xNorm).toBeLessThan(1);
    expect(edge.yNorm).toBeLessThan(1);
    const bad = placeSuggestedField({ pageNumber: Number.NaN, xNorm: Number.NaN, yNorm: -1, wNorm: 0, hNorm: Number.NaN }, 2);
    expect(bad).toEqual({ pageNumber: 1, xNorm: 0, yNorm: 0, wNorm: 0.01, hNorm: 0.05 });
  });
});

describe('SaveAsTemplateDialog render and i18n (#8404)', () => {
  const baseProps = {
    open: true,
    onOpenChange: () => undefined,
    envelopeId: '01900000-0000-7000-8000-000000007401',
    envelopeTitle: 'Hợp đồng dịch vụ kế toán',
    routingMode: 'sequential' as const,
    signerCount: 2,
    fieldCount: 5,
    onSaved: () => undefined,
    onOpenTemplate: () => undefined,
  };

  it('renders the form with the default template title, counts and labelled inputs (vi)', () => {
    aiState.status = 'ready';
    const html = render(<SaveAsTemplateDialog {...baseProps} />);
    expect(html).toContain('data-testid="sign-save-as-template-dialog"');
    expect(html).toContain('value="Hợp đồng dịch vụ kế toán (mẫu)"');
    expect(html).toContain('data-testid="sign-save-as-template-role-count"');
    expect(html).toContain('data-testid="sign-save-as-template-field-count"');
    expect(html).toContain('data-testid="sign-save-as-template-description"');
    expect(html).toContain('data-testid="sign-save-as-template-submit"');
    expect(html).toContain(viCatalog.sign.saveAsTemplate.titleLabel);
    expect(html).toContain(viCatalog.sign.saveAsTemplate.submitLabel);
    expect(html).not.toContain('sign-save-as-template-saved');
    expect(html).not.toContain('sign-save-as-template-error');
  });

  it('prefills the copied invite subject and message for review, with a clear button (#8426)', () => {
    aiState.status = 'ready';
    const html = render(
      <SaveAsTemplateDialog {...baseProps} envelopeSubject="Mời Minh Anh ký hợp đồng" envelopeMessage="Chào Minh Anh" />,
    );
    expect(html).toContain('data-testid="sign-save-as-template-subject"');
    expect(html).toContain('value="Mời Minh Anh ký hợp đồng"');
    expect(html).toContain('data-testid="sign-save-as-template-message"');
    expect(html).toContain('Chào Minh Anh');
    expect(html).toContain(viCatalog.sign.saveAsTemplate.inviteLegend);
    expect(html).toContain(viCatalog.sign.saveAsTemplate.inviteHint);
    expect(html).toContain(viCatalog.sign.saveAsTemplate.subjectLabel);
    expect(html).toContain(viCatalog.sign.saveAsTemplate.messageLabel);
    expect(html).toContain('data-testid="sign-save-as-template-clear-invite"');
    expect(html).toContain('max-md:min-h-11');
    const empty = render(<SaveAsTemplateDialog {...baseProps} envelopeSubject={null} envelopeMessage={null} />);
    expect(empty).toContain('data-testid="sign-save-as-template-subject"');
    expect(empty).not.toContain('sign-save-as-template-clear-invite');
  });

  it('renders in English too', () => {
    const html = render(<SaveAsTemplateDialog {...baseProps} envelopeTitle="Service agreement" />, 'en');
    expect(html).toContain('value="Service agreement (template)"');
    expect(html).toContain(en.sign.saveAsTemplate.submitLabel);
  });

  it('uses ICU plurals for counts, so one reads in the singular', () => {
    const one = render(<SaveAsTemplateDialog {...baseProps} signerCount={1} fieldCount={1} />, 'en');
    expect(one).toContain('1 signer role<');
    expect(one).toContain('1 signing or fill-in field<');
    const many = render(<SaveAsTemplateDialog {...baseProps} />, 'en');
    expect(many).toContain('2 signer roles');
    expect(many).toContain('5 signing and fill-in fields');
    expect(render(<SaveAsTemplateDialog {...baseProps} signerCount={1} />)).toContain('1 vai trò ký');
    for (const key of ['rolesCount', 'fieldsCount', 'checkMissingLegend', 'applyButton', 'appliedNotice'] as const) {
      for (const text of [viCatalog.sign.saveAsTemplate[key], en.sign.saveAsTemplate[key]]) {
        expect(text).toContain('{count, plural,');
        expect(text).toContain('other {');
      }
      expect(en.sign.saveAsTemplate[key]).toContain('one {');
    }
  });

  it('keeps vi and en sign.saveAsTemplate keys, ICU parameters and copy hygiene in parity', () => {
    const viSection = viCatalog.sign.saveAsTemplate;
    const enSection = en.sign.saveAsTemplate;
    const viKeys = Object.keys(viSection).sort();
    expect(viKeys).toEqual(Object.keys(enSection).sort());
    const params = (str: string) =>
      Array.from(str.matchAll(/\{([a-zA-Z0-9_]+)\}/g))
        .map((m) => m[1]!)
        .sort();
    for (const key of viKeys) {
      const viVal = viSection[key as keyof typeof viSection];
      const enVal = enSection[key as keyof typeof enSection];
      expect(params(viVal)).toEqual(params(enVal));
      for (const text of [viVal, enVal]) {
        expect(text.length).toBeLessThanOrEqual(200);
        expect(text).not.toMatch(DASH_RE);
        expect(text.toLowerCase()).not.toContain('trợ lý');
        expect(text.toLowerCase()).not.toContain('assistant');
      }
    }
    for (const key of ['vyDraftPendingToast', 'vyDraftPendingTitle', 'vyDraftReplaceButton', 'vyDraftKeepButton'] as const) {
      expect(viCatalog.sign.completionKit[key]).toBeTruthy();
      expect(en.sign.completionKit[key]).toBeTruthy();
    }
  });

  it('wires the menu item, the dialog, the org name and the sign-out clear into the envelope detail route', () => {
    const route = readFileSync(new URL('../src/routes/sign-envelope-detail.tsx', import.meta.url), 'utf8');
    expect(route).toContain('data-testid="sign-save-as-template-btn"');
    expect(route).toContain('<SaveAsTemplateDialog');
    expect(route).toContain('isSaveAsTemplateEligible(');
    expect(route).toContain('orgName={orgQuery.data?.name}');
    expect(route).toContain('draftScope={');
    expect(route).toContain("key={currentUserId ?? 'member-loading'}");
    expect(route).toContain('clearCompletionKitDrafts();');
    const dialog = readFileSync(new URL('../src/components/sign/save-as-template-dialog.tsx', import.meta.url), 'utf8');
    expect(dialog).toContain('copyRolesAndFields: true');
    expect(dialog).toContain('sourceEnvelopeId: envelopeId');
    expect(dialog).toContain('signApi.suggestTemplateFields(');
    // The field check stays live with AI off or the budget spent: the server then returns its rule-based field set.
    expect(dialog).toContain('blockedReason={null}');
    expect(dialog).toContain("aiAvailability.status === 'budgetStop'");
    expect(dialog).toContain('submittingRef.current');
    // #8426: Vy's check gets a neutral title, saving opens the new template through a validated deep link.
    expect(dialog).toContain('omitTitle: true');
    expect(dialog).toContain('onOpenTemplate(savedTemplateId)');
    expect(dialog).toContain('data-testid="sign-save-as-template-open-template"');
    expect(route).toContain('search: { template: templateId }');
    expect(route).toContain('envelopeSubject={envelope.subject}');
    const router = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
    expect(router).toContain('validateSearch: parseSignTemplatesSearch');
  });
});

describe('completion kit Vy note and draft store (#8381)', () => {
  afterEach(() => {
    clearCompletionKitDrafts();
  });

  it('applies a Vy note to an untouched box and asks before replacing an edited one', () => {
    expect(resolveVyNoteDraft({ currentDraft: null, editedByPerson: false, vyText: 'Ghi chú của Vy' })).toBe('apply');
    expect(resolveVyNoteDraft({ currentDraft: 'Ghi chú chuẩn', editedByPerson: false, vyText: 'Ghi chú của Vy' })).toBe(
      'apply',
    );
    expect(resolveVyNoteDraft({ currentDraft: 'Tôi tự viết', editedByPerson: true, vyText: 'Ghi chú của Vy' })).toBe(
      'confirm',
    );
    expect(resolveVyNoteDraft({ currentDraft: '   ', editedByPerson: true, vyText: 'Ghi chú của Vy' })).toBe('apply');
    expect(resolveVyNoteDraft({ currentDraft: 'Ghi chú của Vy', editedByPerson: true, vyText: 'Ghi chú của Vy' })).toBe(
      'apply',
    );
    expect(resolveVyNoteDraft({ currentDraft: 'Tôi tự viết', editedByPerson: true, vyText: '   ' })).toBe('skip');
  });

  it('scopes kit drafts to the org and member, clears on sign-out and keeps at most 20', () => {
    const state: CompletionKitDraftState = {
      audience: 'accountant',
      noteDraft: 'Ghi chú riêng',
      noteFromVy: false,
      noteEditedByPerson: true,
    };
    rememberCompletionKitDraft('acme:u1', 'env-1', state);
    expect(getCompletionKitDraft('acme:u1', 'env-1')).toEqual(state);
    // Another member or org on the same browser never sees the note.
    expect(getCompletionKitDraft('acme:u2', 'env-1')).toBeUndefined();
    expect(completionKitDraftCount()).toBe(0);

    rememberCompletionKitDraft('beta:u1', 'env-1', state);
    expect(completionKitDraftCount()).toBe(1);
    clearCompletionKitDrafts();
    expect(completionKitDraftCount()).toBe(0);
    expect(getCompletionKitDraft('beta:u1', 'env-1')).toBeUndefined();

    for (let i = 0; i < 25; i += 1) {
      rememberCompletionKitDraft('acme:u1', `env-${String(i)}`, state);
    }
    expect(completionKitDraftCount()).toBe(20);
    expect(getCompletionKitDraft('acme:u1', 'env-0')).toBeUndefined();
    expect(getCompletionKitDraft('acme:u1', 'env-24')).toEqual(state);

    // While the member is still loading (no scope), the store is neither read, written nor cleared.
    expect(getCompletionKitDraft(null, 'env-24')).toBeUndefined();
    rememberCompletionKitDraft(undefined, 'env-99', state);
    expect(completionKitDraftCount()).toBe(20);
    expect(getCompletionKitDraft('acme:u1', 'env-24')).toEqual(state);
    expect(getCompletionKitDraft('acme:u1', 'env-99')).toBeUndefined();
  });
});

describe('counterparty dossier print tab styling and open flow (#8381)', () => {
  const group: SignCounterpartyGroup = {
    counterpartyKey: 'email:partner@example.com',
    displayName: 'Partner Co',
    email: 'partner@example.com',
    totalContracts: 0,
    activeCount: 0,
    expiringCount: 0,
    chains: [],
    latestActivityAt: '2026-12-10T09:00:00.000Z',
  };

  function dossierHtml(stylesheetHrefs?: readonly string[], target?: 'tab' | 'file') {
    const dossiers = buildCounterpartyDossiers({ groups: [group], todayYmd: '2026-12-12' });
    return buildCounterpartyDossierPrintHtml({
      dossier: dossiers[0]!,
      orgLabel: 'Acme',
      locale: 'vi',
      generatedAtIso: '2026-12-12T09:00:00.000Z',
      stylesheetHrefs,
      target,
    });
  }

  it('gives the blob: tab no inline <style> (no CSP console violation) and the downloaded file its style (#8426)', () => {
    const tab = dossierHtml(['https://app.example.test/assets/index.css'], 'tab');
    expect(tab).not.toContain('<style');
    expect(tab).not.toContain('unsafe-inline');
    expect(tab).toContain("style-src 'self';");
    expect(tab).toContain('<link rel="stylesheet" href="https://app.example.test/assets/index.css">');
    expect(tab).toContain('class="kpis mb-2 grid grid-cols-4 gap-1.5"');
    expect(tab).not.toContain('style="');
    const file = dossierHtml([], 'file');
    expect(file).toContain('<style>');
    expect(file).toContain('@page { size: A4 portrait; margin: 10mm; }');
    expect(file).toContain("style-src 'self' 'unsafe-inline'");
    expect(file).not.toContain('<link rel="stylesheet"');
    const panel = readFileSync(new URL('../src/components/sign/sign-counterparty-dossier-panel.tsx', import.meta.url), 'utf8');
    expect(panel).toContain("target: 'tab'");
    expect(panel).toContain("target: 'file', stylesheetHrefs: []");
  });

  it('adds a CSP meta, same-origin stylesheet links and utility classes, and keeps the inline style for the file', () => {
    const html = dossierHtml(['https://app.example.test/assets/index.css', 'javascript:alert(1)']);
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("style-src 'self' 'unsafe-inline'");
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('<link rel="stylesheet" href="https://app.example.test/assets/index.css">');
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).toContain('class="kpis mb-2 grid grid-cols-4 gap-1.5"');
    expect(html).toContain('class="fin-grid mb-2 grid grid-cols-2 gap-1.5"');
    expect(html).toContain('<body class="sign-dossier-sheet bg-background p-4');
    expect(html).toContain('<style>');
    expect(html).not.toContain('style="');
    expect(html).not.toMatch(DASH_RE);
  });

  it('adds no stylesheet link when there is none or no browser document', () => {
    expect(dossierHtml([])).not.toContain('<link rel="stylesheet"');
    expect(dossierHtml()).not.toContain('<link rel="stylesheet"');
    expect(currentDossierStylesheetHrefs()).toEqual([]);
  });

  it('reads only same-origin stylesheet links from the current document', () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    try {
      Object.defineProperty(globalThis, 'window', {
        value: { location: { origin: 'https://app.example.test' } },
        configurable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: {
          querySelectorAll: () => [
            { href: 'https://app.example.test/assets/index.css' },
            { href: 'https://cdn.example.org/evil.css' },
            { href: 'https://app.example.test/assets/index.css' },
          ],
        },
        configurable: true,
      });
      expect(currentDossierStylesheetHrefs()).toEqual(['https://app.example.test/assets/index.css']);
      Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
      expect(currentDossierStylesheetHrefs()).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
    }
  });

  it('downloads with rel=noopener when window.open throws', () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const fakeAnchor = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click: vitest.fn(),
      remove: vitest.fn(),
    };
    vitest.useFakeTimers();
    try {
      Object.defineProperty(globalThis, 'window', {
        value: {
          open: () => {
            throw new Error('blocked by sandbox');
          },
        },
        configurable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: { createElement: () => fakeAnchor, body: { append: vitest.fn() } },
        configurable: true,
      });
      URL.createObjectURL = vitest.fn(() => 'blob:dossier-74');
      URL.revokeObjectURL = vitest.fn();
      expect(openPrintableCounterpartyDossier('<!DOCTYPE html>', 'dossier.html')).toBe(false);
      expect(fakeAnchor.href).toBe('blob:dossier-74');
      expect(fakeAnchor.download).toBe('dossier.html');
      expect(fakeAnchor.rel).toBe('noopener');
      expect(fakeAnchor.click).toHaveBeenCalledTimes(1);
      expect(fakeAnchor.remove).toHaveBeenCalledTimes(1);
      vitest.advanceTimersByTime(1000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:dossier-74');
    } finally {
      vitest.useRealTimers();
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('downloads the file variant, not the tab variant, when the tab is blocked (#8426)', async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const blobs: Blob[] = [];
    const fakeAnchor = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click: vitest.fn(),
      remove: vitest.fn(),
    };
    vitest.useFakeTimers();
    try {
      Object.defineProperty(globalThis, 'window', { value: { open: () => null }, configurable: true });
      Object.defineProperty(globalThis, 'document', {
        value: { createElement: () => fakeAnchor, body: { append: vitest.fn() } },
        configurable: true,
      });
      URL.createObjectURL = vitest.fn((blob: Blob) => {
        blobs.push(blob);
        return `blob:dossier-${String(blobs.length)}`;
      });
      URL.revokeObjectURL = vitest.fn();
      expect(openPrintableCounterpartyDossier('<html>tab</html>', 'dossier.html', '<html>file</html>')).toBe(false);
      // The tab's Blob URL is let go at once; the anchor downloads the file variant.
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:dossier-1');
      expect(fakeAnchor.href).toBe('blob:dossier-2');
      expect(fakeAnchor.download).toBe('dossier.html');
      expect(fakeAnchor.click).toHaveBeenCalledTimes(1);
      vitest.advanceTimersByTime(1000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:dossier-2');
    } finally {
      vitest.useRealTimers();
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
    expect(blobs).toHaveLength(2);
    expect(await blobs[0]!.text()).toBe('<html>tab</html>');
    expect(await blobs[1]!.text()).toBe('<html>file</html>');
  });
});

describe('Wave 20 save as template polish (#8486)', () => {
  it('re-keys a signature or date suggestion whose key only another role uses, and skips it when the target role has it', () => {
    const existing = [
      { fieldKey: 'signature', fieldType: 'signature', label: 'Chữ ký Bên A', templateRoleId: 'role-a' },
      { fieldKey: 'date', fieldType: 'date', label: 'Ngày ký Bên A', templateRoleId: 'role-a' },
      { fieldKey: 'signature_2', fieldType: 'text', label: 'Ghi chú', templateRoleId: 'role-a' },
      { fieldKey: 'full_name', fieldType: 'text', label: 'Họ tên', templateRoleId: 'role-a' },
    ];
    const suggestions = [
      suggestion('signature', 'signature', 'Chữ ký Bên B'),
      suggestion('date', 'date', 'Ngày ký Bên B'),
      suggestion('full_name', 'text', 'Họ và tên'),
    ];
    // Role B: the keys belong to role A, so the suggestions come back under new keys; signature_2 is taken already.
    const forB = missingSuggestedTemplateFields(existing, suggestions, 'role-b');
    expect(forB.map((f) => f.fieldKey)).toEqual(['signature_3', 'date_2']);
    expect(forB[0]!.label).toBe('Chữ ký Bên B');
    // Role A has both: nothing to add. Without a target role the earlier behavior holds.
    expect(missingSuggestedTemplateFields(existing, suggestions, 'role-a')).toEqual([]);
    expect(missingSuggestedTemplateFields(existing, suggestions)).toEqual([]);
    // A new key never collides with another suggestion's key.
    const clash = missingSuggestedTemplateFields(
      [{ fieldKey: 'date', fieldType: 'date', label: 'Ngày A', templateRoleId: 'role-a' }],
      [suggestion('date', 'date', 'Ngày B'), suggestion('date_2', 'text', 'Ghi chú ngày')],
      'role-b',
    );
    expect(clash.map((f) => f.fieldKey)).toEqual(['date_3', 'date_2']);
    // A long key stays within the 64 character limit.
    const longKey = 'k'.repeat(64);
    const long = missingSuggestedTemplateFields(
      [{ fieldKey: longKey, fieldType: 'signature', label: 'Ký A', templateRoleId: 'role-a' }],
      [suggestion(longKey, 'signature', 'Ký B')],
      'role-b',
    );
    expect(long[0]!.fieldKey.length).toBeLessThanOrEqual(64);
    expect(long[0]!.fieldKey.endsWith('_2')).toBe(true);
  });

  it('flags an invite message longer than the server keeps and shows the hint, never for a short one', () => {
    expect(templateTextOverLimit('a'.repeat(SAVE_AS_TEMPLATE_MESSAGE_MAX), SAVE_AS_TEMPLATE_MESSAGE_MAX)).toBe(false);
    expect(templateTextOverLimit(`  ${'a'.repeat(SAVE_AS_TEMPLATE_MESSAGE_MAX)}  `, SAVE_AS_TEMPLATE_MESSAGE_MAX)).toBe(false);
    expect(templateTextOverLimit('a'.repeat(SAVE_AS_TEMPLATE_MESSAGE_MAX + 1), SAVE_AS_TEMPLATE_MESSAGE_MAX)).toBe(true);
    const props = {
      open: true,
      onOpenChange: () => undefined,
      envelopeId: '01900000-0000-7000-8000-000000007402',
      envelopeTitle: 'Hợp đồng dịch vụ',
      routingMode: 'parallel' as const,
      signerCount: 2,
      fieldCount: 3,
      onSaved: () => undefined,
      onOpenTemplate: () => undefined,
    };
    aiState.status = 'ready';
    const long = render(<SaveAsTemplateDialog {...props} envelopeMessage={'b'.repeat(SAVE_AS_TEMPLATE_MESSAGE_MAX + 20)} />);
    expect(long).toContain('data-testid="sign-save-as-template-message-too-long"');
    expect(long).toContain('-message-too-long"');
    expect(long).toContain(String(SAVE_AS_TEMPLATE_MESSAGE_MAX));
    const longEn = render(
      <SaveAsTemplateDialog {...props} envelopeMessage={'b'.repeat(SAVE_AS_TEMPLATE_MESSAGE_MAX + 20)} />,
      'en',
    );
    expect(longEn).toContain('data-testid="sign-save-as-template-message-too-long"');
    const short = render(<SaveAsTemplateDialog {...props} envelopeMessage="Chào anh" />);
    expect(short).not.toContain('sign-save-as-template-message-too-long');
  });

  it('lets go of a deep-linked template the org cannot read once the list loaded without it', () => {
    const id = '01900000-0000-7000-8000-0000000074cd';
    const base = { pendingId: id, selectedId: id, listLoaded: true, listIds: ['other'], detailError: { status: 404 } };
    expect(shouldDropDeepLinkedTemplate(base)).toBe(true);
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: { status: 403 } })).toBe(true);
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: { code: 'SIGN_TEMPLATE_NOT_FOUND' } })).toBe(true);
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: { code: 'FORBIDDEN' } })).toBe(true);
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: { status: 400, code: 'BAD_REQUEST' } })).toBe(true);
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: { status: 500 } })).toBe(false);
    // A just-saved template the list does not show yet, a list still loading, or a network failure keeps it.
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: null })).toBe(false);
    expect(shouldDropDeepLinkedTemplate({ ...base, listLoaded: false })).toBe(false);
    expect(shouldDropDeepLinkedTemplate({ ...base, detailError: new Error('network down') })).toBe(false);
    expect(shouldDropDeepLinkedTemplate({ ...base, listIds: [id] })).toBe(false);
    expect(shouldDropDeepLinkedTemplate({ ...base, selectedId: 'other' })).toBe(false);
    expect(shouldDropDeepLinkedTemplate({ ...base, pendingId: null })).toBe(false);
    const route = readFileSync(new URL('../src/routes/sign-templates.tsx', import.meta.url), 'utf8');
    expect(route).toContain('shouldDropDeepLinkedTemplate({');
  });

  it('asks Vy for template fields with a neutral title on the templates page too', () => {
    const route = readFileSync(new URL('../src/routes/sign-templates.tsx', import.meta.url), 'utf8');
    const call = route.slice(route.indexOf('vySuggestFieldsMutation.mutate({'));
    expect(call.slice(0, 400)).toContain('omitTitle: true');
  });

  it('gives the dossier tab an A4 page from the app stylesheet, since the tab has no inline style', () => {
    const dossiers = buildCounterpartyDossiers({
      groups: [
        {
          counterpartyKey: 'email:partner@example.com',
          displayName: 'Partner Co',
          email: 'partner@example.com',
          totalContracts: 0,
          activeCount: 0,
          expiringCount: 0,
          chains: [],
          latestActivityAt: '2026-12-10T09:00:00.000Z',
        },
      ],
      todayYmd: '2026-12-12',
    });
    const tab = buildCounterpartyDossierPrintHtml({
      dossier: dossiers[0]!,
      orgLabel: 'Acme',
      locale: 'vi',
      generatedAtIso: '2026-12-12T09:00:00.000Z',
      stylesheetHrefs: ['https://app.example.test/assets/index.css'],
      target: 'tab',
    });
    expect(tab).toContain('<body class="sign-dossier-sheet ');
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/@page sign-dossier \{\s*size: A4 portrait;\s*margin: 10mm;\s*\}/);
    expect(css).toMatch(/\.sign-dossier-sheet \{\s*page: sign-dossier;\s*\}/);
  });
});
