// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC financial statements (B01-DNSN & B02-DNSN) read-only query and streaming Excel export
// (issue #8906, TT58-2; parent #8461).
// - finance.tt58.statements (ALL roles, org_id + legal_entity_id scoped): resolves the active TT58 profile for the
//   requested fiscal year and returns B01-DNSN + B02-DNSN (or explicit `exempt: true` for `cit_method = 'percentage'`,
//   or `active: false` when TT58 is not active for that year).
// - finance.tt58.export_statements_xlsx (ALL roles, org_id + legal_entity_id scoped): streams a multi-sheet .xlsx
//   workbook (B01-DNSN + B02-DNSN) via streamWorkbook + pace + setTextCell ('@' format) + setMoneyCell with a
//   prominent Draft/Preview watermark on every sheet.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  TT58_CIT_PERCENTAGE_EXEMPT_REASON,
  TT58_NOT_ACTIVE_REASON,
  XLSX_CONTENT_TYPE,
  vietnamToday,
  zTt58StatementsInput,
  type Tt58StatementLine,
  type Tt58StatementsExportXlsxOutput,
  type Tt58StatementsInput,
  type Tt58StatementsView,
  type Tt58UnmappedAccount,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { chartAccounts } from './accounts.ts';
import {
  bookHeaderRowCount,
  resolveBookUnit,
  writeBookHeader,
  writeBookSignatureFooter,
  type BookExportUnit,
} from './book-export-chrome.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { comparisonPlan } from './domain/statement-comparison.ts';
import type { UnmappedBalance } from './domain/tt133-reports.ts';
import { tt58TaxMethodGroup } from './domain/tt58-profile.ts';
import {
  B01_TT58,
  TT58_DRAFT_WATERMARK,
  buildB01Dnsn,
  buildB02Dnsn,
} from './domain/tt58-reports.ts';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { asEntries, balances, type BalanceRow } from './statements.ts';
import { readTt58ProfileView } from './tt58-profile.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

type SnapshotPart = 'b01' | 'b02' | 'prior_b01' | 'prior_b02';

async function loadTt58Snapshot(
  ctx: QueryContext,
  legalEntityId: string,
  period: { from: string; to: string },
  prior: { from: string; to: string; asOf: string } | null,
): Promise<Record<SnapshotPart, BalanceRow[]>> {
  let query = balances(ctx, legalEntityId, null, period.to, false)
    .select(sql.lit('b01').as('part'))
    .unionAll(balances(ctx, legalEntityId, period.from, period.to, true).select(sql.lit('b02').as('part')));
  if (prior) {
    query = query
      .unionAll(balances(ctx, legalEntityId, null, prior.asOf, false).select(sql.lit('prior_b01').as('part')))
      .unionAll(balances(ctx, legalEntityId, prior.from, prior.to, true).select(sql.lit('prior_b02').as('part')));
  }
  const rows = await query.orderBy('part').orderBy('account_code').execute();
  const split: Record<SnapshotPart, BalanceRow[]> = { b01: [], b02: [], prior_b01: [], prior_b02: [] };
  for (const { part, ...row } of rows) {
    split[part as SnapshotPart].push(row as BalanceRow);
  }
  return split;
}

async function resolveUnmappedAccounts(
  ctx: QueryContext,
  b01Unmapped: readonly UnmappedBalance[],
  b02Unmapped: readonly UnmappedBalance[],
): Promise<{ b01: Tt58UnmappedAccount[]; b02: Tt58UnmappedAccount[] }> {
  if (b01Unmapped.length === 0 && b02Unmapped.length === 0) {
    return { b01: [], b02: [] };
  }
  const chart = await chartAccounts(ctx);
  const partyIds = [
    ...new Set(
      [...b01Unmapped, ...b02Unmapped].flatMap((u) => (u.partyId ? [u.partyId] : [])),
    ),
  ];
  const parties = new Map<string, string>();
  if (partyIds.length > 0) {
    const partyRows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', partyIds)
      .execute();
    for (const p of partyRows) parties.set(p.id, p.name);
  }
  const mapList = (list: readonly UnmappedBalance[]): Tt58UnmappedAccount[] =>
    list.map((u) => ({
      accountCode: u.accountCode,
      accountName: chart.get(u.accountCode)?.name ?? null,
      partyName: u.partyId ? (parties.get(u.partyId) ?? null) : null,
      amount: u.amount,
    }));
  return { b01: mapList(b01Unmapped), b02: mapList(b02Unmapped) };
}

export async function readTt58Statements(
  ctx: QueryContext,
  input: Tt58StatementsInput,
): Promise<{ view: Tt58StatementsView; unit: BookExportUnit }> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'kind', 'tax_code'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân');
  }

  const today = vietnamToday();
  const initialProfile = await readTt58ProfileView(ctx, legalEntityId, { year: input.year, today });
  const fyEndMonth = initialProfile.fiscalYearEndMonth;
  const period = ledgerPeriod(String(input.year), fyEndMonth);
  const plan = comparisonPlan(period, fyEndMonth);
  const priorPeriod =
    plan.startOfYear && plan.lastYear
      ? { from: plan.lastYear.from, to: plan.lastYear.to, asOf: plan.startOfYear }
      : null;

  // Re-evaluate profile as of the exact fiscal-year start date (`period.from`).
  const profileView =
    initialProfile.date === period.from
      ? initialProfile
      : await readTt58ProfileView(ctx, legalEntityId, { date: period.from, today });

  const unit: BookExportUnit = { name: entityRow.name, taxCode: entityRow.tax_code };
  const base = {
    legalEntityId,
    entityName: entityRow.name,
    year: input.year,
    fiscalYearEndMonth: fyEndMonth,
    period: { from: period.from, to: period.to },
    priorPeriod,
    draftPreview: true as const,
    watermark: TT58_DRAFT_WATERMARK,
  };

  if (!profileView.eligible || profileView.active?.enabled !== true) {
    return {
      unit,
      view: {
        ...base,
        active: false,
        exempt: false,
        reason: TT58_NOT_ACTIVE_REASON,
        profile: profileView.active,
        group: null,
        b01: null,
        b02: null,
      },
    };
  }

  const activeProfile = profileView.active;
  const group = tt58TaxMethodGroup(activeProfile.vatMethod, activeProfile.citMethod);

  if (activeProfile.citMethod === 'percentage') {
    return {
      unit,
      view: {
        ...base,
        active: true,
        exempt: true,
        reason: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
        profile: activeProfile,
        group,
        b01: null,
        b02: null,
      },
    };
  }

  const snap = await loadTt58Snapshot(ctx, legalEntityId, period, priorPeriod);
  const b01 = buildB01Dnsn(
    asEntries(snap.b01, period.to, legalEntityId),
    priorPeriod ? asEntries(snap.prior_b01, priorPeriod.asOf, legalEntityId) : null,
    {
      legalEntityId,
      asOf: period.to,
      priorAsOf: priorPeriod?.asOf ?? null,
      citMethod: activeProfile.citMethod,
    },
  );
  const b02 = buildB02Dnsn(
    asEntries(snap.b02, period.from, legalEntityId),
    priorPeriod ? asEntries(snap.prior_b02, priorPeriod.from, legalEntityId) : null,
    {
      legalEntityId,
      from: period.from,
      to: period.to,
      priorFrom: priorPeriod?.from ?? null,
      priorTo: priorPeriod?.to ?? null,
      citMethod: activeProfile.citMethod,
    },
  );

  if (b01.exempt || b02.exempt) {
    return {
      unit,
      view: {
        ...base,
        active: true,
        exempt: true,
        reason: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
        profile: activeProfile,
        group,
        b01: null,
        b02: null,
      },
    };
  }

  const unmapped = await resolveUnmappedAccounts(ctx, b01.unmappedAccounts, b02.unmappedAccounts);
  return {
    unit,
    view: {
      ...base,
      active: true,
      exempt: false,
      reason: null,
      profile: activeProfile,
      group,
      b01: {
        asOf: b01.asOf,
        priorAsOf: b01.priorAsOf,
        lines: b01.lines,
        balanced: b01.balanced,
        priorBalanced: b01.priorBalanced,
        totalAssets: b01.totalAssets,
        totalSources: b01.totalSources,
        unmappedCount: b01.unmappedCount,
        unmappedAccounts: unmapped.b01,
        priorUnmappedCount: b01.priorUnmappedCount,
      },
      b02: {
        from: b02.from,
        to: b02.to,
        priorFrom: b02.priorFrom,
        priorTo: b02.priorTo,
        lines: b02.lines,
        unmappedCount: b02.unmappedCount,
        unmappedAccounts: unmapped.b02,
        priorUnmappedCount: b02.priorUnmappedCount,
      },
    },
  };
}

interface StreamSheetParams {
  workbook: StreamedWorkbook;
  name: string;
  title: string;
  periodLabel: string;
  unit: BookExportUnit;
  watermark: string;
  currentHeader: string;
  priorHeader: string | null;
  lines: readonly Tt58StatementLine[];
  unmappedAccounts: readonly Tt58UnmappedAccount[];
  warnings: readonly string[];
}

async function writeStreamedDnsnSheet(params: StreamSheetParams): Promise<void> {
  const hasPrior = params.priorHeader !== null;
  const headerOpts = {
    notices: [params.watermark],
    unit: params.unit,
    title: params.title,
    period: params.periodLabel,
    col: 'label' as const,
    commit: true,
  };
  const ySplit = bookHeaderRowCount(headerOpts) + 1;
  const sheet = params.workbook.addWorksheet(params.name, {
    views: [{ state: 'frozen', ySplit }],
  });
  sheet.columns = [
    { key: 'label', width: 58 },
    { key: 'code', width: 10 },
    { key: 'current', width: 22 },
    ...(hasPrior ? [{ key: 'prior', width: 22 }] : []),
  ];

  writeBookHeader(sheet, headerOpts);

  const head = sheet.addRow([]);
  setText(head.getCell('label'), 'Chỉ tiêu');
  setText(head.getCell('code'), 'Mã số');
  setText(head.getCell('current'), params.currentHeader);
  if (hasPrior && params.priorHeader) setText(head.getCell('prior'), params.priorHeader);
  head.font = { bold: true };
  head.commit();

  let written = 0;
  for (const line of params.lines) {
    const row = sheet.addRow([]);
    setText(row.getCell('label'), line.label);
    setText(row.getCell('code'), line.code);
    setMoney(row.getCell('current'), line.amount);
    if (hasPrior) setMoney(row.getCell('prior'), line.priorAmount ?? '0');
    if (line.total) row.font = { bold: true };
    row.commit();
    await pace(++written);
  }

  for (const w of params.warnings) {
    const warnRow = sheet.addRow([]);
    setText(warnRow.getCell('label'), w);
    warnRow.font = { bold: true };
    warnRow.commit();
  }

  if (params.unmappedAccounts.length > 0) {
    sheet.addRow([]).commit();
    const unmappedHead = sheet.addRow([]);
    setText(
      unmappedHead.getCell('label'),
      'Cảnh báo: các số dư dưới đây chưa được chỉ tiêu Thông tư 58 nào đọc (số dư Nợ dương, Có âm)',
    );
    unmappedHead.font = { bold: true };
    unmappedHead.commit();

    for (const u of params.unmappedAccounts) {
      const row = sheet.addRow([]);
      setText(row.getCell('label'), [u.accountName, u.partyName].filter(Boolean).join(', ') || u.accountCode);
      setText(row.getCell('code'), u.accountCode);
      setMoney(row.getCell('current'), u.amount);
      row.commit();
      await pace(++written);
    }
  }

  writeBookSignatureFooter(sheet, { columnCount: hasPrior ? 4 : 3, commit: true });
  sheet.commit();
}

export async function buildTt58StatementsWorkbook(
  view: Tt58StatementsView,
  unit?: BookExportUnit,
  brand = 'Ludy',
): Promise<Uint8Array> {
  if (!view.active || view.exempt || !view.b01 || !view.b02) {
    throw new DomainError(
      view.exempt ? TT58_CIT_PERCENTAGE_EXEMPT_REASON : TT58_NOT_ACTIVE_REASON,
      422,
      view.exempt
        ? 'Doanh nghiệp siêu nhỏ nộp thuế TNDN theo tỷ lệ % doanh thu được miễn lập B01-DNSN và B02-DNSN'
        : 'Hồ sơ Thông tư 58 chưa được bật cho năm tài chính này',
    );
  }
  const { b01, b02 } = view;
  const resolvedUnit = resolveBookUnit(unit, view.entityName || brand);

  return streamWorkbook(async (workbook) => {
    const b01Warnings: string[] = [];
    if (!b01.balanced) {
      b01Warnings.push(
        `Cảnh báo: tổng tài sản (mã ${B01_TT58.assets}) và tổng nguồn vốn (mã ${B01_TT58.sources}) không bằng nhau`,
      );
    }
    if (b01.priorBalanced === false) {
      b01Warnings.push(
        `Cảnh báo: cột số đầu năm (${b01.priorAsOf ?? ''}) có tổng tài sản (mã ${B01_TT58.assets}) và tổng nguồn vốn (mã ${B01_TT58.sources}) không bằng nhau`,
      );
    }
    if (b01.priorUnmappedCount > 0) {
      b01Warnings.push(
        `Cảnh báo: cột số đầu năm (${b01.priorAsOf ?? ''}) có ${b01.priorUnmappedCount} số dư chưa được chỉ tiêu Thông tư 58 đọc`,
      );
    }

    await writeStreamedDnsnSheet({
      workbook,
      name: 'B01-DNSN',
      title: `Báo cáo tình hình tài chính (B01-DNSN) năm ${view.year}`,
      periodLabel: `Tại ngày ${b01.asOf}`,
      unit: resolvedUnit,
      watermark: view.watermark,
      currentHeader: `Số cuối năm (${b01.asOf})`,
      priorHeader: b01.priorAsOf ? `Số đầu năm (${b01.priorAsOf})` : null,
      lines: b01.lines,
      unmappedAccounts: b01.unmappedAccounts,
      warnings: b01Warnings,
    });

    const b02Warnings: string[] = [];
    if (b02.priorUnmappedCount > 0) {
      b02Warnings.push(
        `Cảnh báo: cột năm trước (${b02.priorFrom ?? ''} đến ${b02.priorTo ?? ''}) có ${b02.priorUnmappedCount} phát sinh chưa được chỉ tiêu Thông tư 58 đọc`,
      );
    }

    await writeStreamedDnsnSheet({
      workbook,
      name: 'B02-DNSN',
      title: `Báo cáo kết quả hoạt động kinh doanh (B02-DNSN) năm ${view.year}`,
      periodLabel: `Từ ${b02.from} đến ${b02.to}`,
      unit: resolvedUnit,
      watermark: view.watermark,
      currentHeader: `Năm nay (${view.year})`,
      priorHeader: b02.priorFrom && b02.priorTo ? `Năm trước (${view.year - 1})` : null,
      lines: b02.lines,
      unmappedAccounts: b02.unmappedAccounts,
      warnings: b02Warnings,
    });
  });
}

export const tt58StatementsQuery = defineQuery({
  name: 'finance.tt58.statements',
  input: zTt58StatementsInput,
  access: ALL,
  handler: async (ctx, input): Promise<Tt58StatementsView> => {
    const { view } = await readTt58Statements(ctx, input);
    return view;
  },
});

export const tt58ExportStatementsXlsxQuery = defineQuery({
  name: 'finance.tt58.export_statements_xlsx',
  input: zTt58StatementsInput,
  access: ALL,
  handler: async (ctx, input): Promise<Tt58StatementsExportXlsxOutput> => {
    const { view, unit } = await readTt58Statements(ctx, input);
    const bytes = await buildTt58StatementsWorkbook(view, unit);
    return {
      filename: `bctc-tt58-draft-${input.year}.xlsx`,
      mimeType: XLSX_CONTENT_TYPE,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      draftPreview: true,
    };
  },
});

export const tt58StatementQueries = [tt58StatementsQuery, tt58ExportStatementsXlsxQuery];
