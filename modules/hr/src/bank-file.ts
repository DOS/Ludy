// SPDX-License-Identifier: AGPL-3.0-only
// The bank bulk-salary file of an approved pay run (issue #2532; payroll plan docs/plan/payroll.md section 6.4, ADR-0046): one row per person with the net pay, for the accountant to upload to the bank.
// Ludy never initiates a payment; this only hands over the file.
//
// `hr.payroll.bank_file.get` is a sensitive query in the requesting owner's or admin's own context (never a worker or a stored job): its audit row is committed before it reads, it needs a second
// factor used in the last 5 minutes (policy P11, as the declaration exports), and it opens each person's sealed account number here and nowhere else, in one batch after the audit row. Nothing
// decrypted reaches an audit fact or a log, and the answer is returned to the caller and never stored. Only the people of an approved run that are paid (the net of their pay line and their corrections, above zero)
// are in it, and a person's corrections are added to their pay, one amount per person (a person whose total is below zero, or a line not calculated, gets no file). A person with no account number on record, or erased, refuses the whole file with a count (never a name): a file with some people missing must not exist.
//
// One file is for one bank (#2897): the query takes the code of a bank of the list `VN_BANKS` (@ludy/l10n-vn; the route's `bank` parameter carries it, so the route needs no change) and the file holds the
// people of the run whose record names that bank, with the bank's short name from the list in the `bank` column. A person with no bank on record refuses the whole file with a count, like a missing
// account number: no file may leave someone out unseen. The check that nothing is lost is on the whole run: the amounts of every bank together must equal the net pay frozen at approval, to the dong, before
// any file is made; the file's own total is its bank's part, and the answer says how many people are in other banks' files (a count). A code not in the list is refused. More people in one file than the
// cap is refused too.
//
// A saved template (#2893, `ludy_hr.payroll_bank_template`, the screen "Mẫu file lương") of the run's legal entity may be chosen: the file then follows its columns in its order (`sequence` of a
// template is the file's `seq`), its headers and its remark text (`{month}` becomes MM/YYYY). The bank cell stays the list's short name. The headers and the remark are text a person typed: they go
// through the same control-character clean-up as a name and are written as string cells with the Text format (./bank-file-xlsx.ts), so a leading `=`, `+`, `-` or `@` stays inert. A template that is not
// found, or belongs to another legal entity than the run, is refused as not found.
//
// `hr.payroll.bank_file.export` is the audit row of a downloaded file: the run and a count, never a name, an account number or an amount. The route writes it before it answers, so no row, no download.
import type { MemberRole } from '@ludy/db';
import {
  HR_BANK_FILE_COLUMNS,
  HR_BANK_FILE_HEADERS,
  HR_BANK_FILE_MAX_PEOPLE,
  getVnBankPresetLayout,
  zHrBankFileCsvExportInput,
  zHrBankFileExport,
  zHrBankFileQuery,
  zHrBankFileSummaryQuery,
  zHrBankLayout,
  type HrBankFile,
  type HrBankFileColumn,
  type HrBankFileCsvExportResult,
  type HrBankFileExport,
  type HrBankFileSummary,
  type HrBankLayout,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa } from '@ludy/kernel-runtime';
import { Decimal, bankByCode, formatPayrollAmount, money, payrollCurrencyMinorUnits } from '@ludy/l10n-vn';
import { ACCOUNT_PLACE, assertLegalEntityAllowed, subjectOf, userOf } from './employees.ts';
import { neutralizeFormulaText } from './executive-dashboard.ts';
import { cleanPayrollText, foldPayrollRunNetLines, verifyApprovedNetTotal } from './payroll-payout-lines.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
// Only an approved run: one that is paid or closed has had its money moved, so it must not give a second file to upload.
const APPROVED = ['approved'] as const;

// "03/2026", as a bank's remark line writes the month.
const monthText = (month: string): string => `${month.slice(5, 7)}/${month.slice(0, 4)}`;
const clean = cleanPayrollText;

function resolveBankLayout(layout: HrBankLayout, month: string): { columns: HrBankFileColumn[]; headers: string[]; content: string } {
  return {
    columns: layout.columns.map((c) => (c.key === 'sequence' ? 'seq' : c.key)),
    // A header that is nothing but control characters shows the generic header of its column instead.
    headers: layout.columns.map((c) => clean(c.header) || HR_BANK_FILE_HEADERS[c.key === 'sequence' ? 'seq' : c.key]),
    content: clean(layout.content.replaceAll('{month}', monthText(month))),
  };
}

export const bankFileSummary = defineQuery({
  name: 'hr.payroll.bank_file.summary',
  input: zHrBankFileSummaryQuery,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  auditDetail: () => ({ kind: 'bank_file_summary' }),
  handler: async (ctx, input): Promise<HrBankFileSummary> => {
    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    if (!(APPROVED as readonly string[]).includes(run.status)) {
      throw new DomainError('HR_RUN_NOT_APPROVED', 409, 'Chỉ bảng lương đã được duyệt mới xuất được file chuyển lương');
    }
    const lines = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['employee_id', 'net', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .execute();
    const totalOf = new Map<string, InstanceType<typeof Decimal>>();
    for (const line of lines) {
      if (line.status !== 'calculated' || line.net === null) continue;
      totalOf.set(line.employee_id, (totalOf.get(line.employee_id) ?? new Decimal(0)).plus(money(line.net)));
    }
    const ids = [...totalOf.entries()].filter(([, n]) => n.greaterThan(0)).map(([id]) => id);
    if (ids.length === 0) {
      return {
        runId: run.id,
        month: run.month,
        totalPayablePeople: 0,
        missingAccountCount: 0,
        missingBankCount: 0,
        byBank: [],
      };
    }
    const employees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'erased_at', 'bank_account_sealed', 'bank_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .execute();
    if (employees.length !== new Set(ids).size) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 409, 'Một dòng lương nêu một nhân viên không còn trong danh sách');
    }
    const byId = new Map(employees.map((e) => [e.id, e]));
    let missingAccountCount = 0;
    let missingBankCount = 0;
    const bankCounts = new Map<string, { bankCode: string; bankShortName: string; count: number }>();
    for (const id of ids) {
      const emp = byId.get(id);
      if (!emp || emp.erased_at !== null || emp.bank_account_sealed === null) {
        missingAccountCount += 1;
      }
      const code = emp && emp.erased_at === null ? emp.bank_code : null;
      if (run.localization_pack === 'global') {
        if (code !== null && code.trim() !== '') {
          const cleanCode = code.trim();
          const current = bankCounts.get(cleanCode);
          if (current) current.count += 1;
          else bankCounts.set(cleanCode, { bankCode: cleanCode, bankShortName: cleanCode, count: 1 });
        } else {
          missingBankCount += 1;
        }
      } else {
        const bank = code !== null ? bankByCode(code) : undefined;
        if (!bank) {
          missingBankCount += 1;
        } else {
          const current = bankCounts.get(bank.code);
          if (current) current.count += 1;
          else bankCounts.set(bank.code, { bankCode: bank.code, bankShortName: bank.shortName, count: 1 });
        }
      }
    }
    const byBank = [...bankCounts.values()].sort((a, b) => b.count - a.count || a.bankCode.localeCompare(b.bankCode));
    return {
      runId: run.id,
      month: run.month,
      totalPayablePeople: ids.length,
      missingAccountCount,
      missingBankCount,
      byBank,
    };
  },
});

export const bankFileGet = defineQuery({
  name: 'hr.payroll.bank_file.get',
  input: zHrBankFileQuery,
  access: MANAGERS,
  sensitive: true,
  stepUp: true,
  // The kind of read is the fixed name the audit row says before a value is opened (an id is not a name, so the run is not in it).
  auditDetail: () => ({ kind: 'bank_file' }),
  handler: async (ctx, input): Promise<HrBankFile> => {
    // Opening the account numbers of the whole staff needs a second factor used within the last 5 minutes (policy P11), checked before anything is read or opened.
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thực hiện việc này');
    // The bank is a bank of the list, never free text: a code that is not in it is refused before anything is read.
    const bank = bankByCode(input.bankName);
    if (!bank) throw new DomainError('HR_BANK_UNKNOWN', 422, 'Ngân hàng này không có trong danh sách ngân hàng của Ludy');
    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'approval', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    if (run.localization_pack !== 'vn' || run.currency !== 'VND') {
      throw new DomainError(
        'HR_BANK_FILE_VN_ONLY',
        422,
        'Vietnam bank file templates only support Vietnam VND payroll runs; use hr.payroll.bank_file.exportCsv for Global Mode runs',
      );
    }
    if (!(APPROVED as readonly string[]).includes(run.status)) throw new DomainError('HR_RUN_NOT_APPROVED', 409, 'Chỉ bảng lương đã được duyệt mới xuất được file chuyển lương');
    // Saved template or built-in VN bank preset: resolved to columns, headers, and cleaned `{month}` content.
    let resolvedLayout: { columns: HrBankFileColumn[]; headers: string[]; content: string } | null = null;
    if (input.templateId !== undefined) {
      const row = await ctx.trx.selectFrom('ludy_hr.payroll_bank_template').select(['legal_entity_id', 'layout']).where('org_id', '=', ctx.orgId).where('id', '=', input.templateId).executeTakeFirst();
      const layout = row && row.legal_entity_id === run.legal_entity_id ? zHrBankLayout.safeParse(row.layout) : null;
      if (!layout?.success) throw new DomainError('HR_BANK_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu file này');
      resolvedLayout = resolveBankLayout(layout.data, run.month);
    } else if (input.preset !== undefined) {
      resolvedLayout = resolveBankLayout(getVnBankPresetLayout(input.preset), run.month);
    }
    const lines = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['employee_id', 'net', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .execute();
    const { paid, runTotal } = foldPayrollRunNetLines(lines);
    const ids = paid.map((l) => l.employee_id);
    const employees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'erased_at', 'bank_account_sealed', 'bank_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .execute();
    if (employees.length !== new Set(ids).size) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 409, 'Một dòng lương nêu một nhân viên không còn trong danh sách');
    const byId = new Map(employees.map((e) => [e.id, e]));
    // The people the file cannot name: no account number on record, or erased. A count only, never a name.
    const missing = ids.filter((id) => {
      const e = byId.get(id);
      return !e || e.erased_at !== null || e.bank_account_sealed === null;
    }).length;
    if (missing > 0) throw new DomainError('HR_BANK_ACCOUNT_MISSING', 422, `${missing} người trong bảng lương chưa có số tài khoản ngân hàng; hãy bổ sung rồi xuất lại`, { missing });
    // The people with no bank on record (or one the list does not hold) belong to no file: the whole export is refused with a count, so no one is left out unseen.
    const noBank = ids.filter((id) => {
      const code = byId.get(id)?.bank_code ?? null;
      return code === null || bankByCode(code) === undefined;
    }).length;
    if (noBank > 0) throw new DomainError('HR_BANK_CODE_MISSING', 422, `${noBank} người trong bảng lương chưa có ngân hàng; hãy chọn ngân hàng cho họ rồi xuất lại`, { missing: noBank });
    // Nothing is lost across the files: every bank's amounts together are the net pay frozen with the run's approval, to the dong, or there is no file at all.
    verifyApprovedNetTotal(runTotal, run.approval);
    const scope = input.scope;
    const targetLines = scope === 'all_employees' ? paid : paid.filter((l) => byId.get(l.employee_id)?.bank_code === bank.code);
    if (targetLines.length === 0) throw new DomainError('HR_BANK_FILE_NO_PEOPLE', 422, 'Không có ai trong bảng lương này nhận lương qua ngân hàng này');
    if (targetLines.length > HR_BANK_FILE_MAX_PEOPLE) throw new DomainError('EXPORT_TOO_LARGE', 422, `Có hơn ${HR_BANK_FILE_MAX_PEOPLE} người trong phạm vi xuất của bảng lương; không xuất được một lần`);
    // Only the exported scope's account numbers are opened, in one batch, after the audit row.
    const items = targetLines.map((l) => {
      const emp = byId.get(l.employee_id);
      if (!emp || emp.erased_at !== null || emp.bank_account_sealed === null) {
        throw new DomainError('HR_BANK_ACCOUNT_MISSING', 422, '1 người trong bảng lương chưa có số tài khoản ngân hàng; hãy bổ sung rồi xuất lại', { missing: 1 });
      }
      return { sealed: emp.bank_account_sealed, place: ACCOUNT_PLACE, ref: subjectOf(l.employee_id) };
    });
    const opened = await ctx.openMany(items);
    // A key shredded since the check (an erasure in between) reads as erased: the same refusal.
    // (an account that is nothing but spaces or control characters is no account)
    const gone = opened.filter((v) => typeof v !== 'string' || clean(v.replace(/\s+/g, '')) === '').length;
    if (gone > 0) throw new DomainError('HR_BANK_ACCOUNT_MISSING', 422, `${gone} người trong bảng lương chưa có số tài khoản ngân hàng; hãy bổ sung rồi xuất lại`, { missing: gone });
    const content = resolvedLayout !== null && resolvedLayout.content !== '' ? resolvedLayout.content : `Luong thang ${monthText(run.month)}`;
    const rows = targetLines
      .map((l, i) => {
        const emp = byId.get(l.employee_id);
        const empBank = emp?.bank_code ? bankByCode(emp.bank_code) : undefined;
        return {
          name: clean(emp?.display_name ?? ''),
          account: clean(String(opened[i] ?? '').replace(/\s+/g, '')),
          bank: empBank?.shortName ?? emp?.bank_code ?? '',
          amount: money(l.net ?? '0').toFixed(),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'vi') || a.account.localeCompare(b.account))
      // Each row's bank cell is the employee's own short name from VN_BANKS, never free text.
      .map((r, i) => ({ seq: String(i + 1), name: r.name, account: r.account, bank: r.bank, amount: r.amount, content }));
    const total = rows.reduce((acc, r) => acc.plus(r.amount), new Decimal(0));
    if (scope === 'all_employees') verifyApprovedNetTotal(total, run.approval);
    const columns = resolvedLayout?.columns ?? input.columns ?? [...HR_BANK_FILE_COLUMNS];
    const headers = resolvedLayout?.headers ?? columns.map((c) => HR_BANK_FILE_HEADERS[c]);
    return {
      runId: run.id,
      month: run.month,
      bankCode: bank.code,
      scope,
      preset: input.preset ?? null,
      columns,
      headers,
      rows,
      total: total.toFixed(),
      otherPeople: scope === 'all_employees' ? 0 : paid.length - targetLines.length,
    };
  },
});

function escapeCsvCell(raw: string): string {
  const cleaned = clean(raw);
  const safe = neutralizeFormulaText(cleaned);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

const GLOBAL_CSV_HEADERS = [
  'seq',
  'employee_name',
  'payout_reference',
  'bank_identifier',
  'currency',
  'amount',
  'payment_note',
] as const;

export const bankFileExportCsv = defineQuery({
  name: 'hr.payroll.bank_file.exportCsv',
  input: zHrBankFileCsvExportInput,
  access: MANAGERS,
  sensitive: true,
  stepUp: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  auditDetail: () => ({ kind: 'bank_file_csv' }),
  handler: async (ctx, input): Promise<HrBankFileCsvExportResult> => {
    userOf(ctx.actor);
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để xuất file CSV chuyển lương',
      );
    }

    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'approval', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    await assertLegalEntityAllowed(ctx, run.legal_entity_id);
    if (run.localization_pack !== 'global') {
      throw new DomainError(
        'HR_BANK_CSV_GLOBAL_ONLY',
        422,
        'Xuất file CSV chuyển lương chuẩn quốc tế chỉ áp dụng cho kỳ lương chế độ toàn cầu',
      );
    }
    if (!(APPROVED as readonly string[]).includes(run.status)) {
      throw new DomainError(
        'HR_RUN_NOT_APPROVED',
        409,
        'Chỉ bảng lương đã được duyệt mới xuất được file chuyển lương',
      );
    }

    const lines = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['employee_id', 'net', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .execute();
    const { paid, runTotal } = foldPayrollRunNetLines(lines);
    const ids = paid.map((l) => l.employee_id);
    if (ids.length > HR_BANK_FILE_MAX_PEOPLE) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        422,
        `Có hơn ${HR_BANK_FILE_MAX_PEOPLE} người trong phạm vi xuất của bảng lương; không xuất được một lần`,
      );
    }

    const employees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'erased_at', 'bank_account_sealed', 'bank_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .execute();
    if (employees.length !== new Set(ids).size) {
      throw new DomainError(
        'HR_EMPLOYEE_NOT_FOUND',
        409,
        'Một dòng lương nêu một nhân viên không còn trong danh sách',
      );
    }
    const byId = new Map(employees.map((e) => [e.id, e]));

    // Refuse whole export with count only (never names) when any payable employee lacks payout reference.
    const missing = ids.filter((id) => {
      const e = byId.get(id);
      return !e || e.erased_at !== null || e.bank_account_sealed === null;
    }).length;
    if (missing > 0) {
      throw new DomainError(
        'HR_BANK_ACCOUNT_MISSING',
        422,
        `${missing} người trong bảng lương chưa có số tài khoản nhận lương; hãy bổ sung rồi xuất lại`,
        { missing },
      );
    }

    verifyApprovedNetTotal(runTotal, run.approval);

    // Decrypt sealed payout references in one batch strictly AFTER the sensitive-query audit row is committed.
    const sealedItems = paid.map((l) => {
      const emp = byId.get(l.employee_id);
      if (!emp || emp.erased_at !== null || emp.bank_account_sealed === null) {
        throw new DomainError(
          'HR_BANK_ACCOUNT_MISSING',
          422,
          '1 người trong bảng lương chưa có số tài khoản nhận lương; hãy bổ sung rồi xuất lại',
          { missing: 1 },
        );
      }
      return { sealed: emp.bank_account_sealed, place: ACCOUNT_PLACE, ref: subjectOf(l.employee_id) };
    });
    const opened = await ctx.openMany(sealedItems);
    const gone = opened.filter((v) => typeof v !== 'string' || clean(v.replace(/\s+/g, '')) === '').length;
    if (gone > 0) {
      throw new DomainError(
        'HR_BANK_ACCOUNT_MISSING',
        422,
        `${gone} người trong bảng lương chưa có số tài khoản nhận lương; hãy bổ sung rồi xuất lại`,
        { missing: gone },
      );
    }

    const minorUnits = payrollCurrencyMinorUnits(run.currency);
    const paymentNote =
      input.paymentNote !== undefined && clean(input.paymentNote) !== ''
        ? clean(input.paymentNote)
        : `Payroll ${run.month}`;

    const rows = paid
      .map((l, idx) => {
        const emp = byId.get(l.employee_id);
        return {
          employeeName: clean(emp?.display_name ?? ''),
          payoutReference: clean(String(opened[idx] ?? '').replace(/\s+/g, '')),
          bankIdentifier: clean(emp?.bank_code ?? ''),
          amount: formatPayrollAmount(money(l.net), minorUnits),
        };
      })
      .sort(
        (a, b) =>
          a.employeeName.localeCompare(b.employeeName, 'en') ||
          a.payoutReference.localeCompare(b.payoutReference),
      );

    const totalDec = rows.reduce((acc, r) => acc.plus(money(r.amount)), new Decimal(0));
    verifyApprovedNetTotal(totalDec, run.approval);

    const csvLines: string[] = [GLOBAL_CSV_HEADERS.join(',')];
    rows.forEach((r, idx) => {
      csvLines.push(
        [
          String(idx + 1),
          escapeCsvCell(r.employeeName),
          escapeCsvCell(r.payoutReference),
          escapeCsvCell(r.bankIdentifier),
          escapeCsvCell(run.currency),
          r.amount,
          escapeCsvCell(paymentNote),
        ].join(','),
      );
    });

    const missingBankCount = rows.filter((r) => r.bankIdentifier === '').length;
    const safeMonth = run.month.replace(/[^0-9-]/g, '').slice(0, 7) || 'period';
    return {
      runId: run.id,
      month: run.month,
      currency: run.currency,
      filename: `payroll-payout-${safeMonth}-${run.currency.toLowerCase()}.csv`,
      contentType: 'text/csv; charset=utf-8',
      rowCount: rows.length,
      missingBankCount,
      totalAmount: formatPayrollAmount(totalDec, minorUnits),
      csv: `${csvLines.join('\r\n')}\r\n`,
    };
  },
});

export const bankFileExport = defineCommand({
  name: 'hr.payroll.bank_file.export',
  input: zHrBankFileExport,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (ctx, input: HrBankFileExport): Promise<{ rows: number }> => {
    ctx.audit({ runId: input.runId, rows: input.rows, columns: input.columns });
    return { rows: input.rows };
  },
});

export const hrBankFileCommands = [bankFileExport];
export const hrBankFileQueries = [bankFileGet, bankFileSummary, bankFileExportCsv];
