// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Contract Vault scoring, diacritic folding, and SQL visibility filter tests (#4439).
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import type { QueryContext } from '@ludy/kernel-runtime';
import {
  buildVaultPortfolioSummary,
  foldVaultSearchText,
  parseSignVaultQuery,
  scoreSignVaultCandidates,
  vaultPortfolioSummary,
  vaultSearch,
  type SignVaultCandidateInput,
} from '../src/vault.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000010';
const MEMBER_ID = '01900000-0000-7000-8000-000000000014';
const ENV_1 = '01900000-0000-7000-8000-000000000201';
const ENV_2 = '01900000-0000-7000-8000-000000000202';

function createFakeTrx(
  onQuery: (compiled: CompiledQuery) => QueryResult<Record<string, unknown>>,
): { trx: Transaction<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      return onQuery(compiled) as QueryResult<R>;
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => conn,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (inst) => new PostgresIntrospector(inst),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { trx: db as unknown as Transaction<Database>, queries };
}

function makeUserQueryCtx(trx: Transaction<Database>, userId: string, role: MemberRole): QueryContext {
  return {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user', userId, aal: 'aal1', sessionId: 'sess-vault' },
    role,
    query: async () => ({ status: 'not_installed', module: 'sign' }),
    reviserOf: () => null,
    agent: null,
    memberVy: null,
    installed: () => true,
    command: () => null,
    open: async () => '',
    openMany: async (items) => items.map(() => ''),
  };
}

describe('scoreSignVaultCandidates deterministic search (#4439)', () => {
  const CANDIDATES: SignVaultCandidateInput[] = [
    {
      envelopeId: ENV_1,
      title: 'Hợp đồng dịch vụ phần mềm Minh Anh',
      subject: null,
      status: 'completed',
      sourceKind: 'standalone',
      pageCount: 3,
      completedAt: '2026-11-20T08:00:00.000Z',
      updatedAt: '2026-11-20T08:00:00.000Z',
      sharedSummaryJson: null,
      obligation: {
        counterpartyName: 'Công ty TNHH Thương mại Minh Anh',
        effectiveDate: '2026-12-01',
        expiryDate: '2027-11-30',
        renewalNoticeDays: 30,
        autoRenew: true,
        contractValue: '24000000.0000',
        currency: 'VND',
        obligationsJson: [
          {
            id: 'obl-1',
            title: 'Thanh toán đợt 1 theo hợp đồng',
            dueDate: '2026-12-15',
            status: 'pending',
            pageNumber: 2,
            quoteExcerpt: 'Thanh toán đợt 1 trị giá 12.000.000 VND trước ngày 15/12/2026.',
          },
        ],
      },
      analysis: {
        summaryText: 'Hợp đồng dịch vụ phần mềm thời hạn 12 tháng.',
        riskClausesJson: [
          {
            title: 'Phạt chậm thanh toán',
            severity: 'medium',
            pageNumber: 2,
            quote: 'Mức phạt chậm thanh toán là 0,05%/ngày trên số tiền chậm trả.',
            explanation: 'Cần theo dõi lịch thanh toán đúng hạn.',
          },
        ],
      },
    },
    {
      envelopeId: ENV_2,
      title: 'Thỏa thuận bảo mật thông tin Đại Dương',
      subject: null,
      status: 'sent',
      sourceKind: 'standalone',
      pageCount: 2,
      completedAt: null,
      updatedAt: '2026-11-21T08:00:00.000Z',
      sharedSummaryJson: {
        summaryText: 'Cam kết bảo mật tài liệu kỹ thuật kiến trúc đám mây trong 24 tháng.',
        keyTerms: [
          {
            label: 'Thời hạn bảo mật',
            value: '24 tháng kể từ ngày ký',
            pageNumber: 1,
            quoteExcerpt: 'Bên nhận cam kết giữ bí mật hồ sơ kỹ thuật trong 24 tháng.',
          },
        ],
      },
      obligation: null,
      analysis: null,
    },
  ];

  it('matches Vietnamese queries with or without diacritics, formats decimal money, and isolates entity tokens', () => {
    expect(foldVaultSearchText('Điều khoản Đền bù & Phạt chậm')).toBe('dieu khoan den bu phat cham');

    const penaltyMatches = scoreSignVaultCandidates(CANDIDATES, 'dieu khoan phat cham thanh toan la gi?');
    expect(penaltyMatches).toHaveLength(1);
    expect(penaltyMatches[0]?.envelopeId).toBe(ENV_1);
    expect(penaltyMatches[0]?.contractValue).toBe('24000000');
    expect(penaltyMatches[0]?.snippets.some((s) => s.kind === 'clause' && s.pageNumber === 2)).toBe(true);

    // Renewal intent question without entity filter surfaces only contracts with renewal/expiry terms.
    const renewalMatches = scoreSignVaultCandidates(CANDIDATES, 'Which contracts expire this quarter?');
    expect(renewalMatches.map((m) => m.envelopeId)).toEqual([ENV_1]);

    // Entity token + renewal intent ("Đại Dương hết hạn khi nào?") never leaks unrelated expiring contract ENV_1!
    const entityFiltered = scoreSignVaultCandidates(CANDIDATES, 'Đại Dương hết hạn khi nào?');
    expect(entityFiltered.map((m) => m.envelopeId)).toEqual([ENV_2]);
    expect(parseSignVaultQuery('Đại Dương hết hạn khi nào?').entityFoldedTokens).toEqual(['dai', 'duong']);

    // Sender shared summary prose (summaryText) and keyTerm quoteExcerpt are indexed accurately.
    const summaryTextMatches = scoreSignVaultCandidates(CANDIDATES, 'kiến trúc đám mây');
    expect(summaryTextMatches.map((m) => m.envelopeId)).toEqual([ENV_2]);
    expect(summaryTextMatches[0]?.snippets[0]?.kind).toBe('shared_summary');
    expect(scoreSignVaultCandidates(CANDIDATES, 'hồ sơ kỹ thuật').map((m) => m.envelopeId)).toEqual([ENV_2]);

    // Unmatched secret token returns empty array.
    expect(scoreSignVaultCandidates(CANDIDATES, 'BiMatKhongTonTai999')).toEqual([]);
  });

  it('compiles hr_contract, ADR-0047 meeting_minutes, and confirmed-obligation SQL filters in sign.vault.search', async () => {
    const { trx, queries } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('org_app_on')) {
        return { rows: [{ enabled: true }] };
      }
      if (compiled.sql.includes('from "ludy_sign"."envelope"')) {
        return {
          rows: [
            {
              id: ENV_1,
              title: 'Hợp đồng Minh Anh',
              subject: null,
              status: 'completed',
              source_kind: 'standalone',
              source_id: null,
              source_sha256: 'a'.repeat(64),
              page_count: 2,
              shared_summary_json: null,
              completed_at: '2026-11-20T00:00:00.000Z',
              updated_at: '2026-11-20T00:00:00.000Z',
              created_by: MEMBER_ID,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const memberCtx = makeUserQueryCtx(trx, MEMBER_ID, 'member');
    const res = await vaultSearch.handler(memberCtx, { question: 'Minh Anh', limit: 10 });
    expect(res.items).toHaveLength(1);

    const envelopeSql = queries.find((q) => q.sql.includes('from "ludy_sign"."envelope"'));
    expect(envelopeSql?.sql).toContain('can_access_meeting_minutes_envelope');
    expect(envelopeSql?.parameters).toContain('hr_contract');
    expect(envelopeSql?.parameters).toContain('meeting_minutes');

    const obligationSql = queries.find((q) => q.sql.includes('from "ludy_sign"."envelope_obligation"'));
    expect(obligationSql?.parameters).toContain('confirmed');
  });

  it('normalizes combining diacritic marks (\\p{M}) and omits stray colons in empty/partial clause labels (#4510)', () => {
    // NFD decomposed Vietnamese query should fold identically to precomposed NFC input and still match exact phrase.
    const nfdQuestion = 'Hơ\u0323p đô\u0300ng di\u0323ch vu\u0323 Minh Anh hê\u0301t ha\u0323n khi na\u0300o?';
    expect(foldVaultSearchText('Ho\u0300a Bi\u0300nh \u0301')).toBe('hoa binh');
    const nfdMatches = scoreSignVaultCandidates(CANDIDATES, nfdQuestion);
    expect(nfdMatches.map((m) => m.envelopeId)).toContain(ENV_1);

    // Non-composed combining accents on Latin tokens should strip cleanly instead of splitting tokens with spaces.
    const strayAccentMatch = scoreSignVaultCandidates(
      [
        {
          ...CANDIDATES[0]!,
          envelopeId: '01900000-0000-7000-8000-000000000099',
          title: 'Vendor\u0301 Agreement Alpha',
          obligation: null,
          analysis: {
            summaryText: 'Test combining mark cleanup.',
            riskClausesJson: [
              { title: 'Only Title', severity: 'low', pageNumber: 1, quote: '', explanation: '' },
              { title: '', severity: 'low', pageNumber: 1, quote: '', explanation: 'Only Explanation' },
              { title: '', severity: 'low', pageNumber: 1, quote: '', explanation: '' },
            ],
          },
        },
      ],
      'Vendor Only',
    );
    expect(strayAccentMatch).toHaveLength(1);
    const clauseExcerpts = strayAccentMatch[0]!.snippets
      .filter((s) => s.kind === 'clause')
      .map((s) => s.excerpt);
    expect(clauseExcerpts.sort()).toEqual(['Only Explanation', 'Only Title']);
    expect(clauseExcerpts.some((e) => e.startsWith(':') || e.endsWith(':'))).toBe(false);
  });

  it('indexes multi-doc page_text (including past 24k chars and full packetPageCount) and Playbook/KYC findings (#6023 Slice 7c-4)', () => {
    const longPrefix = 'Noi dung mo dau hop dong dich vu chung voi cac dieu khoan tieu chuan khong chua tu khoa tim kiem. '.repeat(260);
    const longPage = `${longPrefix}Dieu 14.3: Bao lanh thuc hien hop dong toi thieu 15% gia tri don hang truoc ngay 10 hang thang. Cac phu luc kem theo co hieu luc cung ngay.`;
    const multiDocCandidate: SignVaultCandidateInput = {
      envelopeId: ENV_1,
      title: 'Master Logistics Agreement 2027',
      subject: 'Phụ lục vận chuyển',
      status: 'completed',
      sourceKind: 'standalone',
      pageCount: 6,
      completedAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
      sharedSummaryJson: null,
      obligation: null,
      analysis: null,
      pageTexts: [
        {
          docIndex: 1,
          pageNumber: 1,
          globalPageNumber: 1,
          pageText: 'Cover page summary of Master Logistics Agreement 2027.',
        },
        {
          docIndex: 3,
          pageNumber: 2,
          globalPageNumber: 5,
          pageText: longPage,
        },
      ],
      playbookFindings: [
        {
          ruleTitle: 'Liability Cap Rule',
          severity: 'high',
          verdict: 'fail',
          rationale: 'Missing 100% liability cap clause in transport addendum.',
          pageNumber: 4,
          quoteExcerpt: 'Unlimited indemnity applies to carrier.',
          manualNote: null,
        },
      ],
      kycFindings: [
        {
          status: 'mismatch',
          documentKind: 'enterprise_registration',
          expectedEntityName: 'Cong ty Van tai Bien Dong',
          expectedTaxCode: '0319876543',
          extractedTaxCodes: ['0310000111'],
          extractedNationalIds: [],
          detailSummary: 'Extracted tax code differs from expected counterparty MST.',
          manualNote: null,
        },
      ],
    };

    const pageMatches = scoreSignVaultCandidates([multiDocCandidate], 'bao lanh thuc hien 15%');
    expect(pageMatches).toHaveLength(1);
    const pageSnip = pageMatches[0]?.snippets.find((s) => s.kind === 'page_text');
    expect(pageSnip).toBeDefined();
    expect(pageSnip?.pageNumber).toBe(5);
    expect(pageSnip?.docIndex).toBe(3);
    expect(pageSnip?.docPageNumber).toBe(2);
    expect(pageSnip?.excerpt).toContain('Bao lanh thuc hien');

    const playbookMatches = scoreSignVaultCandidates([multiDocCandidate], 'unlimited indemnity liability cap');
    expect(playbookMatches).toHaveLength(1);
    expect(playbookMatches[0]?.snippets.some((s) => s.kind === 'playbook' && s.pageNumber === 4)).toBe(true);

    const kycMatches = scoreSignVaultCandidates([multiDocCandidate], '0319876543');
    expect(kycMatches).toHaveLength(1);
    expect(kycMatches[0]?.snippets.some((s) => s.kind === 'playbook' && s.excerpt.includes('0319876543'))).toBe(true);
  });

  it('computes exact Decimal currency rollups, expiry buckets, and playbook/KYC risk counts (#6023)', async () => {
    const summary = buildVaultPortfolioSummary({
      asOfDate: '2026-12-01',
      statusRows: [
        { status: 'draft', count: '2' },
        { status: 'sent', count: '3' },
        { status: 'in_progress', count: '1' },
        { status: 'completed', count: '5' },
        { status: 'declined', count: '1' },
        { status: 'expired', count: '2' },
      ],
      obligationValueRows: [
        { status: 'sent', currency: 'VND', sumValue: '15000000.50', contractCount: '2' },
        { status: 'in_progress', currency: 'VND', sumValue: '4999999.50', contractCount: '1' },
        { status: 'completed', currency: 'VND', sumValue: '80000000', contractCount: '4' },
        { status: 'completed', currency: 'USD', sumValue: '12500.25', contractCount: '1' },
      ],
      expiryRows: [
        { bucket: 'overdue', currency: 'VND', sumValue: '5000000', contractCount: '1', valuedCount: '1' },
        { bucket: 'within30', currency: 'VND', sumValue: '10000000', contractCount: '1', valuedCount: '1' },
        { bucket: 'within60', currency: 'USD', sumValue: '2500.50', contractCount: '1', valuedCount: '1' },
        { bucket: 'within90', currency: 'VND', sumValue: '20000000', contractCount: '1', valuedCount: '1' },
      ],
      playbookRisks: { openRiskEnvelopes: 2, failFindings: 1, warnFindings: 3 },
      kycStatusRows: [
        { status: 'pending', count: '1' },
        { status: 'mismatch', count: '2' },
        { status: 'needs_review', count: '1' },
        { status: 'matched', count: '4' },
      ],
    });

    expect(summary.totalEnvelopes).toBe(14);
    expect(summary.statusCounts).toEqual({
      activeCount: 4,
      completedCount: 5,
      draftCount: 2,
      closedCount: 3,
    });
    expect(summary.currencyTotals).toEqual([
      {
        currency: 'VND',
        totalValue: '100000000',
        activeValue: '20000000',
        completedValue: '80000000',
        totalCount: 7,
        activeCount: 3,
        completedCount: 4,
      },
      {
        currency: 'USD',
        totalValue: '12500.25',
        activeValue: '0',
        completedValue: '12500.25',
        totalCount: 1,
        activeCount: 0,
        completedCount: 1,
      },
    ]);
    expect(summary.expiring.overdueExpired.count).toBe(1);
    expect(summary.expiring.within30Days.count).toBe(1);
    expect(summary.expiring.within60Days.count).toBe(2);
    expect(summary.expiring.within90Days.count).toBe(3);
    expect(summary.expiring.within90Days.valuesByCurrency).toEqual([
      { currency: 'VND', amount: '30000000', contractCount: 2 },
      { currency: 'USD', amount: '2500.5', contractCount: 1 },
    ]);
    expect(summary.risks).toEqual({
      playbookOpenRiskEnvelopes: 2,
      playbookFailFindings: 1,
      playbookWarnFindings: 3,
      kycPendingCount: 1,
      kycMismatchCount: 2,
      kycNeedsReviewCount: 1,
    });

    const { trx, queries } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('org_app_on')) {
        return { rows: [{ enabled: true }] };
      }
      return { rows: [] };
    });
    const memberCtx = makeUserQueryCtx(trx, MEMBER_ID, 'member');
    const queryResult = await vaultPortfolioSummary.handler(memberCtx, {});
    expect(queryResult.totalEnvelopes).toBe(0);
    const portfolioQueries = queries.filter((q) => q.sql.includes('"ludy_sign"."envelope"'));
    expect(portfolioQueries.length).toBeGreaterThanOrEqual(4);
    for (const pq of portfolioQueries) {
      expect(pq.sql).toContain('can_access_meeting_minutes_envelope');
      expect(pq.parameters).toContain('hr_contract');
      expect(pq.parameters).toContain('meeting_minutes');
      expect(pq.parameters).toContain('voided');
    }

    // Intent-only query ("deadline") still searches pages via search_vault_page_ids instead of skipping FTS.
    const { trx: intentTrx, queries: intentQueries } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('org_app_on')) {
        return { rows: [{ enabled: true }] };
      }
      return { rows: [] };
    });
    await vaultSearch.handler(makeUserQueryCtx(intentTrx, MEMBER_ID, 'member'), { question: 'deadline', limit: 10 });
    expect(intentQueries.some((q) => q.sql.includes('search_vault_page_ids'))).toBe(true);

    // Intent-only expiry query ("Hợp đồng nào hết hạn quý này?") adds confirmed expiry_date/auto_renew SQL clause.
    const { trx: expiryIntentTrx, queries: expiryIntentQueries } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('org_app_on')) {
        return { rows: [{ enabled: true }] };
      }
      return { rows: [] };
    });
    await vaultSearch.handler(makeUserQueryCtx(expiryIntentTrx, MEMBER_ID, 'member'), {
      question: 'Hợp đồng nào hết hạn quý này?',
      limit: 10,
    });
    const expiryEnvelopeSql = expiryIntentQueries.find((q) => q.sql.includes('from "ludy_sign"."envelope"'));
    expect(expiryEnvelopeSql?.sql).toContain('o.expiry_date IS NOT NULL OR o.renewal_notice_days IS NOT NULL');
  });
});
