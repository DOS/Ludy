// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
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
import type { Database } from '@ludy/db';
import { calculatePayroll, PAYROLL_RULES, resolveRecurringAllowanceCap } from '@ludy/l10n-vn';
import {
  zHrKpiCommissionCreate,
  zHrPayrollInputs,
  zHrRaiseApplyInput,
  zHrRaiseSimulateAsk,
  zHrRecurringAllowanceCreate,
  zHrRecurringAllowanceRef,
  zHrRecurringAllowanceUpdate,
} from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { buildAnnual, buildQuarterly, type DeclarationBreakdown } from '../src/declarations.ts';
import { hrCommands, hrQueries } from '../src/index.ts';
import { figuresOf, initialInputsFor, syncStage8cInputs, type Person } from '../src/payroll-run.ts';
import {
  recurringAllowanceCreate,
  recurringAllowanceDeactivate,
  recurringAllowanceUpdate,
  resolveValidatedAllowanceSplit,
} from '../src/stage8c-compensation.ts';

describe('HR Stage 8C recurring PIT-split allowances, KPI commissions & raise simulator (#5424)', () => {
  it('registers Stage 8C commands and sensitive queries with strict RBAC and permissions', () => {
    const commandNames = [
      'hr.payroll.allowance.create',
      'hr.payroll.allowance.update',
      'hr.payroll.allowance.deactivate',
      'hr.payroll.kpi.create',
      'hr.payroll.kpi.update',
      'hr.payroll.kpi.approve',
      'hr.payroll.kpi.reject',
      'hr.payroll.kpi.cancel',
      'hr.payroll.raise.apply',
      'hr.payroll.run.sync_stage8c',
    ];
    for (const name of commandNames) {
      const cmd = hrCommands.find((c) => c.name === name);
      expect(cmd, `missing command ${name}`).toBeDefined();
      expect(cmd?.access).toEqual(['owner', 'admin']);
      expect(cmd?.permission).toBe('hr.payroll.run');
    }

    const auditCmd = hrCommands.find((c) => c.name === 'hr.payroll.raise.impact_audit');
    expect(auditCmd?.risk).toBe('R0');
    expect(auditCmd?.access).toEqual(['owner', 'admin']);

    const managerQueries = [
      'hr.payroll.allowance.list',
      'hr.payroll.kpi.list',
      'hr.payroll.raise.simulate',
      'hr.payroll.raise.impact_read',
    ];
    for (const name of managerQueries) {
      const q = hrQueries.find((item) => item.name === name);
      expect(q, `missing query ${name}`).toBeDefined();
      expect(q?.sensitive).toBe(true);
      expect(q?.access).toEqual(['owner', 'admin']);
    }

    const selfQuery = hrQueries.find((item) => item.name === 'hr.self.compensation.list');
    expect(selfQuery?.sensitive).toBe(true);
    expect(selfQuery?.access).toEqual(['owner', 'admin', 'member']);
  });

  it('enforces statutory and reference PIT-exempt caps across recurring allowance codes', () => {
    expect(resolveRecurringAllowanceCap('lunch', '2026-11', PAYROLL_RULES)).toEqual({
      cap: '1200000',
      ruleId: 'pit_meal_cash_cap.default@2026-07-01',
    });
    expect(resolveRecurringAllowanceCap('phone', '2026-11', PAYROLL_RULES).cap).toBe('1000000');
    expect(resolveRecurringAllowanceCap('transport', '2026-11', PAYROLL_RULES).cap).toBe('1500000');
    expect(resolveRecurringAllowanceCap('uniform', '2026-11', PAYROLL_RULES).cap).toBe('416667');
    expect(resolveRecurringAllowanceCap('housing', '2026-11', PAYROLL_RULES).cap).toBe('0');

    // Auto-defaults exempt part to min(amount, cap) when omitted
    const lunchAboveCap = resolveValidatedAllowanceSplit('lunch', '1500000', undefined, '2026-11');
    expect(lunchAboveCap.amount).toBe('1500000');
    expect(lunchAboveCap.taxExemptAmount).toBe('1200000');

    const housing = resolveValidatedAllowanceSplit('housing', '3000000', undefined, '2026-11');
    expect(housing.taxExemptAmount).toBe('0');

    expect(() => resolveValidatedAllowanceSplit('phone', '1200000', '1100000', '2026-11')).toThrowError(
      /vượt mức trần/,
    );
    expect(() => resolveValidatedAllowanceSplit('responsibility', '2000000', '500000', '2026-11')).toThrowError(
      /chịu thuế TNCN/,
    );
  });

  it('computes PIT-exempt vs taxable allowance split and KPI commission breakdown cleanly via calculator', () => {
    const person: Person = {
      employeeId: randomUUID(),
      endedOn: null,
      isForeign: false,
      workPermitExempt: false,
      workPermitExpiresOn: null,
      terms: {
        id: randomUUID(),
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
        payBasis: 'monthly',
        hourlyRate: null,
        pieceRate: null,
        taxResident: true,
        termMonths: null,
      },
      dependents: 0,
    };

    const inputs = initialInputsFor(
      person,
      undefined,
      undefined,
      undefined,
      undefined,
      [
        {
          label: 'Phụ cấp ăn trưa',
          amount: '1500000',
          type: 'meal_cash',
          namedInContract: true,
          code: 'lunch',
          exemptAmount: '1200000',
        },
        {
          label: 'Phụ cấp điện thoại',
          amount: '1200000',
          type: 'other',
          namedInContract: true,
          code: 'phone',
          exemptAmount: '1000000',
        },
      ],
      { kpiCommission: '3500000', entryIds: [randomUUID()] },
    );

    expect(inputs.allowancesFromCatalog).toBe(true);
    expect(inputs.kpiCommission).toBe('3500000');
    expect(inputs.kpiCommissionFromEntries).toBe(true);

    const line = figuresOf(person, inputs, '2026-11', '26');
    expect(line.status).toBe('calculated');
    const breakdown = JSON.parse(line.breakdown ?? '{}') as {
      pay: { bonus: string; kpiCommission?: string };
      tax: { exemptMealCash: string; exemptOtherAllowances?: string; taxableIncome: string };
    };
    expect(breakdown.pay.bonus).toBe('0');
    expect(breakdown.pay.kpiCommission).toBe('3500000');
    expect(breakdown.tax.exemptMealCash).toBe('1200000');
    expect(breakdown.tax.exemptOtherAllowances).toBe('1000000');
    // Gross = 20,000,000 + 1,500,000 + 1,200,000 + 3,500,000 = 26,200,000
    // Taxable = 26,200,000 - 1,200,000 - 1,000,000 = 24,000,000
    expect(line.gross).toBe('26200000');
    expect(line.taxable_income).toBe('24000000');

    // Sync respects manual override unless resetManualOverrides is passed
    const manualInputs = { ...inputs, kpiCommission: '4000000', kpiCommissionFromEntries: false };
    const skipped = syncStage8cInputs(manualInputs, inputs.allowances, {
      kpiCommission: '3500000',
      entryIds: [randomUUID()],
    });
    expect(skipped.skippedManualOverride).toBe(true);
    expect(skipped.nextInputs.kpiCommission).toBe('4000000');

    const reset = syncStage8cInputs(
      manualInputs,
      inputs.allowances,
      { kpiCommission: '3500000', entryIds: [randomUUID()] },
      { resetManualOverrides: true },
    );
    expect(reset.changed).toBe(true);
    expect(reset.nextInputs.kpiCommission).toBe('3500000');
    expect(reset.nextInputs.kpiCommissionFromEntries).toBe(true);
  });

  it('validates Stage 8C Zod contracts with decimal strings only', () => {
    const empId = randomUUID();
    expect(
      zHrRecurringAllowanceCreate.parse({
        employeeId: empId,
        code: 'lunch',
        label: 'Ăn ca',
        amount: '730000',
      }),
    ).toMatchObject({ namedInContract: true });

    expect(
      zHrKpiCommissionCreate.parse({
        employeeId: empId,
        periodMonth: '2026-11',
        kind: 'commission',
        amount: '2500000.50',
        title: 'Hoa hồng hợp đồng tháng 11',
      }),
    ).toMatchObject({ kind: 'commission' });

    expect(
      zHrRaiseSimulateAsk.parse({
        defaultMode: 'percent',
        defaultValue: '8.5',
        overrides: [{ employeeId: empId, mode: 'amount', value: '2000000' }],
      }),
    ).toMatchObject({ defaultMode: 'percent', defaultValue: '8.5' });

    expect(zHrRaiseSimulateAsk.safeParse({ defaultMode: 'percent', defaultValue: '250' }).success).toBe(false);
    expect(
      zHrRaiseApplyInput.safeParse({ employeeId: empId, newBaseWage: '0', effectiveFrom: '2026-12-01' }).success,
    ).toBe(false);

    // Direct calculator check with zero Stage 8C fields leaves breakdown clean
    const plain = calculatePayroll(
      {
        region: 'I',
        contract: 'indefinite',
        contractTermMonths: null,
        resident: true,
        insured: true,
        baseWage: '15000000',
        allowances: [],
        otherRegularPay: '0',
        commitment: false,
      },
      {
        month: '2026-11',
        standardWorkingDays: '26',
        unpaidLeaveDays: '0',
        daysNotEmployed: '0',
        overtime: [],
        nightHours: '0',
        bonus: '0',
        dependents: [],
        voluntaryPension: '0',
        deductions: [],
        withholdingRequested: false,
      },
      PAYROLL_RULES,
    );
    expect('exemptOtherAllowances' in plain.breakdown.tax).toBe(false);
  });

  it('includes exemptOtherAllowances in 05/KK-TNCN and 05/QTT-TNCN PIT declarations and accepts 120-char allowance labels', () => {
    const label120 = 'P'.repeat(120);
    const parsedInputs = zHrPayrollInputs.parse({
      allowances: [{ label: label120, amount: '1000000', type: 'other', code: 'phone', exemptAmount: '1000000', namedInContract: true }],
    });
    expect(parsedInputs.allowances[0]?.label.length).toBe(120);

    const empId = randomUUID();
    const person = {
      employeeId: empId,
      name: 'Nguyễn Văn An',
      birthDate: '1992-05-10',
      taxCode: '0100000000',
      insuranceNumber: null,
      identityNumber: null,
      startedOn: '2026-01-01',
      endedOn: null,
      finalizationAuthorizedYears: [2026],
    };
    const breakdown: DeclarationBreakdown = {
      insurance: { suspended: null, funds: [] },
      tax: {
        mode: 'progressive',
        exemptMealCash: '1200000',
        exemptOtherAllowances: '1000000',
        exemptOvertime: '0',
        exemptNightWork: '0',
        personalDeduction: '11000000',
        dependentDeduction: '0',
        pensionDeduction: '0',
        assessableIncome: '7700000',
      },
    };
    const line = {
      month: '2026-11',
      employeeId: empId,
      kind: 'pay' as const,
      gross: '23000000',
      employeeInsurance: '2100000',
      employerInsurance: '4300000',
      unionFee: '400000',
      taxableIncome: '20800000',
      pit: '520000',
      breakdown,
    };
    const employer = { name: 'Công ty TNHH Ludy', taxCode: '0100000000', address: 'TP.HCM' };
    const kk = buildQuarterly({ quarter: '2026-Q4', employer, persons: [person], lines: [line], approvedMonths: ['2026-11'] });
    const qtt = buildAnnual({ year: 2026, employer, persons: [person], lines: [line], approvedMonths: ['2026-11'] });
    const kkProgSheet = kk.sheets.find((s) => s.rows.some((r) => r.name === 'Nguyễn Văn An'));
    const qttProgSheet = qtt.sheets.find((s) => s.rows.some((r) => r.name === 'Nguyễn Văn An'));
    // 1,200,000 lunch + 1,000,000 phone = 2,200,000 exempt -> gross (23,000,000) - exempt (2,200,000) = taxableIncome (20,800,000).
    expect(kkProgSheet?.rows[0]?.exempt).toBe('2200000.00');
    expect(qttProgSheet?.rows[0]?.exempt).toBe('2200000.00');
  });

  it('acquires open draft payroll-run locks before lockEmployeeErasure and fails closed on concurrent changes (#13334)', async () => {
    const ORG_ID = '00000000-0000-7000-8000-000000000001';
    const USER_ID = '00000000-0000-7000-8000-000000000002';
    const LE_ID = '00000000-0000-7000-8000-000000000010';
    const OTHER_LE_ID = '00000000-0000-7000-8000-000000000011';
    const EMP_ID = '00000000-0000-7000-8000-000000000100';
    const OTHER_EMP_ID = '00000000-0000-7000-8000-000000000101';
    const ALLOW_ID = '00000000-0000-7000-8000-000000000200';
    const SESSION_ID = '00000000-0000-7000-8000-000000000900';

    const makePreEmployee = (legalEntityId = LE_ID) => ({
      id: EMP_ID,
      legal_entity_id: legalEntityId,
      department_id: null,
      status: 'active',
      erased_at: null,
      user_id: null,
    });
    const makeLockedEmployee = (overrides?: {
      legal_entity_id?: string;
      status?: string;
      erased_at?: Date | null;
    }) => ({
      id: EMP_ID,
      legal_entity_id: overrides?.legal_entity_id ?? LE_ID,
      department_id: null,
      home_location_id: null,
      user_id: null,
      status: overrides?.status ?? 'active',
      ended_on: null,
      erased_at: overrides?.erased_at ?? null,
    });
    const makeAllowance = (overrides?: { legal_entity_id?: string; employee_id?: string }) => ({
      id: ALLOW_ID,
      legal_entity_id: overrides?.legal_entity_id ?? LE_ID,
      employee_id: overrides?.employee_id ?? EMP_ID,
      code: 'lunch',
      label: 'Phụ cấp ăn trưa',
      amount: '1000000',
      tax_exempt_amount: '1000000',
      calc_basis: 'flat_monthly',
      prorate_cap_days: null,
      named_in_contract: true,
      active: true,
      effective_from: null,
      effective_to: null,
      note: null,
    });

    interface MockTrxOptions {
      scope?: string[];
      preEmployee?: ReturnType<typeof makePreEmployee> | null;
      lockedEmployee?: ReturnType<typeof makeLockedEmployee> | null;
      preAllowance?: { id: string; legal_entity_id: string; employee_id: string } | null;
      lockedAllowance?: ReturnType<typeof makeAllowance> | null;
    }

    function createCtx(options: MockTrxOptions = {}) {
      const events: string[] = [];
      const advisoryLocks: string[] = [];
      const conn: DatabaseConnection = {
        executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
          const sqlText = compiled.sql;
          const sqlLower = sqlText.toLowerCase();
          const isForUpdate = sqlLower.includes('for update');
          if (sqlText.includes('ctx_le_scope')) {
            return { rows: [{ scope: options.scope ?? ['*'] }] } as unknown as QueryResult<R>;
          }
          if (sqlText.includes('pg_advisory_xact_lock')) {
            const key = String(compiled.parameters[0]);
            advisoryLocks.push(key);
            events.push(`lock:${key}`);
            return { rows: [] } as unknown as QueryResult<R>;
          }
          if (sqlText.includes('"ludy_kernel"."legal_entity"')) {
            return { rows: [{ id: LE_ID, name: 'Cty A' }] } as unknown as QueryResult<R>;
          }
          if (sqlText.includes('"ludy_hr"."payroll_run"')) {
            if (isForUpdate) return { rows: [] } as unknown as QueryResult<R>;
            return {
              rows: [
                { legal_entity_id: LE_ID, month: '2026-10' },
                { legal_entity_id: LE_ID, month: '2026-11' },
              ],
            } as unknown as QueryResult<R>;
          }
          if (sqlText.includes('"ludy_hr"."payroll_employee"')) {
            if (isForUpdate) {
              events.push('row_lock:payroll_employee');
              const row = options.lockedEmployee === undefined ? makeLockedEmployee() : options.lockedEmployee;
              return { rows: row === null ? [] : [row] } as unknown as QueryResult<R>;
            }
            events.push('preread:payroll_employee');
            const row = options.preEmployee === undefined ? makePreEmployee() : options.preEmployee;
            return { rows: row === null ? [] : [row] } as unknown as QueryResult<R>;
          }
          if (sqlText.includes('"ludy_hr"."recurring_allowance"')) {
            const trimmed = sqlLower.trimStart();
            if (trimmed.startsWith('insert')) {
              events.push('insert:recurring_allowance');
              return { rows: [{ id: ALLOW_ID, active: true }] } as unknown as QueryResult<R>;
            }
            if (trimmed.startsWith('update')) {
              events.push('update:recurring_allowance');
              return { rows: [] } as unknown as QueryResult<R>;
            }
            if (isForUpdate) {
              events.push('row_lock:recurring_allowance');
              const row = options.lockedAllowance === undefined ? makeAllowance() : options.lockedAllowance;
              return { rows: row === null ? [] : [row] } as unknown as QueryResult<R>;
            }
            if (sqlText.includes('"effective_from"')) {
              return { rows: [] } as unknown as QueryResult<R>;
            }
            events.push('preread:recurring_allowance');
            const row =
              options.preAllowance === undefined
                ? { id: ALLOW_ID, legal_entity_id: LE_ID, employee_id: EMP_ID }
                : options.preAllowance;
            return { rows: row === null ? [] : [row] } as unknown as QueryResult<R>;
          }
          return { rows: [] } as unknown as QueryResult<R>;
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
      const trx = new Kysely<Database>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => driver,
          createIntrospector: (inst) => new PostgresIntrospector(inst),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      }) as unknown as Transaction<Database>;
      const ctx = {
        orgId: ORG_ID,
        actor: { type: 'user', userId: USER_ID, aal: 'aal1', sessionId: SESSION_ID },
        now: new Date('2026-11-18T10:00:00.000Z'),
        trx,
        audit: () => {},
      } as unknown as CommandContext;
      return { ctx, events, advisoryLocks };
    }

    const createInput = zHrRecurringAllowanceCreate.parse({
      employeeId: EMP_ID,
      code: 'lunch',
      label: 'Phụ cấp ăn trưa',
      amount: '1000000',
    });
    const updateInput = zHrRecurringAllowanceUpdate.parse({
      allowanceId: ALLOW_ID,
      amount: '1200000',
    });
    const deactivateInput = zHrRecurringAllowanceRef.parse({
      allowanceId: ALLOW_ID,
    });

    const runOct = `lock:hr_ot_run:${ORG_ID}:${LE_ID}:2026-10`;
    const runNov = `lock:hr_ot_run:${ORG_ID}:${LE_ID}:2026-11`;
    const empErase = `lock:hr_emp_erase:${ORG_ID}:${EMP_ID}`;

    // Canonical lock order on all three recurring-allowance commands
    const createOk = createCtx();
    await recurringAllowanceCreate.handler(createOk.ctx, createInput);
    expect(createOk.events.slice(0, 6)).toEqual([
      'preread:payroll_employee',
      runOct,
      runNov,
      empErase,
      'row_lock:payroll_employee',
      'insert:recurring_allowance',
    ]);

    const updateOk = createCtx();
    await recurringAllowanceUpdate.handler(updateOk.ctx, updateInput);
    expect(updateOk.events.slice(0, 7)).toEqual([
      'preread:recurring_allowance',
      runOct,
      runNov,
      empErase,
      'row_lock:payroll_employee',
      'row_lock:recurring_allowance',
      'update:recurring_allowance',
    ]);

    const deactivateOk = createCtx();
    await recurringAllowanceDeactivate.handler(deactivateOk.ctx, deactivateInput);
    expect(deactivateOk.events.slice(0, 7)).toEqual([
      'preread:recurring_allowance',
      runOct,
      runNov,
      empErase,
      'row_lock:payroll_employee',
      'row_lock:recurring_allowance',
      'update:recurring_allowance',
    ]);

    // Missing records return 404 before taking any advisory lock
    const createMissing = createCtx({ preEmployee: null });
    await expect(recurringAllowanceCreate.handler(createMissing.ctx, createInput)).rejects.toMatchObject({
      code: 'HR_EMPLOYEE_NOT_FOUND',
      status: 404,
    });
    expect(createMissing.advisoryLocks).toEqual([]);

    const updateMissing = createCtx({ preAllowance: null });
    await expect(recurringAllowanceUpdate.handler(updateMissing.ctx, updateInput)).rejects.toMatchObject({
      code: 'HR_RECURRING_ALLOWANCE_NOT_FOUND',
      status: 404,
    });
    expect(updateMissing.advisoryLocks).toEqual([]);

    const deactivateMissing = createCtx({ preAllowance: null });
    await expect(recurringAllowanceDeactivate.handler(deactivateMissing.ctx, deactivateInput)).rejects.toMatchObject({
      code: 'HR_RECURRING_ALLOWANCE_NOT_FOUND',
      status: 404,
    });
    expect(deactivateMissing.advisoryLocks).toEqual([]);

    const allInvocations = [
      (c: CommandContext) => recurringAllowanceCreate.handler(c, createInput),
      (c: CommandContext) => recurringAllowanceUpdate.handler(c, updateInput),
      (c: CommandContext) => recurringAllowanceDeactivate.handler(c, deactivateInput),
    ];
    const existingInvocations = allInvocations.slice(1);

    // Out-of-scope legal entity returns 403 before taking any advisory lock
    for (const invoke of allInvocations) {
      const denied = createCtx({ scope: [OTHER_LE_ID] });
      await expect(invoke(denied.ctx)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(denied.advisoryLocks).toEqual([]);
    }

    // Concurrent legal_entity_id change on employee fails closed with 409 RETRY
    for (const invoke of allInvocations) {
      const entityMoved = createCtx({ lockedEmployee: makeLockedEmployee({ legal_entity_id: OTHER_LE_ID }) });
      await expect(invoke(entityMoved.ctx)).rejects.toMatchObject({ code: 'RETRY', status: 409 });
    }

    // Concurrent employee_id or legal_entity_id change on allowance fails closed with 409 RETRY
    for (const invoke of existingInvocations) {
      const allowEmpMoved = createCtx({ lockedAllowance: makeAllowance({ employee_id: OTHER_EMP_ID }) });
      await expect(invoke(allowEmpMoved.ctx)).rejects.toMatchObject({ code: 'RETRY', status: 409 });
      const allowLeMoved = createCtx({ lockedAllowance: makeAllowance({ legal_entity_id: OTHER_LE_ID }) });
      await expect(invoke(allowLeMoved.ctx)).rejects.toMatchObject({ code: 'RETRY', status: 409 });
    }

    // Erased employee fails closed under acquired locks
    for (const invoke of allInvocations) {
      const erased = createCtx({ lockedEmployee: makeLockedEmployee({ erased_at: new Date('2026-11-01T00:00:00Z') }) });
      await expect(invoke(erased.ctx)).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED', status: 409 });
    }
  });
});
