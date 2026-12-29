// Module manifests' permissions, unit part (plan §5.2, §10 G3, #1630): every permission a command or the approval policy
// names is declared in the manifest of the module its key names, with the risk of those commands, and the contract's
// ROLE_PERMISSIONS lists exactly the declared permissions a role grants. The seeded role_permission rows and the
// database's functions are checked in manifest.db.test.ts; the SQL forms the scan reads, and the app's permission
// checks (#1641), here. Planted mismatches show each check fails.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as contract from '@ludy/kernel-contract';
import { ROLE_PERMISSIONS, columns, defineModule, type ModuleManifest } from '@ludy/kernel-contract';
import {
  MODULE_MANIFESTS,
  appPermissionUses,
  approvalPolicyUses,
  permissionProblems,
  sqlPermissionUses,
  staticPermissionUses,
  stripComments,
  type Manifests,
  type PermissionUse,
} from './manifest-permissions.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// The app's sources (apps/app/src), tests left out.
function appSources(dir = join(ROOT, 'apps/app/src'), out: Array<{ file: string; source: string }> = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) appSources(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push({ file: relative(ROOT, path).replaceAll('\\', '/'), source: readFileSync(path, 'utf8') });
  }
  return out;
}

describe('module manifests declare their permissions (#1630)', () => {
  it('declares every permission a command or the approval policy names, with the risk of its commands', () => {
    const { uses, problems } = staticPermissionUses();
    expect(problems).toEqual([]);
    // The gates on main: kernel.proposal.approve and its bulk form, finance.period.unlock, finance.vat.return_mark, and
    // the ledger policy.
    expect(uses.map((u) => `${u.by}: ${u.permission}`).sort()).toEqual([
      'command finance.close.autopilot_prepare: finance.vat.file',
      'command finance.payroll_posting.regime: finance.proposal.approve',
      'command finance.period.unlock: finance.period.unlock',
      'command finance.tax_filing_receipt.record: finance.vat.file',
      'command finance.vat.return_mark: finance.vat.file',
      'command finance.vy_ly.dispatch: finance.vat.file',
      'command hr.addendum.create: hr.payroll.run',
      'command hr.addendum.esign.link: hr.payroll.run',
      'command hr.addendum.esign.sync: hr.payroll.run',
      'command hr.addendum.issue: hr.payroll.run',
      'command hr.addendum.update: hr.payroll.run',
      'command hr.addendum.void: hr.payroll.run',
      'command hr.assets.assign: hr.payroll.run',
      'command hr.assets.update_status: hr.payroll.run',
      'command hr.attendance.adjust: hr.payroll.run',
      'command hr.attendance.corrections.approve_final: hr.payroll.run',
      'command hr.attendance.exception.decide: hr.payroll.run',
      'command hr.attendance.geofence.create: hr.payroll.run',
      'command hr.attendance.geofence.toggle: hr.payroll.run',
      'command hr.attendance.geofence.update: hr.payroll.run',
      'command hr.attendance.holidays.delete: hr.payroll.run',
      'command hr.attendance.holidays.upsert: hr.payroll.run',
      'command hr.attendance.import.commit: hr.payroll.run',
      'command hr.attendance.qr.rotate: hr.payroll.run',
      'command hr.attendance.rollup_to_payroll: hr.payroll.run',
      'command hr.budget.export_xlsx: hr.payroll.run',
      'command hr.budget.headcount.archive: hr.payroll.run',
      'command hr.budget.headcount.upsert: hr.payroll.run',
      'command hr.budget.plan.archive: hr.payroll.run',
      'command hr.budget.plan.seed_baseline: hr.payroll.run',
      'command hr.budget.plan.upsert: hr.payroll.run',
      'command hr.business_trip.approve_final: hr.payroll.run',
      'command hr.business_trip_expense.approve: hr.payroll.run',
      'command hr.business_trip_expense.ocr_audit: hr.payroll.run',
      'command hr.business_trip_expense.reject: hr.payroll.run',
      'command hr.certificates.create: hr.payroll.run',
      'command hr.certificates.renew: hr.payroll.run',
      'command hr.certificates.revoke: hr.payroll.run',
      'command hr.certificates.update: hr.payroll.run',
      'command hr.commission.clawback.create: hr.payroll.run',
      'command hr.commission.export_xlsx: hr.payroll.run',
      'command hr.commission.plan.archive: hr.payroll.run',
      'command hr.commission.plan.upsert: hr.payroll.run',
      'command hr.commission.statement.cancel: hr.payroll.run',
      'command hr.commission.statement.create_manual: hr.payroll.run',
      'command hr.commission.statement.generate: hr.payroll.run',
      'command hr.commission.sync_payroll: hr.payroll.run',
      'command hr.comp_off.adjust: hr.payroll.run',
      'command hr.contract.one_click_convert: hr.payroll.run',
      'command hr.contract.renew: hr.payroll.run',
      'command hr.contractor.commitment.revoke: hr.payroll.run',
      'command hr.contractor.commitment.save: hr.payroll.run',
      'command hr.contractor.create: hr.payroll.run',
      'command hr.contractor.end: hr.payroll.run',
      'command hr.contractor.payout.approve: hr.payroll.run',
      'command hr.contractor.payout.create: hr.payroll.run',
      'command hr.contractor.payout.mark_paid: hr.payroll.run',
      'command hr.contractor.payout.void: hr.payroll.run',
      'command hr.contractor.posting.submit: hr.payroll.run',
      'command hr.contractor.update: hr.payroll.run',
      'command hr.declaration.c12.archive: hr.payroll.run',
      'command hr.declaration.c12.confirm: hr.payroll.run',
      'command hr.declaration.c12.save: hr.payroll.run',
      'command hr.declarations.pit_authorization.attach_envelope: hr.payroll.run',
      'command hr.declarations.pit_finalization.sync: hr.payroll.run',
      'command hr.declarations.pit_finalization.sync_sign: hr.payroll.run',
      'command hr.declarations.pit_finalization.update: hr.payroll.run',
      'command hr.department.add: hr.payroll.run',
      'command hr.department.archive: hr.payroll.run',
      'command hr.department.edit: hr.payroll.run',
      'command hr.department.set_manager: hr.payroll.run',
      'command hr.dependent_request.approve: hr.payroll.run',
      'command hr.employee.bulk_import.commit: hr.payroll.run',
      'command hr.employee_document.revoke: hr.payroll.run',
      'command hr.employee_document.upsert: hr.payroll.run',
      'command hr.employee_document.verify: hr.payroll.run',
      'command hr.employment_letter.attach_envelope: hr.payroll.run',
      'command hr.employment_letter.decide: hr.payroll.run',
      'command hr.globalDeduction.rule.archive: hr.payroll.run',
      'command hr.globalDeduction.rule.upsert: hr.payroll.run',
      'command hr.job_pay_change.apply_due: hr.payroll.run',
      'command hr.job_pay_change.approve: hr.payroll.run',
      'command hr.job_pay_change.cancel: hr.payroll.run',
      'command hr.job_pay_change.create: hr.payroll.run',
      'command hr.job_pay_change.reject: hr.payroll.run',
      'command hr.journey.add_item: hr.payroll.run',
      'command hr.journey.complete_item: hr.payroll.run',
      'command hr.journey.create_from_template: hr.payroll.run',
      'command hr.journey.remove_item: hr.payroll.run',
      'command hr.journey.reopen_item: hr.payroll.run',
      'command hr.leave_request.approve_final: hr.payroll.run',
      'command hr.offboarding.bootstrap: hr.payroll.run',
      'command hr.offboarding.clearance_remind: hr.payroll.run',
      'command hr.offboarding.complete_termination: hr.payroll.run',
      'command hr.offboarding.revoke_access: hr.payroll.run',
      'command hr.offboarding.settle_and_close: hr.payroll.run',
      'command hr.offboarding.sync_final_settlement: hr.payroll.run',
      'command hr.offboarding.task.add: hr.payroll.run',
      'command hr.offboarding.task.update: hr.payroll.run',
      'command hr.onboarding.approve: hr.payroll.run',
      'command hr.overtime.approve_final: hr.payroll.run',
      'command hr.overtime.credit_comp_off: hr.payroll.run',
      'command hr.payroll.adjustment.approve: hr.payroll.run',
      'command hr.payroll.adjustment.cancel: hr.payroll.run',
      'command hr.payroll.adjustment.create: hr.payroll.run',
      'command hr.payroll.adjustment.reject: hr.payroll.run',
      'command hr.payroll.allowance.create: hr.payroll.run',
      'command hr.payroll.allowance.deactivate: hr.payroll.run',
      'command hr.payroll.allowance.update: hr.payroll.run',
      'command hr.payroll.attendance_bonus_policy.archive: hr.payroll.run',
      'command hr.payroll.attendance_bonus_policy.create: hr.payroll.run',
      'command hr.payroll.attendance_bonus_policy.update: hr.payroll.run',
      'command hr.payroll.bank_template.create: hr.payroll.run',
      'command hr.payroll.bank_template.delete: hr.payroll.run',
      'command hr.payroll.bank_template.edit: hr.payroll.run',
      'command hr.payroll.bhxh_pack.export: hr.payroll.run',
      'command hr.payroll.branch_cost.export_xlsx: hr.payroll.run',
      'command hr.payroll.close_hub.read: hr.payroll.run',
      'command hr.payroll.dependent.add: hr.payroll.run',
      'command hr.payroll.dependent.end: hr.payroll.run',
      'command hr.payroll.employee.add: hr.payroll.run',
      'command hr.payroll.employee.edit: hr.payroll.run',
      'command hr.payroll.employee.end: hr.payroll.run',
      'command hr.payroll.employee.finalization.set: hr.payroll.run',
      'command hr.payroll.employee.link_member: hr.payroll.run',
      'command hr.payroll.employee.ocr_audit: hr.payroll.run',
      'command hr.payroll.employment.add: hr.payroll.run',
      'command hr.payroll.filing_pack.export: hr.payroll.run',
      'command hr.payroll.guided.publish_payslips: hr.payroll.run',
      'command hr.payroll.guided.sync_all: hr.payroll.run',
      'command hr.payroll.kpi.approve: hr.payroll.run',
      'command hr.payroll.kpi.cancel: hr.payroll.run',
      'command hr.payroll.kpi.create: hr.payroll.run',
      'command hr.payroll.kpi.reject: hr.payroll.run',
      'command hr.payroll.kpi.update: hr.payroll.run',
      'command hr.payroll.leave.carryover.cancel: hr.payroll.run',
      'command hr.payroll.leave.carryover.commit: hr.payroll.run',
      'command hr.payroll.leave.carryover.expire: hr.payroll.run',
      'command hr.payroll.leave.carryover.preview: hr.payroll.run',
      'command hr.payroll.leave.carryover.settle: hr.payroll.run',
      'command hr.payroll.leave.carryover.settle_offboarding: hr.payroll.run',
      'command hr.payroll.leave.delete: hr.payroll.run',
      'command hr.payroll.leave.set: hr.payroll.run',
      'command hr.payroll.line.adjust: hr.payroll.run',
      'command hr.payroll.line.inputs.set: hr.payroll.run',
      'command hr.payroll.offboarding_pack.export: hr.payroll.run',
      'command hr.payroll.payment.verify: finance.proposal.approve',
      'command hr.payroll.pit_annual.export: hr.payroll.run',
      'command hr.payroll.pit_finalization.batch_issue_03: hr.payroll.run',
      'command hr.payroll.posting.verify: finance.proposal.approve',
      'command hr.payroll.raise.apply: hr.payroll.run',
      'command hr.payroll.run.apply_thirteenth_month: hr.payroll.run',
      'command hr.payroll.run.approve: hr.payroll.run',
      'command hr.payroll.run.import_timekeeping: hr.payroll.run',
      'command hr.payroll.run.open: hr.payroll.run',
      'command hr.payroll.run.recalculate: hr.payroll.run',
      'command hr.payroll.run.sync_attendance_pay: hr.payroll.run',
      'command hr.payroll.run.sync_leave: hr.payroll.run',
      'command hr.payroll.run.sync_overtime: hr.payroll.run',
      'command hr.payroll.run.sync_stage6b: hr.payroll.run',
      'command hr.payroll.run.sync_stage8c: hr.payroll.run',
      'command hr.payslip.chat_notify: hr.payroll.run',
      'command hr.payslip.dispute.resolve: hr.payroll.run',
      'command hr.payslip.email.send: hr.payroll.run',
      'command hr.payslip.publish: hr.payroll.run',
      'command hr.performance_comp.propose: hr.payroll.run',
      'command hr.policy.publish: hr.payroll.run',
      'command hr.probation.decide: hr.payroll.run',
      'command hr.profile_change.decide: hr.payroll.run',
      'command hr.pulse.survey.create: hr.payroll.run',
      'command hr.pulse.survey.set_status: hr.payroll.run',
      'command hr.recognition_discipline.create: hr.payroll.run',
      'command hr.recognition_discipline.expunge: hr.payroll.run',
      'command hr.recognition_discipline.link_bonus: hr.payroll.run',
      'command hr.recognition_discipline.revoke: hr.payroll.run',
      'command hr.salary_advance.approve_final: hr.payroll.run',
      'command hr.shift.template.archive: hr.payroll.run',
      'command hr.shift.template.create: hr.payroll.run',
      'command hr.shift.template.seed_defaults: hr.payroll.run',
      'command hr.shift.template.update: hr.payroll.run',
      'command hr.staff_expense.export_xlsx: hr.payroll.run',
      'command hr.staff_expense.policy.archive: hr.payroll.run',
      'command hr.staff_expense.policy.upsert: hr.payroll.run',
      'command hr.staff_expense.settle_payroll: hr.payroll.run',
      'command hr.staff_expense.settle_voucher: hr.payroll.run',
      'command hr.workLocation.archive: hr.payroll.run',
      'command hr.workLocation.create: hr.payroll.run',
      'command hr.workLocation.setManager: hr.payroll.run',
      'command hr.workLocation.update: hr.payroll.run',
      'command kernel.proposal.approve: finance.proposal.approve',
      'command kernel.proposal.approve_many: finance.proposal.approve',
      'command kernel.proposal.approve_run_batch: finance.proposal.approve',
      'command kernel.proposal.reject_run_batch: finance.proposal.approve',
      'the approval policy (LEDGER_APPROVE_PERMISSION): finance.proposal.approve',
    ]);
    expect(permissionProblems(MODULE_MANIFESTS, { uses })).toEqual([]);
  });

  it('keeps the contract list of granted permissions equal to the declared ones a role grants', () => {
    const granted = Object.values(MODULE_MANIFESTS)
      .flatMap(({ manifest }) => manifest.permissions)
      .filter((p) => p.defaultRoles.length > 0)
      .map((p) => p.key)
      .sort();
    expect([...ROLE_PERMISSIONS].sort()).toEqual(granted);
  });
});

describe('permissionProblems() on planted mismatches', () => {
  const finance = (permissions: ModuleManifest['permissions']): Manifests => ({
    finance: { manifest: defineModule({ id: 'finance', dependsOn: ['kernel'], tables: { ludy_finance: { t: columns(['id']) } }, permissions, routes: [], nav: [], entities: [] }), file: 'finance.ts' },
    kernel: { manifest: defineModule({ id: 'kernel', dependsOn: [], tables: {}, permissions: [], routes: [], nav: [], entities: [] }), file: 'kernel.ts' },
  });
  const unlock = { key: 'finance.period.unlock', risk: 'R3', defaultRoles: ['finance.chief_accountant'] } as const;
  const use: PermissionUse = { permission: 'finance.period.unlock', by: 'command finance.period.unlock', risk: 'R3' };
  const grant = { role_key: 'finance.chief_accountant', permission: 'finance.period.unlock' };

  it('passes when the declaration, the uses and the rows agree', () => {
    expect(permissionProblems(finance([unlock]), { uses: [use], grants: [grant] })).toEqual([]);
  });

  it('fails on a command, policy or function that names an undeclared permission', () => {
    expect(permissionProblems(finance([unlock]), { uses: [use, { permission: 'finance.invoice.post', by: 'command finance.invoice.post', risk: 'R3' }] })).toEqual([
      'command finance.invoice.post names finance.invoice.post, which no manifest declares: declare it in finance.ts',
    ]);
    expect(permissionProblems(finance([]), { uses: [{ permission: 'finance.period.unlock', by: 'the approval policy (X)' }] })).toEqual([
      'the approval policy (X) names finance.period.unlock, which no manifest declares: declare it in finance.ts',
    ]);
    expect(permissionProblems(finance([unlock]), { uses: [use, ...sqlPermissionUses('function ludy_finance.f', "IF NOT ludy_kernel.ctx_has_permission('finance.bank.export') THEN").uses] })).toEqual([
      'function ludy_finance.f names finance.bank.export, which no manifest declares: declare it in finance.ts',
    ]);
    // A planted permission IN ('<undeclared>') in a function body (#1641).
    expect(
      permissionProblems(finance([unlock]), { uses: [use, ...sqlPermissionUses('function ludy_finance.g', "WHERE p.permission IN ('finance.period.unlock', 'finance.ledger.erase')").uses] }),
    ).toEqual(['function ludy_finance.g names finance.ledger.erase, which no manifest declares: declare it in finance.ts']);
  });

  it('fails on a seeded row of an undeclared permission, or default roles that differ from the rows', () => {
    expect(permissionProblems(finance([unlock]), { uses: [use], grants: [grant, { role_key: 'finance.accountant', permission: 'finance.bank.export' }] })).toEqual([
      'ludy_kernel.role_permission (finance.accountant, finance.bank.export): no manifest declares finance.bank.export; declare it in finance.ts',
    ]);
    expect(permissionProblems(finance([unlock]), { uses: [use], grants: [grant, { role_key: 'finance.accountant', permission: 'finance.period.unlock' }] })).toEqual([
      'ludy_kernel.role_permission (finance.accountant, finance.period.unlock): finance.ts does not list finance.accountant among the default roles of finance.period.unlock',
    ]);
    expect(permissionProblems(finance([unlock]), { uses: [use], grants: [] })).toEqual([
      'finance.ts: finance.period.unlock lists the default role finance.chief_accountant, but no ludy_kernel.role_permission row grants it',
    ]);
  });

  it('fails on a declared risk other than its commands, a key outside its module, a duplicate, or a permission nothing checks', () => {
    expect(permissionProblems(finance([{ ...unlock, risk: 'R2' }]), { uses: [use] })).toEqual([
      'finance.ts: finance.period.unlock is declared R2, but the highest risk of the commands that name it is R3',
    ]);
    const kernelHoldsIt: Manifests = { ...finance([unlock]), kernel: { manifest: defineModule({ id: 'kernel', dependsOn: [], tables: {}, permissions: [unlock], routes: [], nav: [], entities: [] }), file: 'kernel.ts' } };
    expect(permissionProblems(kernelHoldsIt, { uses: [use] })).toEqual([
      'kernel.ts: finance.period.unlock belongs to the manifest of module finance, not kernel',
      'finance.period.unlock is declared in finance.ts and in kernel.ts',
    ]);
    expect(permissionProblems(finance([{ ...unlock, defaultRoles: ['finance.viewer', 'finance.chief_accountant'] }]), { uses: [use] })).toEqual([
      'finance.ts: finance.period.unlock: list each default role once, sorted',
    ]);
    expect(permissionProblems(finance([unlock]), { uses: [], grants: [grant] })).toEqual([
      'finance.ts: finance.period.unlock is declared, but no command, approval policy or database function checks it',
    ]);
  });

  it('reads every form a database function or policy names a permission in (#1641)', () => {
    const keys = (text: string) => {
      const read = sqlPermissionUses('f', text);
      expect(read.problems, text).toEqual([]);
      return read.uses.map((u) => u.permission);
    };
    expect(keys("ludy_kernel.ctx_has_permission('finance.period.unlock'::text) AND p.permission = 'finance.proposal.approve'")).toEqual([
      'finance.period.unlock',
      'finance.proposal.approve',
    ]);
    expect(keys("p.permission IN ('a.b.c', 'a.b.d')")).toEqual(['a.b.c', 'a.b.d']);
    expect(keys("p.permission NOT IN ('a.b.c')")).toEqual(['a.b.c']);
    // As PostgreSQL deparses IN in a policy, and an array literal.
    expect(keys("((p.permission)::text = ANY ((ARRAY['a.b.c'::character varying, 'a.b.d'::character varying])::text[]))")).toEqual(['a.b.c', 'a.b.d']);
    expect(keys(`p.permission = ANY ('{a.b.c,"a.b.d"}'::text[])`)).toEqual(['a.b.c', 'a.b.d']);
    // Keys held in variables the body assigns literals.
    const body = [
      'DECLARE',
      "  v_unlock text := 'a.b.c';",
      "  v_keys text[] DEFAULT ARRAY['a.b.d', 'a.b.e'];",
      'BEGIN',
      "  IF x THEN v_unlock := 'a.b.f'; END IF;",
      '  IF ludy_kernel.ctx_has_permission(v_unlock) THEN RETURN 1; END IF;',
      '  PERFORM 1 FROM ludy_kernel.role_permission p WHERE p.permission = ANY (v_keys);',
      'END',
    ].join('\n');
    expect(keys(body).sort()).toEqual(['a.b.c', 'a.b.d', 'a.b.e', 'a.b.f']);
  });

  it('fails on a permission named in a form it cannot attribute to a key (#1641)', () => {
    const problems = (by: string, text: string) => sqlPermissionUses(by, text).problems;
    expect(problems('function ludy_kernel.f', 'SELECT ludy_kernel.ctx_has_permission(p_key)')).toEqual([
      'function ludy_kernel.f names a permission through ctx_has_permission(...) p_key, which this check cannot attribute to a key: write the key as a literal',
    ]);
    expect(problems('function ludy_kernel.f', 'DECLARE v text; BEGIN SELECT k INTO v FROM t; v := lower(v); PERFORM 1 WHERE p.permission = v; END')).toHaveLength(1);
    expect(problems('policy ludy_finance.t.p', "p.permission LIKE 'finance.%'")).toEqual([
      'policy ludy_finance.t.p matches a permission column by pattern (permission LIKE), which this check cannot attribute to a key: compare with literals',
    ]);
    expect(problems('function ludy_kernel.f', 'p.permission IN (SELECT k FROM t)')).toHaveLength(1);
    // A literal beside something else does not make the rest attributable.
    expect(problems('function ludy_kernel.f', "p.permission IN ('finance.period.unlock', p_key)")).toHaveLength(1);
    expect(problems('function ludy_kernel.f', "ludy_kernel.ctx_has_permission(COALESCE(p_key, 'finance.period.unlock'))")).toHaveLength(1);
    expect(problems('function ludy_kernel.f', "p.permission = ANY (ARRAY['finance.period.unlock', p_key])")).toHaveLength(1);
    // A variable assigned a literal, then written by a query, a loop or a plain = assignment, is no longer known.
    for (const write of ['SELECT k INTO v FROM t;', 'FOR v IN SELECT k FROM t LOOP NULL; END LOOP;', 'v = lower(k);']) {
      expect(problems('function ludy_kernel.f', `DECLARE v text := 'finance.period.unlock'; BEGIN ${write} PERFORM ludy_kernel.ctx_has_permission(v); END`), write).toHaveLength(1);
    }
    // Comparisons no form above reads: positional parameters, a subquery, IS DISTINCT FROM, CASE ... WHEN.
    for (const text of ['p.permission = $1', 'p.permission = ANY ($1)', 'p.permission = (SELECT k FROM t)', "p.permission IS DISTINCT FROM 'a.b.c'", "CASE p.permission WHEN 'a.b.c' THEN 1 END"]) {
      expect(problems('function ludy_kernel.f', text), text).toHaveLength(1);
    }
    // The other way round, a literal is read and a parameter is not.
    expect(sqlPermissionUses('f', "'a.b.c' = p.permission")).toEqual({ uses: [{ permission: 'a.b.c', by: 'f' }], problems: [] });
    expect(problems('function ludy_kernel.f', 'p_key = p.permission')).toHaveLength(1);
    // A comment in a function body names nothing.
    expect(sqlPermissionUses('f', "-- ludy_kernel.ctx_has_permission (the runtime gate) and a permission in (its org)\n/* p.permission = 'x.y.z' */ SELECT 1")).toEqual({
      uses: [],
      problems: [],
    });
    // The checker itself compares with its parameter, by design.
    expect(problems('function ludy_kernel.ctx_has_permission', 'p.permission = p_permission')).toEqual([]);
  });
});

describe("the app's permission checks (#1641)", () => {
  it('names only permission constants, all of them declared', () => {
    const { uses, problems } = appPermissionUses(appSources(), contract);
    expect(problems).toEqual([]);
    // The unlock is decided per legal entity by the lock state the server answers (unlockable, #1507), not by the org list.
    expect(uses.map((u) => u.permission).sort()).toEqual(['finance.proposal.approve', 'finance.vat.file', 'kernel.conversation.direct.read', 'kernel.conversation.direct.write', 'vy.use']);
    expect(permissionProblems(MODULE_MANIFESTS, { uses: [...staticPermissionUses().uses, ...uses] })).toEqual([]);
  });

  it('fails on a key written in the app, and on a constant of an undeclared key', () => {
    const literal = appPermissionUses([{ file: 'apps/app/src/lib/x.ts', source: "permissions.includes('finance.invoice.post')" }], contract);
    expect(literal.problems).toEqual(["apps/app/src/lib/x.ts: a permission check passes 'finance.invoice.post'; pass a permission constant imported from @ludy/kernel-contract"]);
    // A name the file does not import from the contract, or declares again over the import, is no constant of it.
    const local = "const PERIOD_UNLOCK_PERMISSION = 'finance.ledger.erase';\npermissions.includes(PERIOD_UNLOCK_PERMISSION);";
    expect(appPermissionUses([{ file: 'a.ts', source: local }], contract).problems).toHaveLength(1);
    expect(appPermissionUses([{ file: 'b.ts', source: `import { PERIOD_UNLOCK_PERMISSION } from '@ludy/kernel-contract';\n${local}` }], contract).problems).toHaveLength(1);
    // An alias resolves to the constant it names.
    const aliased = appPermissionUses([{ file: 'c.ts', source: "import { PERIOD_UNLOCK_PERMISSION as UNLOCK } from '@ludy/kernel-contract';\npermissions.includes(UNLOCK);" }], contract);
    expect(aliased).toEqual({ uses: [{ permission: 'finance.period.unlock', by: 'c.ts (UNLOCK)' }], problems: [] });
    // A constant with a key no manifest declares (a stand-in for the contract module).
    const planted = appPermissionUses(
      [{ file: 'apps/app/src/lib/y.ts', source: "import { INVOICE_POST_PERMISSION } from '@ludy/kernel-contract';\norg.permissions?.includes(INVOICE_POST_PERMISSION)" }],
      { INVOICE_POST_PERMISSION: 'finance.invoice.post' },
    );
    expect(planted.problems).toEqual([]);
    expect(permissionProblems(MODULE_MANIFESTS, { uses: [...staticPermissionUses().uses, ...planted.uses] })).toEqual([
      'apps/app/src/lib/y.ts (INVOICE_POST_PERMISSION) names finance.invoice.post, which no manifest declares: declare it in modules/finance/src/manifest.ts',
    ]);
    // A comment is not a check.
    expect(appPermissionUses([{ file: 'z.ts', source: "// permissions.includes('finance.invoice.post')" }], contract)).toEqual({ uses: [], problems: [] });
  });
});

describe('reading the approval policy source', () => {
  const policy = [
    'interface CommandPolicy {',
    '  permission: string | null;',
    '}',
    "const LEDGER: CommandPolicy = { roles: ['owner', 'admin'], permission: LEDGER_APPROVE_PERMISSION, fourEyes: true };",
    'const NOBODY: CommandPolicy = { roles: [], permission: null, fourEyes: true };',
  ].join('\n');
  const ledger = { permission: 'finance.proposal.approve', by: 'the approval policy (LEDGER_APPROVE_PERMISSION)' };

  it('does not count a permission in a comment', () => {
    const commented = [
      policy,
      "// const DRAFT: CommandPolicy = { roles: [], permission: 'finance.invoice.post', fourEyes: true };",
      "/* const OLD = { permission: 'finance.bank.export' }; */",
      "const LINK = 'https://example.test/a//b'; // permission: 'finance.after.url'",
    ].join('\n');
    expect(approvalPolicyUses(commented)).toEqual({ uses: [ledger], problems: [] });
  });

  it('counts a permission in code, in any field order or after a spread', () => {
    const more = [policy, "const P = { ...LEDGER, permission: 'finance.invoice.post' };", 'const Q = { fourEyes: true, permission: SOMETHING_UNEXPORTED, roles: [] };'].join('\n');
    expect(approvalPolicyUses(more)).toEqual({
      uses: [ledger, { permission: 'finance.invoice.post', by: "the approval policy ('finance.invoice.post')" }],
      problems: ["packages/kernel/src/approval.ts: a CommandPolicy's permission SOMETHING_UNEXPORTED is neither a string, null, nor a string constant @ludy/kernel exports"],
    });
  });

  it('blanks comments but keeps strings and template literals that hold comment markers', () => {
    const source = ["a = 'x//y'; // gone", 'b = "/*keep*/"; /* gone', "too */ c = `t // ${d /* gone */ + '}'} //t`;"].join('\n');
    const stripped = stripComments(source);
    expect(stripped.split('\n')).toHaveLength(3);
    expect(stripped).toContain("a = 'x//y';");
    expect(stripped).toContain('b = "/*keep*/";');
    expect(stripped).toContain("c = `t // ${d            + '}'} //t`;");
    expect(stripped).not.toContain('gone');
  });
});
