// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the eSign Wave 21 polish bundle (#8552, from #8526, #8523 and #8543): template tidy low completion
// counts finished contracts only, a field save refreshes the tidy check, the number suggestion stops at the sequence
// cap, a dropped deep-linked template leaves the URL, Save as template re-keys picks against a fresh read, the batch
// confirmation lists the selected titles, Vy invite drafts on confidential kinds map to the confidential note, and the
// extend reuses the version an earlier extend returned. The focus checks for items 3 and 7 live in
// sign-w21-polish-focus-dom.test.tsx.
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import {
  TIDY_EMPTY_USAGE,
  TIDY_QUERY_KEY,
  isTidyLowCompletion,
  signTemplateChangeQueryKeys,
  tidyUsageByTemplate,
} from '../src/lib/sign-template-tidy.ts';
import { signTemplatesSearchAfterDrop } from '../src/lib/sign-templates-search.ts';
import { SIGN_NUMBERING_SEQ_MAX, suggestNextContractNumber } from '../src/lib/sign-contract-numbering.ts';
import {
  EXPIRING_CONFIRM_TITLE_LIMIT,
  SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN,
  expiringConfirmTitles,
  expiringExpectedVersion,
  expiringLinkErrorKey,
  isConfidentialAiDraftRefusal,
} from '../src/lib/sign-expiring-links.ts';

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'ready', resetAt: null, percent: null }),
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
    ({ children }: { children?: ReactNode | undefined }) =>
      createElement(tag, null, children);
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

const { rekeyPicksAgainstFields } = await import('../src/components/sign/save-as-template-dialog.tsx');

const DASH_RE = /[\u2013\u2014]/;

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

function usage(completedCount: number, closedCount: number, sentCount = closedCount) {
  return { ...TIDY_EMPTY_USAGE, sentCount, completedCount, closedCount };
}

describe('item 1: template tidy low completion counts finished contracts only', () => {
  it('never flags a template whose contracts are mostly still out for signing', () => {
    // 10 sent, 1 signed, 1 declined, 8 still pending: only 2 finished.
    expect(isTidyLowCompletion({ sentCount: 10, completionRatePct: '10', completedCount: 1, closedCount: 2 })).toBe(
      false,
    );
  });

  it('flags 3 or more finished contracts with under half signed', () => {
    expect(isTidyLowCompletion(usage(1, 3))).toBe(true);
    expect(isTidyLowCompletion(usage(2, 5, 9))).toBe(true);
  });

  it('does not flag at exactly half, above half, or under 3 finished', () => {
    expect(isTidyLowCompletion(usage(2, 4))).toBe(false);
    expect(isTidyLowCompletion(usage(3, 4))).toBe(false);
    expect(isTidyLowCompletion(usage(0, 2))).toBe(false);
    expect(isTidyLowCompletion(undefined)).toBe(false);
    expect(isTidyLowCompletion(TIDY_EMPTY_USAGE)).toBe(false);
  });

  it('refuses inconsistent counts', () => {
    expect(isTidyLowCompletion(usage(4, 3))).toBe(false);
    expect(isTidyLowCompletion(usage(-1, 3))).toBe(false);
    expect(isTidyLowCompletion(usage(1.5, 3))).toBe(false);
  });

  it('builds finished counts from signed, declined and expired', () => {
    const map = tidyUsageByTemplate({
      byTemplate: [
        {
          kind: 'template',
          templateId: 't1',
          sentCount: 9,
          completedCount: 1,
          declinedCount: 1,
          expiredCount: 2,
          completionRatePct: '11.1',
        },
      ],
    } as unknown as Parameters<typeof tidyUsageByTemplate>[0]);
    expect(map.get('t1')).toMatchObject({ sentCount: 9, completedCount: 1, closedCount: 4 });
    expect(isTidyLowCompletion(map.get('t1'))).toBe(true);
  });

  it('has the help text in both languages', () => {
    expect(en.sign.templateTidy.flagLowCompletionHint).toBeTruthy();
    expect(viCatalog.sign.templateTidy.flagLowCompletionHint).toBeTruthy();
    expect(source('../src/components/sign/sign-template-tidy-panel.tsx')).toContain(
      'sign-template-tidy-low-completion-hint',
    );
  });
});

describe('item 2: a template field save refreshes the tidy check', () => {
  it('includes the tidy key, the list and the detail', () => {
    const keys = signTemplateChangeQueryKeys('tpl-1').map((k) => k.join('/'));
    expect(keys).toContain(TIDY_QUERY_KEY.join('/'));
    expect(TIDY_QUERY_KEY).toEqual(['sign', 'templates', 'tidy']);
    expect(keys).toContain('sign/templates/list');
    expect(keys).toContain('sign/templates/detail/tpl-1');
  });

  it('skips the detail with no id', () => {
    const keys = signTemplateChangeQueryKeys().map((k) => k.join('/'));
    expect(keys).toEqual(['sign/templates/list', 'sign/templates/tidy']);
  });

  it('the templates route invalidates through it', () => {
    expect(source('../src/routes/sign-templates.tsx')).toContain('signTemplateChangeQueryKeys(id)');
  });
});

describe('item 4: no number suggestion at the sequence cap', () => {
  const register = (maxSeq: number) => ({ groups: [{ year: 2026, kind: 'HDMB', maxSeq }] }) as never;

  it('returns null once the last sequence is used', () => {
    expect(SIGN_NUMBERING_SEQ_MAX).toBe(999999);
    expect(suggestNextContractNumber(register(999999), { kind: 'HDMB', year: 2026 })).toBeNull();
  });

  it('still suggests the last sequence and a new year', () => {
    expect(suggestNextContractNumber(register(999998), { kind: 'HDMB', year: 2026 })?.seq).toBe(999999);
    expect(suggestNextContractNumber(register(999999), { kind: 'HDMB', year: 2027 })?.seq).toBe(1);
  });

  it('shows a hint in both languages and in both screens', () => {
    expect(en.sign.numbering.seqCapHint).toContain('{kind}');
    expect(viCatalog.sign.numbering.seqCapHint).toContain('{year}');
    expect(source('../src/components/sign/contract-drafter-dialog.tsx')).toContain('drafter-contract-number-cap');
    expect(source('../src/components/sign/sign-number-register-drawer.tsx')).toContain('sign-numbering-next-cap-');
  });
});

describe('item 5: a dropped deep-linked template leaves the URL', () => {
  it('clears template when the URL still names the dropped id', () => {
    expect(signTemplatesSearchAfterDrop({ template: 'a' }, 'a')).toEqual({});
  });

  it('leaves the URL alone otherwise', () => {
    expect(signTemplatesSearchAfterDrop({ template: 'b' }, 'a')).toBeNull();
    expect(signTemplatesSearchAfterDrop({}, 'a')).toBeNull();
    expect(signTemplatesSearchAfterDrop({ template: 'a' }, null)).toBeNull();
  });

  it('the route navigates with replace', () => {
    const route = source('../src/routes/sign-templates.tsx');
    expect(route).toContain('signTemplatesSearchAfterDrop(');
    expect(route).toMatch(/search: nextSearch,\s*replace: true/u);
  });
});

describe('item 6: Save as template re-keys picks against the fresh read', () => {
  it('keeps picks that do not clash', () => {
    const picks = [{ fieldKey: 'buyer_name', label: 'Buyer' }];
    expect(rekeyPicksAgainstFields([{ fieldKey: 'signature' }], picks)).toEqual(picks);
  });

  it('gives a clashing pick the next free key', () => {
    expect(rekeyPicksAgainstFields([{ fieldKey: 'signature' }], [{ fieldKey: 'signature' }])).toEqual([
      { fieldKey: 'signature_2' },
    ]);
  });

  it('re-keys an earlier re-keyed pick when a fresh field took it', () => {
    expect(
      rekeyPicksAgainstFields([{ fieldKey: 'signature' }, { fieldKey: 'signature_2' }], [{ fieldKey: 'signature_2' }]),
    ).toEqual([{ fieldKey: 'signature_3' }]);
  });

  it('keeps two picks from colliding with each other', () => {
    expect(
      rekeyPicksAgainstFields([{ fieldKey: 'date' }], [{ fieldKey: 'date' }, { fieldKey: 'date_2' }]).map(
        (p) => p.fieldKey,
      ),
    ).toEqual(['date_2', 'date_3']);
  });

  it('compares keys normalized', () => {
    expect(rekeyPicksAgainstFields([{ fieldKey: 'Signature' }], [{ fieldKey: 'signature' }])).toEqual([
      { fieldKey: 'signature_2' },
    ]);
  });

  it('applySelected saves the re-keyed picks', () => {
    const dialog = source('../src/components/sign/save-as-template-dialog.tsx');
    expect(dialog).toContain('rekeyPicksAgainstFields(detail.fields, picked)');
    expect(dialog).toContain('setAppliedCount(toAdd.length)');
  });
});

describe('item 7: the batch confirmation lists the selected titles', () => {
  const titles: Record<string, string> = { a: 'HĐ A', b: 'HĐ B', c: '  ', d: 'HĐ D', e: 'HĐ E', f: 'HĐ F', g: 'HĐ G' };
  const titleOf = (id: string) => titles[id];

  it('lists the first 5 and counts the rest', () => {
    const out = expiringConfirmTitles(['a', 'b', 'c', 'd', 'e', 'f', 'g'], titleOf, 'Untitled');
    expect(EXPIRING_CONFIRM_TITLE_LIMIT).toBe(5);
    expect(out.items.map((i) => i.title)).toEqual(['HĐ A', 'HĐ B', 'Untitled', 'HĐ D', 'HĐ E']);
    expect(out.more).toBe(2);
  });

  it('uses the fallback for unknown ids and drops duplicates', () => {
    const out = expiringConfirmTitles(['a', 'a', 'zz'], titleOf, 'Untitled');
    expect(out.items).toEqual([
      { envelopeId: 'a', title: 'HĐ A' },
      { envelopeId: 'zz', title: 'Untitled' },
    ]);
    expect(out.more).toBe(0);
  });

  it('honours a custom limit', () => {
    expect(expiringConfirmTitles(['a', 'b', 'd'], titleOf, 'x', 1)).toMatchObject({ more: 2 });
    expect(expiringConfirmTitles(['a', 'b'], titleOf, 'x', Number.NaN).items).toHaveLength(2);
  });

  it('has the list label and the "+N" copy in both languages', () => {
    expect(en.sign.expiringLinks.confirmListLabel).toBeTruthy();
    expect(viCatalog.sign.expiringLinks.confirmListLabel).toBeTruthy();
    expect(en.sign.expiringLinks.confirmMoreTitles).toContain('{count');
    expect(viCatalog.sign.expiringLinks.confirmMoreTitles).toContain('{count');
  });
});

describe('item 8: a refused Vy invite draft on a confidential kind', () => {
  it('recognizes the server code', () => {
    expect(isConfidentialAiDraftRefusal({ code: SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN })).toBe(true);
    expect(isConfidentialAiDraftRefusal({ code: 'FORBIDDEN' })).toBe(false);
    expect(isConfidentialAiDraftRefusal(null)).toBe(false);
    expect(isConfidentialAiDraftRefusal('SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN')).toBe(false);
  });

  it('is not mapped to a generic extend or remind error', () => {
    expect(expiringLinkErrorKey({ code: SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN })).toBeNull();
  });

  it('shows the existing confidential note', () => {
    expect(en.sign.expiringLinks.confidentialNote).toBeTruthy();
    expect(viCatalog.sign.expiringLinks.confidentialNote).toBeTruthy();
    const composer = source('../src/components/sign/vy-invite-composer.tsx');
    expect(composer).toContain('isConfidentialAiDraftRefusal');
    expect(composer).toContain("tExpiring('confidentialNote')");
    expect(source('../src/components/sign/sign-expiring-links-panel.tsx')).toContain('isConfidentialAiDraftRefusal');
  });
});

describe('item 9: the extend reuses the version an earlier extend returned', () => {
  it('takes the newer known version', () => {
    expect(expiringExpectedVersion(3, 4)).toBe(4);
    expect(expiringExpectedVersion(5, 4)).toBe(5);
    expect(expiringExpectedVersion(undefined, 2)).toBe(2);
    expect(expiringExpectedVersion(0, undefined)).toBe(0);
  });

  it('is undefined when nothing valid is known', () => {
    expect(expiringExpectedVersion(undefined, undefined)).toBeUndefined();
    expect(expiringExpectedVersion(-1, 1.5)).toBeUndefined();
  });

  it('the panel stores the returned version and explains hasPasscode', () => {
    const panel = source('../src/components/sign/sign-expiring-links-panel.tsx');
    expect(panel).toContain('extendedVersionsRef.current = { ...extendedVersionsRef.current, [envelopeId]: result.version }');
    expect(panel).toMatch(/\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*hasPasscode: false/u);
  });
});

describe('new copy', () => {
  it('has no em or en dashes', () => {
    const copy = [
      en.sign.templateTidy.flagLowCompletionHint,
      viCatalog.sign.templateTidy.flagLowCompletionHint,
      en.sign.numbering.seqCapHint,
      viCatalog.sign.numbering.seqCapHint,
      en.sign.expiringLinks.confirmListLabel,
      viCatalog.sign.expiringLinks.confirmListLabel,
      en.sign.expiringLinks.confirmMoreTitles,
      viCatalog.sign.expiringLinks.confirmMoreTitles,
    ];
    for (const text of copy) expect(DASH_RE.test(text)).toBe(false);
  });
});
