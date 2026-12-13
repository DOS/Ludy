// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 78 (#8473): the contract number register.
// - Parser (default and custom patterns, org first, dates rejected) and formatter (padding, empty company code)
// - Kind code keyword map (AI off) and the mapping of a Vy folder suggestion, "thuê" never "thuế"
// - Register: grouping by year and kind, duplicates, gaps (capped list, full count), next number across years and kinds
// - CSV for the accountant: BOM, CRLF, RFC 4180 quoting, formula injection guard, Vietnamese text kept
// - Bounded paging with the truncated flag, number in the envelope title, settings kept per workspace
// - SignNumberRegisterPanel SSR (truncated alert, duplicate badge, gaps, unnumbered rows, Vy hidden when not allowed)
// - VI/EN key parity of sign.numbering with no em or en dashes
// - Wave 20 polish (#8485): sequence cap, visibility hint, Vy error apart from export, live region, wrapped titles,
//   tab and CR cells
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { SIGN_STARTER_TEMPLATE_KINDS } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_NUMBERING_CSV_BOM,
  SIGN_NUMBERING_DEFAULT_PATTERN,
  SIGN_NUMBERING_GAP_LIST_CAP,
  SIGN_NUMBERING_SEQ_MAX,
  SIGN_STARTER_KIND_CODE,
  buildNumberRegister,
  buildNumberRegisterCsv,
  clampContractSeq,
  compileNumberPattern,
  fetchNumberingEnvelopes,
  findNumberConflicts,
  formatContractNumber,
  isValidNumberPattern,
  kindCodeFromFolderSuggestion,
  loadNumberingSettings,
  normalizeOrgCode,
  numberRegisterCsvFilename,
  numberingVisibilityLimited,
  numberingYearFor,
  parseContractNumber,
  sanitizeNumberingCsvCell,
  saveNumberingSettings,
  suggestKindCodeFromText,
  suggestNextContractNumber,
  titleWithContractNumber,
  type SignNumberingCsvLabels,
  type SignNumberingEnvelope,
} from '../src/lib/sign-contract-numbering.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listEnvelopes: vitest.fn(),
    suggestFolder: vitest.fn(),
  },
}));

// The real button reads the AI meter through a query; these tests only check where the Vy part shows.
vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

import { SignNumberRegisterPanel } from '../src/components/sign/sign-number-register-drawer.tsx';

const DASHES = /[\u2013\u2014]/;

function env(id: string, title: string, createdAt = '2026-03-01T02:00:00.000Z', status = 'completed'): SignNumberingEnvelope {
  return { id, title, status, createdAt };
}

const LABELS: SignNumberingCsvLabels = {
  headers: {
    year: 'Năm',
    kind: 'Loại',
    seq: 'Số thứ tự',
    number: 'Số hợp đồng',
    title: 'Tên hồ sơ',
    status: 'Trạng thái',
    createdAt: 'Ngày tạo',
    note: 'Ghi chú',
  },
  duplicate: 'Trùng số',
  gap: 'Số bị bỏ qua',
  status: (status) => (status === 'completed' ? 'Hoàn tất' : status),
};

afterEach(() => {
  vitest.unstubAllGlobals();
});

function stubStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vitest.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  });
  return store;
}

describe('parseContractNumber', () => {
  it('reads the common Vietnamese SME shapes with the default pattern', () => {
    expect(parseContractNumber('05/2026/HĐDV-ABC - Hợp đồng dịch vụ - Công ty B')).toEqual({
      raw: '05/2026/HĐDV-ABC',
      seq: 5,
      year: 2026,
      kind: 'HĐDV',
      org: 'ABC',
    });
    const noOrg = parseContractNumber('Hợp đồng mua bán số 12/2025/HĐMB');
    expect(noOrg).toMatchObject({ seq: 12, year: 2025, kind: 'HĐMB', org: null });
    expect(parseContractNumber('Biên bản nghiệm thu 3/2026/BBNT')).toMatchObject({ seq: 3, kind: 'BBNT' });
  });

  it('does not take a date or a plain title for a contract number', () => {
    expect(parseContractNumber('Biên bản họp ngày 12/05/2026')).toBeNull();
    expect(parseContractNumber('Hợp đồng dịch vụ - Công ty B')).toBeNull();
    expect(parseContractNumber('')).toBeNull();
    expect(parseContractNumber('00/2026/HĐDV')).toBeNull();
    expect(parseContractNumber('05/1890/HĐDV')).toBeNull();
  });

  it('reads custom patterns, org first ones included, and falls back to the default pattern', () => {
    const orgFirst = '{org}-{kind}/{year}/{seq:03}';
    expect(isValidNumberPattern(orgFirst)).toBe(true);
    expect(parseContractNumber('ABC-HĐLĐ/2026/007 Nguyễn Văn An', orgFirst)).toMatchObject({
      seq: 7,
      year: 2026,
      kind: 'HĐLĐ',
      org: 'ABC',
    });
    expect(parseContractNumber('HĐLĐ/2026/008 Trần Thị Bình', orgFirst)).toMatchObject({ seq: 8, org: null });
    expect(parseContractNumber('05/2026/HĐDV - cũ', orgFirst)).toMatchObject({ seq: 5, kind: 'HĐDV' });
  });

  it('refuses patterns without a sequence, year or kind, with repeated tokens or tokens back to back', () => {
    expect(compileNumberPattern(SIGN_NUMBERING_DEFAULT_PATTERN)).not.toBeNull();
    expect(isValidNumberPattern('{seq}/{year}')).toBe(false);
    expect(isValidNumberPattern('{seq}/{year}/{kind}/{seq}')).toBe(false);
    expect(isValidNumberPattern('{seq}{year}/{kind}')).toBe(false);
    expect(isValidNumberPattern('{seq:9}/{year}/{kind}')).toBe(false);
    expect(isValidNumberPattern('{seq}/{year}/{kind}/{oops}')).toBe(false);
    expect(isValidNumberPattern('')).toBe(false);
  });
});

describe('formatContractNumber', () => {
  it('pads the sequence and drops the company part when there is no code', () => {
    expect(formatContractNumber({ seq: 5, year: 2026, kind: 'HĐDV', org: 'abc' })).toBe('05/2026/HĐDV-ABC');
    expect(formatContractNumber({ seq: 5, year: 2026, kind: 'HĐDV', org: '' })).toBe('05/2026/HĐDV');
    expect(formatContractNumber({ seq: 123, year: 2026, kind: 'hđmb' })).toBe('123/2026/HĐMB');
    expect(formatContractNumber({ seq: 7, year: 2026, kind: 'HĐLĐ', org: '' }, '{org}-{kind}/{year}/{seq:03}')).toBe(
      'HĐLĐ/2026/007',
    );
  });

  it('round-trips through the parser', () => {
    const text = formatContractNumber({ seq: 9, year: 2027, kind: 'NDA', org: 'XYZ' });
    expect(parseContractNumber(text)).toMatchObject({ seq: 9, year: 2027, kind: 'NDA', org: 'XYZ' });
  });

  it('normalises the company code to upper-case letters and digits', () => {
    expect(normalizeOrgCode(' ab-c 1 ')).toBe('ABC1');
    expect(normalizeOrgCode('đức')).toBe('ĐỨC');
  });
});

describe('kind code suggestion', () => {
  it('maps titles to kind codes, with diacritics and without', () => {
    expect(suggestKindCodeFromText('Hợp đồng dịch vụ thiết kế - Công ty B')).toBe('HĐDV');
    expect(suggestKindCodeFromText('Hợp đồng thuê văn phòng')).toBe('HĐTN');
    expect(suggestKindCodeFromText('Hop dong mua ban hang hoa')).toBe('HĐMB');
    expect(suggestKindCodeFromText('Hợp đồng lao động - Nguyễn Văn An')).toBe('HĐLĐ');
    expect(suggestKindCodeFromText('Thỏa thuận bảo mật thông tin')).toBe('NDA');
    expect(suggestKindCodeFromText('Phụ lục hợp đồng dịch vụ số 1')).toBe('PLHĐ');
    expect(suggestKindCodeFromText('Biên bản nghiệm thu và thanh lý hợp đồng')).toBe('BBNTTL');
    expect(suggestKindCodeFromText('Biên bản thanh lý hợp đồng')).toBe('BBTL');
    expect(suggestKindCodeFromText('Service agreement with Acme')).toBe('HĐDV');
    expect(suggestKindCodeFromText('Hợp đồng dịch vụ tuyển dụng')).toBe('HĐDV');
  });

  it('never reads a tax word as a lease', () => {
    expect(suggestKindCodeFromText('Hợp đồng thuê mặt bằng')).toBe('HĐTN');
    expect(suggestKindCodeFromText('Tờ khai thuế quý 1')).toBeNull();
  });

  it('lets a number already in the title decide, and gives null for nothing known', () => {
    expect(suggestKindCodeFromText('05/2026/HĐKV - Thiết kế logo')).toBe('HĐKV');
    expect(suggestKindCodeFromText('Tài liệu không rõ')).toBeNull();
    expect(suggestKindCodeFromText('')).toBeNull();
  });

  it('maps Vy folder names through the same map and falls back to the title', () => {
    expect(kindCodeFromFolderSuggestion('Thuê mặt bằng', 'Hợp đồng số 1')).toEqual({ code: 'HĐTN', fromSuggestion: true });
    expect(kindCodeFromFolderSuggestion('Nhân sự', 'x')).toEqual({ code: 'HĐLĐ', fromSuggestion: true });
    expect(kindCodeFromFolderSuggestion('Hợp đồng chung', 'Hợp đồng dịch vụ')).toEqual({
      code: 'HĐDV',
      fromSuggestion: false,
    });
    expect(kindCodeFromFolderSuggestion(null, 'Tài liệu')).toEqual({ code: null, fromSuggestion: false });
  });

  it('has a kind code for every starter contract', () => {
    for (const kind of SIGN_STARTER_TEMPLATE_KINDS) expect(SIGN_STARTER_KIND_CODE[kind]).toBeTruthy();
  });
});

describe('buildNumberRegister and the next number', () => {
  const envelopes = [
    env('a1', '01/2026/HĐDV - Dịch vụ A', '2026-01-05T02:00:00.000Z'),
    env('a2', '02/2026/HĐDV - Dịch vụ B', '2026-01-09T02:00:00.000Z'),
    env('a3', '02/2026/HĐDV - Dịch vụ C', '2026-01-10T02:00:00.000Z', 'voided'),
    env('a4', '05/2026/HĐDV - Dịch vụ D', '2026-02-01T02:00:00.000Z'),
    env('b1', '07/2025/HĐDV - Năm cũ', '2025-11-01T02:00:00.000Z'),
    env('c1', '01/2026/HĐMB - Mua bán', '2026-02-02T02:00:00.000Z'),
    env('u1', 'Hợp đồng thuê văn phòng - Công ty B', '2026-02-03T02:00:00.000Z', 'draft'),
  ];

  it('groups by year (newest first) and kind, and flags duplicates and gaps', () => {
    const register = buildNumberRegister(envelopes);
    expect(register.groups.map((g) => `${g.year}-${g.kind}`)).toEqual(['2026-HĐDV', '2026-HĐMB', '2025-HĐDV']);
    const dv = register.groups[0];
    expect(dv?.duplicateSeqs).toEqual([2]);
    expect(dv?.gaps).toEqual([3, 4]);
    expect(dv?.gapCount).toBe(2);
    expect(dv?.maxSeq).toBe(5);
    expect(dv?.entries.filter((e) => e.duplicate).map((e) => e.id)).toEqual(['a2', 'a3']);
    expect(register.numberedCount).toBe(6);
    expect(register.duplicateCount).toBe(1);
    expect(register.gapCount).toBe(2);
    expect(register.unnumbered.map((e) => e.id)).toEqual(['u1']);
  });

  it('suggests the next number per kind and year, and starts a new year at 01', () => {
    const register = buildNumberRegister(envelopes);
    expect(suggestNextContractNumber(register, { kind: 'HĐDV', year: 2026, org: 'ABC' })?.number).toBe('06/2026/HĐDV-ABC');
    expect(suggestNextContractNumber(register, { kind: 'HĐMB', year: 2026 })?.number).toBe('02/2026/HĐMB');
    expect(suggestNextContractNumber(register, { kind: 'HĐTN', year: 2026 })?.number).toBe('01/2026/HĐTN');
    expect(suggestNextContractNumber(register, { kind: 'HĐDV', year: 2025 })?.number).toBe('08/2025/HĐDV');
    expect(suggestNextContractNumber(register, { kind: 'HĐDV', year: 2027 })?.number).toBe('01/2027/HĐDV');
  });

  it('caps the listed gaps but counts every missing number', () => {
    const register = buildNumberRegister([env('g1', '1/2026/HĐDV'), env('g2', '999/2026/HĐDV')]);
    const group = register.groups[0];
    expect(group?.gaps.length).toBe(SIGN_NUMBERING_GAP_LIST_CAP);
    expect(group?.gapCount).toBe(997);
    expect(register.gapCount).toBe(997);
  });

  it('finds the envelopes that already use a number', () => {
    const register = buildNumberRegister(envelopes);
    expect(findNumberConflicts(register, '05/2026/HĐDV').map((e) => e.id)).toEqual(['a4']);
    expect(findNumberConflicts(register, '06/2026/HĐDV')).toEqual([]);
    expect(findNumberConflicts(register, 'không phải số')).toEqual([]);
  });

  it('takes the year from the effective date, else the current year in Vietnam', () => {
    expect(numberingYearFor('2027-01-02')).toBe(2027);
    expect(numberingYearFor('', new Date('2026-12-31T18:00:00.000Z'))).toBe(2027);
    expect(numberingYearFor('bad', new Date('2026-06-01T00:00:00.000Z'))).toBe(2026);
  });
});

describe('CSV for the accountant', () => {
  it('guards formula injection and quotes per RFC 4180', () => {
    expect(sanitizeNumberingCsvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(sanitizeNumberingCsvCell('+84 90')).toBe("'+84 90");
    expect(sanitizeNumberingCsvCell('-5')).toBe("'-5");
    expect(sanitizeNumberingCsvCell('@cmd')).toBe("'@cmd");
    expect(sanitizeNumberingCsvCell('  =1+1')).toBe("'  =1+1");
    expect(sanitizeNumberingCsvCell('a,b')).toBe('"a,b"');
    expect(sanitizeNumberingCsvCell('nói "có"')).toBe('"nói ""có"""');
    expect(sanitizeNumberingCsvCell('Hợp đồng')).toBe('Hợp đồng');
  });

  it('writes a BOM, CRLF lines, entries and gap rows in sequence order, Vietnamese kept', () => {
    const register = buildNumberRegister([
      env('a1', '01/2026/HĐDV - Dịch vụ, gói A', '2026-01-05T02:00:00.000Z'),
      env('a2', '03/2026/HĐDV - =HYPERLINK("x")', '2026-01-09T02:00:00.000Z'),
      env('a3', '03/2026/HĐDV - Bản trùng', '2026-01-10T02:00:00.000Z'),
    ]);
    const csv = buildNumberRegisterCsv(register, LABELS);
    expect(csv.startsWith(SIGN_NUMBERING_CSV_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('Năm,Loại,Số thứ tự,Số hợp đồng,Tên hồ sơ,Trạng thái,Ngày tạo,Ghi chú');
    expect(lines[1]).toBe('2026,HĐDV,1,01/2026/HĐDV,"01/2026/HĐDV - Dịch vụ, gói A",Hoàn tất,2026-01-05,');
    expect(lines[2]).toBe('2026,HĐDV,2,,,,,Số bị bỏ qua');
    expect(lines[3]).toBe('2026,HĐDV,3,03/2026/HĐDV,"03/2026/HĐDV - =HYPERLINK(""x"")",Hoàn tất,2026-01-09,Trùng số');
    expect(lines[4]).toContain('Bản trùng');
    expect(lines).toHaveLength(5);
    expect(csv.replaceAll('\r\n', '')).not.toContain('\n');
  });

  it('names the file with the date only when it is a real date', () => {
    expect(numberRegisterCsvFilename('2026-03-04')).toBe('ludy-sign-contract-numbers-2026-03-04.csv');
    expect(numberRegisterCsvFilename('../x')).toBe('ludy-sign-contract-numbers-export.csv');
  });
});

describe('reading envelopes and keeping settings', () => {
  it('reads pages until the list ends, and says when the bound cut it short', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({
      id: `e${i}`,
      title: `${i + 1}/2026/HĐDV`,
      status: 'completed',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const list = vitest.fn(async ({ limit, offset }: { limit: number; offset: number }) => ({
      items: all.slice(offset, offset + limit),
      hasMore: offset + limit < all.length,
      totalCount: all.length,
    }));
    const cut = await fetchNumberingEnvelopes(list, { pageSize: 100, maxPages: 2 });
    expect(cut.items).toHaveLength(200);
    expect(cut.truncated).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);

    list.mockClear();
    const full = await fetchNumberingEnvelopes(list, { pageSize: 100, maxPages: 5 });
    expect(full.items).toHaveLength(250);
    expect(full.truncated).toBe(false);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('puts the number in front of the title once, within 280 characters', () => {
    expect(titleWithContractNumber('Hợp đồng dịch vụ - Công ty B', '05/2026/HĐDV')).toBe(
      '05/2026/HĐDV - Hợp đồng dịch vụ - Công ty B',
    );
    expect(titleWithContractNumber('05/2026/HĐDV - Hợp đồng', '05/2026/HĐDV')).toBe('05/2026/HĐDV - Hợp đồng');
    expect(titleWithContractNumber('Hợp đồng', '  ')).toBe('Hợp đồng');
    expect(titleWithContractNumber('11/2026/HĐDV - Cũ', '1/2026/HĐDV')).toBe('1/2026/HĐDV - 11/2026/HĐDV - Cũ');
    expect(titleWithContractNumber('Hợp đồng số 1/2026/HĐDV', '1/2026/HĐDV')).toBe('Hợp đồng số 1/2026/HĐDV');
    expect(titleWithContractNumber('a'.repeat(300), '01/2026/HĐDV').length).toBe(280);
  });

  it('saves settings per workspace and falls back to the default on bad data', () => {
    const store = stubStorage();
    saveNumberingSettings('acme', { pattern: '{kind}/{year}/{seq:03}', orgCode: 'abc' });
    expect(loadNumberingSettings('acme')).toEqual({ pattern: '{kind}/{year}/{seq:03}', orgCode: 'ABC' });
    expect(loadNumberingSettings('other')).toEqual({ pattern: SIGN_NUMBERING_DEFAULT_PATTERN, orgCode: '' });
    store.set('ludy.sign.numbering.v1:acme', '{"pattern":"{seq}","orgCode":5}');
    expect(loadNumberingSettings('acme')).toEqual({ pattern: SIGN_NUMBERING_DEFAULT_PATTERN, orgCode: '' });
    store.set('ludy.sign.numbering.v1:acme', 'not json');
    expect(loadNumberingSettings('acme')).toEqual({ pattern: SIGN_NUMBERING_DEFAULT_PATTERN, orgCode: '' });
  });

  it('keeps working when storage is unavailable', () => {
    vitest.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => saveNumberingSettings('acme', { pattern: SIGN_NUMBERING_DEFAULT_PATTERN, orgCode: 'X' })).not.toThrow();
    expect(loadNumberingSettings('acme')).toEqual({ pattern: SIGN_NUMBERING_DEFAULT_PATTERN, orgCode: '' });
  });
});

function renderWith(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function panel(overrides: Partial<Parameters<typeof SignNumberRegisterPanel>[0]> = {}) {
  return (
    <SignNumberRegisterPanel
      settings={{ pattern: SIGN_NUMBERING_DEFAULT_PATTERN, orgCode: 'ABC' }}
      onSettingsChange={() => undefined}
      envelopes={[
        env('a1', '01/2026/HĐDV-ABC - Dịch vụ A'),
        env('a2', '01/2026/HĐDV-ABC - Dịch vụ B'),
        env('a3', '04/2026/HĐDV-ABC - Dịch vụ C'),
        env('u1', 'Hợp đồng thuê văn phòng - Công ty B', '2026-03-02T02:00:00.000Z', 'draft'),
      ]}
      truncated={false}
      isLoading={false}
      error={null}
      year={2026}
      canAskVy={false}
      vySuggestions={{}}
      vyPendingId={null}
      onAskVy={() => undefined}
      onExportCsv={() => undefined}
      {...overrides}
    />
  );
}

describe('SignNumberRegisterPanel SSR rendering and i18n parity', () => {
  it('shows groups, the duplicate badge, the gaps, the next number and the unnumbered rows', () => {
    const html = renderWith(panel());
    expect(html).toContain('data-testid="sign-number-register-panel"');
    expect(html).toContain('data-testid="sign-numbering-group-2026-HĐDV"');
    expect(html).toContain('data-testid="sign-numbering-duplicate-a1"');
    expect(html).toContain('data-testid="sign-numbering-duplicate-a2"');
    expect(html).not.toContain('data-testid="sign-numbering-duplicate-a3"');
    expect(html).toContain('Số bị bỏ qua: 2, 3');
    expect(html).toContain('05/2026/HĐDV-ABC');
    expect(html).toContain('data-testid="sign-numbering-unnumbered-u1"');
    expect(html).toContain('data-testid="sign-numbering-rule-u1"');
    expect(html).toContain('Theo từ khóa: HĐTN');
    expect(html).toContain('data-testid="sign-numbering-export-csv"');
    expect(html).not.toContain('data-testid="sign-numbering-truncated"');
    expect(html).not.toContain('data-testid="sign-numbering-ask-vy-u1"');
  });

  it('says when the list was cut short and shows the Vy control and its proposal when allowed', () => {
    const html = renderWith(
      panel({
        truncated: true,
        canAskVy: true,
        vySuggestions: { u1: { ai: 'used', code: 'HĐTN', fromSuggestion: true, reason: 'Thuê văn phòng.' } },
      }),
      'en',
    );
    expect(html).toContain('data-testid="sign-numbering-truncated"');
    expect(html).toContain('data-testid="sign-numbering-ask-vy-u1"');
    expect(html).toContain('data-testid="sign-numbering-vy-u1"');
    expect(html).toContain('data-testid="sign-numbering-use-vy-u1"');
    expect(html).toContain('Vy suggests kind HĐTN');
  });

  it('shows the AI-off note for a Vy reply that did not run, and the empty state with no numbers', () => {
    const html = renderWith(
      panel({
        envelopes: [env('u1', 'Tài liệu không rõ')],
        canAskVy: true,
        vySuggestions: { u1: { ai: 'off', code: null, fromSuggestion: false, reason: '' } },
      }),
    );
    expect(html).toContain('data-testid="sign-numbering-empty"');
    expect(html).toContain('AI đang tắt. Gợi ý theo từ khóa vẫn dùng được.');
    expect(html).not.toContain('data-testid="sign-numbering-rule-u1"');
  });

  it('keeps the numbering keys identical in VI and EN, with no em or en dashes', () => {
    const viBlock = vi.sign.numbering as Record<string, string>;
    const enBlock = en.sign.numbering as Record<string, string>;
    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const value of [...Object.values(viBlock), ...Object.values(enBlock)]) expect(value).not.toMatch(DASHES);
    expect(viBlock['askVy']).not.toMatch(/trợ lý/i);
  });
});

describe('number register polish (#8485)', () => {
  it('caps the sequence at the 6 digits the parser reads back', () => {
    expect(SIGN_NUMBERING_SEQ_MAX).toBe(999_999);
    expect(clampContractSeq(1_234_567)).toBe(999_999);
    expect(clampContractSeq(Number.NaN)).toBe(1);
    expect(clampContractSeq(0)).toBe(1);
    expect(clampContractSeq(5.7)).toBe(5);
    expect(formatContractNumber({ seq: 1_234_567, year: 2026, kind: 'HĐDV' })).toBe('999999/2026/HĐDV');
    expect(formatContractNumber({ seq: Number.NaN, year: 2026, kind: 'HĐDV' })).toBe('01/2026/HĐDV');
    const written = formatContractNumber({ seq: 1_234_567, year: 2026, kind: 'HĐDV', org: 'ABC' });
    expect(parseContractNumber(`${written} - Dịch vụ`)?.seq).toBe(999_999);
    const register = buildNumberRegister([env('x', '999999/2026/HĐDV-ABC - Dịch vụ cuối')]);
    // At the cap there is no suggestion (repeating 999999 would be a duplicate); the screen shows a hint (#8552).
    expect(suggestNextContractNumber(register, { kind: 'HĐDV', year: 2026, org: 'ABC' })).toBeNull();
    const below = buildNumberRegister([env('y', '999998/2026/HĐDV-ABC - Dịch vụ')]);
    expect(suggestNextContractNumber(below, { kind: 'HĐDV', year: 2026, org: 'ABC' })?.seq).toBe(999_999);
    expect(suggestNextContractNumber(register, { kind: 'HĐDV', year: 2027, org: 'ABC' })?.seq).toBe(1);
  });

  it('flags a filtered list only for a known role other than owner or admin', () => {
    expect(numberingVisibilityLimited('owner')).toBe(false);
    expect(numberingVisibilityLimited('admin')).toBe(false);
    expect(numberingVisibilityLimited('member')).toBe(true);
    expect(numberingVisibilityLimited('viewer')).toBe(true);
    expect(numberingVisibilityLimited(null)).toBe(false);
    expect(numberingVisibilityLimited('')).toBe(false);
  });

  it('shows the visibility hint and the Vy error, keeps the loading status and the Vy live region mounted', () => {
    const plain = renderWith(panel({ canAskVy: true }));
    expect(plain).not.toContain('data-testid="sign-numbering-visibility-hint"');
    expect(plain).not.toContain('data-testid="sign-numbering-vy-error"');
    expect(plain).toContain('data-testid="sign-numbering-loading"');
    expect(plain).toContain('data-testid="sign-numbering-vy-live-u1"');
    expect(plain).toContain('aria-live="polite"');
    expect(plain).toMatch(/class="[^"]*break-words[^"]*" data-testid="sign-numbering-entry-title-a1"/);
    expect(plain).toMatch(/class="[^"]*break-words[^"]*" data-testid="sign-numbering-unnumbered-title-u1"/);

    const limited = renderWith(panel({ limitedVisibility: true, vyError: 'Vy không trả lời.' }), 'en');
    expect(limited).toContain('data-testid="sign-numbering-visibility-hint"');
    expect(limited).toContain(en.sign.numbering.visibilityHint);
    expect(limited).toContain('data-testid="sign-numbering-vy-error"');
    expect(limited).toContain('Vy không trả lời.');
  });

  it('neutralizes CSV cells that start with a tab or a carriage return', () => {
    expect(sanitizeNumberingCsvCell('\tcmd')).toBe("'\tcmd");
    expect(sanitizeNumberingCsvCell('\rcmd')).toBe(`"'\rcmd"`);
  });
});
