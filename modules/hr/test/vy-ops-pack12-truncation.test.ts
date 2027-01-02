// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Pack #12 (`certificates_and_discipline_compliance_pack`) truncation suppression
// and deliberate `validCount` vs `employeesWithoutValidCert` semantics (#14448).
import { describe, expect, it } from 'vitest';
import type { HrVyOpsCertHorizonBucket } from '@ludy/kernel-contract';
import {
  aggregateCertificatesDisciplinePack,
  draftTasksForPack,
  type HrVyOpsCertAggregateRow,
  type HrVyOpsDiscAggregateRow,
} from '../src/vy-ops-dispatch.ts';

const SUPPRESSED_CELL = {
  suppressed: true,
  recordCount: null,
  employeeCount: null,
} as const;

const AS_OF = '2026-10-15';

function certRow(overrides: Partial<HrVyOpsCertAggregateRow>): HrVyOpsCertAggregateRow {
  return {
    employee_id: 'emp-1',
    category: 'ehs_safety',
    record_kind: 'certificate',
    completion_status: 'completed',
    is_mandatory: true,
    has_evidence_file: false,
    issued_on: '2026-01-01',
    expires_on: '2026-10-25',
    ...overrides,
  };
}

function discRow(overrides: Partial<HrVyOpsDiscAggregateRow>): HrVyOpsDiscAggregateRow {
  return {
    employee_id: 'emp-1',
    discipline_form: 'khien_trach',
    issued_on: '2026-01-01',
    expunged_after_on: '2026-10-01',
    has_hearing_date: true,
    has_hearing_reference: true,
    status: 'active',
    ...overrides,
  };
}

describe('aggregateCertificatesDisciplinePack (#14448)', () => {
  it('keeps status=valid rows (incl. in_progress and future-issued) in validCount when not truncated', () => {
    const pack = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 4,
      erasedCertExcludedCount: 1,
      employeesWithoutValidCertCount: 2,
      certRows: [
        certRow({ employee_id: 'emp-1', expires_on: '2026-10-25' }),
        certRow({ employee_id: 'emp-2', expires_on: '2026-10-30' }),
        certRow({
          employee_id: 'emp-1',
          category: 'training_course',
          record_kind: 'training',
          completion_status: 'in_progress',
          is_mandatory: false,
          has_evidence_file: true,
          expires_on: '2026-10-01',
        }),
        certRow({
          employee_id: 'emp-2',
          category: 'training_course',
          record_kind: 'training',
          completion_status: 'completed',
          is_mandatory: false,
          has_evidence_file: true,
          issued_on: '2026-11-01',
          expires_on: '2026-10-01',
        }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 0,
      discRows: [],
      discTruncated: false,
    });

    expect(pack.truncated).toBe(false);
    expect(pack.certificates.validSuppressed).toBe(false);
    // 2 completed effective certs + 1 in_progress training + 1 future-issued record.
    expect(pack.certificates.validCount).toBe(4);
    expect(pack.certificates.expired).toEqual({
      suppressed: false,
      recordCount: 0,
      employeeCount: 0,
    });
    expect(pack.certificates.expiringWithinHorizon).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.certificates.employeesWithoutValidCert).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.certificates.categories).toHaveLength(2);
    expect(pack.certificates.suppressedCategoryCount).toBe(0);
  });

  it('suppresses validCount, categories, and all row-derived cert cells when certRows exceed certRowCap', () => {
    const pack = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 120,
      erasedCertExcludedCount: 3,
      employeesWithoutValidCertCount: 5,
      certRows: [
        certRow({ employee_id: 'emp-1', expires_on: '2026-10-01' }),
        certRow({ employee_id: 'emp-2', expires_on: '2026-10-01' }),
        certRow({ employee_id: 'emp-1', expires_on: '2026-10-25' }),
        certRow({ employee_id: 'emp-2', expires_on: '2026-10-25' }),
      ],
      certsTruncated: false,
      certRowCap: 3,
      erasedDiscExcludedCount: 1,
      discRows: [
        discRow({ employee_id: 'emp-1' }),
        discRow({ employee_id: 'emp-2' }),
      ],
      discTruncated: false,
    });

    expect(pack.truncated).toBe(true);
    expect(pack.certificates.validSuppressed).toBe(true);
    expect(pack.certificates.validCount).toBeNull();
    expect(pack.certificates.expired).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiredMandatory).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiring30d).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.missingEvidence).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.missingEvidenceMandatory).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.categories).toEqual([]);
    expect(pack.certificates.suppressedCategoryCount).toBe(0);

    // Uncapped SQL COUNT(*) fields remain accurate.
    expect(pack.certificates.activeEmployeeCount).toBe(120);
    expect(pack.certificates.erasedExcludedCount).toBe(3);
    expect(pack.certificates.employeesWithoutValidCert).toEqual({
      suppressed: false,
      recordCount: 5,
      employeeCount: 5,
    });

    // Discipline aggregation remains independent when discTruncated is false.
    expect(pack.discipline.suppressed).toBe(false);
    expect(pack.discipline.active).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
  });

  it('suppresses validCount and row-derived cert cells when certsTruncated is explicitly true', () => {
    const pack = aggregateCertificatesDisciplinePack({
      horizonDays: 60,
      isGlobalPack: true,
      asOf: AS_OF,
      activeEmployeeCount: 10,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 1,
      certRows: [
        certRow({ employee_id: 'emp-1' }),
        certRow({ employee_id: 'emp-2' }),
      ],
      certsTruncated: true,
      erasedDiscExcludedCount: 0,
      discRows: [],
      discTruncated: false,
    });

    expect(pack.truncated).toBe(true);
    expect(pack.certificates.validSuppressed).toBe(true);
    expect(pack.certificates.validCount).toBeNull();
    expect(pack.certificates.expired).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiredMandatory).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiring30d).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.missingEvidence).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.missingEvidenceMandatory).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.categories).toEqual([]);
    expect(pack.certificates.suppressedCategoryCount).toBe(0);
    // k = 1 suppression still applies to uncapped employeesWithoutValidCert.
    expect(pack.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);
  });

  it('keeps certificate totals visible while suppressing row-derived discipline aggregates when only discipline rows are truncated', () => {
    const pack = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 4,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 2,
      certRows: [
        certRow({ employee_id: 'emp-1', expires_on: '2026-10-25' }),
        certRow({ employee_id: 'emp-2', expires_on: '2026-10-25' }),
        certRow({ employee_id: 'emp-1', expires_on: null, has_evidence_file: true }),
        certRow({ employee_id: 'emp-2', expires_on: null, has_evidence_file: true }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 2,
      discRows: [],
      discTruncated: true,
    });

    expect(pack.truncated).toBe(true);
    expect(pack.certificates.validSuppressed).toBe(false);
    expect(pack.certificates.validCount).toBe(4);
    expect(pack.certificates.expiringWithinHorizon).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });

    // Discipline row-derived totals/breakdowns are suppressed instead of reporting false zeroes.
    expect(pack.discipline.suppressed).toBe(true);
    expect(pack.discipline.active).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expungementDueNow).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.missingHearingMetadata).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expunged).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.byForm).toEqual([]);
    expect(pack.discipline.suppressedFormCount).toBe(0);
    // Uncapped SQL COUNT(*) erased exclusion remains accurate.
    expect(pack.discipline.erasedExcludedCount).toBe(2);
  });

  it('suppresses row-derived discipline totals and breakdowns when discRows exceed discRowCap', () => {
    const pack = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 50,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 0,
      certRows: [
        certRow({ employee_id: 'emp-1', expires_on: null, has_evidence_file: true }),
        certRow({ employee_id: 'emp-2', expires_on: null, has_evidence_file: true }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 4,
      discRows: [
        discRow({ employee_id: 'emp-1', status: 'expunged' }),
        discRow({ employee_id: 'emp-2', status: 'expunged' }),
        discRow({ employee_id: 'emp-1', status: 'active', expunged_after_on: '2026-10-01' }),
        discRow({ employee_id: 'emp-2', status: 'active', expunged_after_on: '2026-10-25' }),
      ],
      discTruncated: false,
      discRowCap: 3,
    });

    expect(pack.truncated).toBe(true);
    expect(pack.discipline.suppressed).toBe(true);
    expect(pack.discipline.active).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expungementDueNow).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.missingHearingMetadata).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expunged).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.byForm).toEqual([]);
    expect(pack.discipline.suppressedFormCount).toBe(0);
    expect(pack.discipline.erasedExcludedCount).toBe(4);
    // Certificate aggregation remains unaffected when certsTruncated is false.
    expect(pack.certificates.validSuppressed).toBe(false);
    expect(pack.certificates.validCount).toBe(2);

    // Truncated discipline still emits both Art. 126 expungement and Art. 122 hearing reminders.
    const tasks = draftTasksForPack(pack);
    expect(tasks.find((t) => t.key === 'discipline.expungement_review')).toMatchObject({
      priority: 'high',
      count: 0,
    });
    expect(tasks.find((t) => t.key === 'discipline.hearing_metadata_review')).toMatchObject({
      priority: 'medium',
      count: 0,
    });
  });

  it('applies complementary PDPL suppression on employeesWithoutValidCert when activeEmployeeCount - count === 1', () => {
    const threeEmpOneValid = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 3,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 2,
      certRows: [
        certRow({ employee_id: 'emp-1', expires_on: '2026-12-31', has_evidence_file: true }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 0,
      discRows: [],
      discTruncated: false,
    });

    expect(threeEmpOneValid.certificates.validSuppressed).toBe(true);
    expect(threeEmpOneValid.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);

    // Same complementary suppression still holds when certsTruncated is true.
    const truncatedComplement = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 3,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 2,
      certRows: [],
      certsTruncated: true,
      erasedDiscExcludedCount: 0,
      discRows: [],
      discTruncated: false,
    });
    expect(truncatedComplement.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);

    // Solo active employee with a valid cert (1 - 0 === 1) must also suppress employeesWithoutValidCert.
    const singleActiveEmp = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 1,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 0,
      certRows: [
        certRow({ employee_id: 'emp-1', expires_on: null, has_evidence_file: true }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 0,
      discRows: [],
      discTruncated: false,
    });
    expect(singleActiveEmp.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);
  });

  it('caps suppressedCategoryCount to 1 when validSuppressed hides a single employee across multiple categories', () => {
    const pack = aggregateCertificatesDisciplinePack({
      horizonDays: 30,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 3,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 2,
      certRows: [
        certRow({ employee_id: 'emp-1', category: 'ehs_safety', expires_on: null, has_evidence_file: true }),
        certRow({ employee_id: 'emp-1', category: 'fire_pccc', expires_on: null, has_evidence_file: true }),
        certRow({ employee_id: 'emp-1', category: 'safety_atld', expires_on: null, has_evidence_file: true }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 0,
      discRows: [
        discRow({ employee_id: 'emp-1', discipline_form: 'khien_trach' }),
        discRow({ employee_id: 'emp-1', discipline_form: 'cach_chuc' }),
      ],
      discTruncated: false,
    });

    expect(pack.certificates.validSuppressed).toBe(true);
    expect(pack.certificates.validCount).toBeNull();
    expect(pack.certificates.categories).toEqual([]);
    expect(pack.certificates.suppressedCategoryCount).toBe(1);
    expect(pack.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);
    // Matches discipline single-employee form-count cap.
    expect(pack.discipline.suppressed).toBe(true);
    expect(pack.discipline.byForm).toEqual([]);
    expect(pack.discipline.suppressedFormCount).toBe(1);
    // Non-truncated single-employee PDPL suppression keeps Art. 122 hearing review consolidated.
    const tasks = draftTasksForPack(pack);
    expect(tasks.find((t) => t.key === 'discipline.expungement_review')?.count).toBe(0);
    expect(tasks.find((t) => t.key === 'discipline.hearing_metadata_review')).toBeUndefined();
  });

  it('rejects non-bucket horizonDays values and enforces pairwise (60, 90] delta suppression (#14443)', () => {
    for (const invalidHorizon of [15, 31, 32, 45, 91]) {
      expect(() =>
        aggregateCertificatesDisciplinePack({
          horizonDays: invalidHorizon as HrVyOpsCertHorizonBucket,
          isGlobalPack: false,
          asOf: AS_OF,
          activeEmployeeCount: 5,
          erasedCertExcludedCount: 0,
          employeesWithoutValidCertCount: 0,
          certRows: [],
          certsTruncated: false,
          erasedDiscExcludedCount: 0,
          discRows: [],
          discTruncated: false,
        }),
      ).toThrow(/30, 60 hoặc 90/);
    }

    const pack90 = aggregateCertificatesDisciplinePack({
      horizonDays: 90,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 5,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 0,
      certRows: [
        // 2 employees expiring within 30d (also in 60d and 90d).
        certRow({ employee_id: 'emp-1', expires_on: '2026-10-25', has_evidence_file: true }),
        certRow({ employee_id: 'emp-2', expires_on: '2026-10-26', has_evidence_file: true }),
        // 1 additional employee expiring in (60, 90] -> must suppress 90d expiringWithinHorizon.
        certRow({ employee_id: 'emp-3', expires_on: '2026-12-29', has_evidence_file: true }),
        // 2 safe employees with no expiry so binary/3-way complements stay >= 2.
        certRow({ employee_id: 'emp-4', expires_on: null, has_evidence_file: true }),
        certRow({ employee_id: 'emp-5', expires_on: null, has_evidence_file: true }),
      ],
      certsTruncated: false,
      erasedDiscExcludedCount: 0,
      discRows: [],
      discTruncated: false,
    });

    expect(pack90.horizonDays).toBe(90);
    expect(pack90.certificates.expiring30d).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack90.certificates.expiring60d).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack90.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
  });

  it('suppresses cross-bucket single-employee deltas on discipline expungementUpcoming and byForm across 30/60/90 (#14443)', () => {
    const discRows: HrVyOpsDiscAggregateRow[] = [
      // 2 employees due in (0, 30]
      discRow({ employee_id: 'emp-1', discipline_form: 'khien_trach', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'emp-2', discipline_form: 'khien_trach', expunged_after_on: '2026-10-30' }),
      // 1 employee due in (30, 60] -> delta(30, 60) = 1 -> 60d and 90d must suppress expungementUpcoming & byForm
      discRow({ employee_id: 'emp-3', discipline_form: 'khien_trach', expunged_after_on: '2026-11-29' }),
      // 2 employees well past 90d so complements stay >= 2
      discRow({ employee_id: 'emp-4', discipline_form: 'khien_trach', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'emp-5', discipline_form: 'khien_trach', expunged_after_on: '2027-06-01' }),
    ];
    const run = (horizonDays: 30 | 60 | 90) =>
      aggregateCertificatesDisciplinePack({
        horizonDays,
        isGlobalPack: false,
        asOf: AS_OF,
        activeEmployeeCount: 5,
        erasedCertExcludedCount: 0,
        employeesWithoutValidCertCount: 5,
        certRows: [],
        certsTruncated: false,
        erasedDiscExcludedCount: 0,
        discRows,
        discTruncated: false,
      });

    const p30 = run(30);
    const p60 = run(60);
    const p90 = run(90);

    expect(p30.discipline.expungementUpcoming).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(p30.discipline.byForm[0]?.expungementUpcomingCount).toBe(2);

    expect(p60.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(p60.discipline.byForm[0]?.expungementUpcomingCount).toBeNull();

    expect(p90.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(p90.discipline.byForm[0]?.expungementUpcomingCount).toBeNull();

    // Per-form delta (30 -> 60 = 1 each) even when top-level delta = 2.
    const twoFormRows: HrVyOpsDiscAggregateRow[] = [
      discRow({ employee_id: 'f1-a', discipline_form: 'khien_trach', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'f1-b', discipline_form: 'khien_trach', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'f1-c', discipline_form: 'khien_trach', expunged_after_on: '2026-11-29' }),
      discRow({ employee_id: 'f1-d', discipline_form: 'khien_trach', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'f1-e', discipline_form: 'khien_trach', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'f2-a', discipline_form: 'cach_chuc', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'f2-b', discipline_form: 'cach_chuc', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'f2-c', discipline_form: 'cach_chuc', expunged_after_on: '2026-11-29' }),
      discRow({ employee_id: 'f2-d', discipline_form: 'cach_chuc', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'f2-e', discipline_form: 'cach_chuc', expunged_after_on: '2027-06-01' }),
    ];
    const p60TwoForms = aggregateCertificatesDisciplinePack({
      horizonDays: 60,
      isGlobalPack: false,
      asOf: AS_OF,
      activeEmployeeCount: 10,
      erasedCertExcludedCount: 0,
      employeesWithoutValidCertCount: 10,
      certRows: [],
      certsTruncated: false,
      erasedDiscExcludedCount: 0,
      discRows: twoFormRows,
      discTruncated: false,
    });
    expect(p60TwoForms.discipline.expungementUpcoming).toEqual({
      suppressed: false,
      recordCount: 6,
      employeeCount: 6,
    });
    expect(p60TwoForms.discipline.byForm.every((f) => f.expungementUpcomingCount === null)).toBe(true);
  });

  it('suppresses per-category cross-bucket single-employee deltas even when top-level delta >= 2 (#14443)', () => {
    const certRows: HrVyOpsCertAggregateRow[] = [
      // Category ehs_safety: 2 in 30d, +1 in (30, 60], 2 no-expiry
      certRow({ employee_id: 'c1-a', category: 'ehs_safety', expires_on: '2026-10-25', has_evidence_file: true }),
      certRow({ employee_id: 'c1-b', category: 'ehs_safety', expires_on: '2026-10-25', has_evidence_file: true }),
      certRow({ employee_id: 'c1-c', category: 'ehs_safety', expires_on: '2026-11-29', has_evidence_file: true }),
      certRow({ employee_id: 'c1-d', category: 'ehs_safety', expires_on: null, has_evidence_file: true }),
      certRow({ employee_id: 'c1-e', category: 'ehs_safety', expires_on: null, has_evidence_file: true }),
      // Category fire_pccc: 2 in 30d, +1 in (30, 60], 2 no-expiry
      certRow({ employee_id: 'c2-a', category: 'fire_pccc', expires_on: '2026-10-25', has_evidence_file: true }),
      certRow({ employee_id: 'c2-b', category: 'fire_pccc', expires_on: '2026-10-25', has_evidence_file: true }),
      certRow({ employee_id: 'c2-c', category: 'fire_pccc', expires_on: '2026-11-29', has_evidence_file: true }),
      certRow({ employee_id: 'c2-d', category: 'fire_pccc', expires_on: null, has_evidence_file: true }),
      certRow({ employee_id: 'c2-e', category: 'fire_pccc', expires_on: null, has_evidence_file: true }),
    ];
    const run = (horizonDays: 30 | 60 | 90) =>
      aggregateCertificatesDisciplinePack({
        horizonDays,
        isGlobalPack: false,
        asOf: AS_OF,
        activeEmployeeCount: 10,
        erasedCertExcludedCount: 0,
        employeesWithoutValidCertCount: 0,
        certRows,
        certsTruncated: false,
        erasedDiscExcludedCount: 0,
        discRows: [],
        discTruncated: false,
      });

    const p30 = run(30);
    const p60 = run(60);
    const p90 = run(90);

    expect(p30.certificates.categories).toHaveLength(2);
    expect(p30.certificates.categories.every((c) => c.expiringWithinHorizonCount === 2)).toBe(true);

    // Top-level delta is 2 (4 -> 6), so top-level stays visible while both categories suppress.
    expect(p60.certificates.expiringWithinHorizon).toEqual({
      suppressed: false,
      recordCount: 6,
      employeeCount: 6,
    });
    expect(p60.certificates.categories.every((c) => c.expiringWithinHorizonCount === null)).toBe(true);
    expect(p90.certificates.categories.every((c) => c.expiringWithinHorizonCount === null)).toBe(true);
  });

  it('prevents subtraction recovery when one category/form has delta=1 and a partner has delta=2 at 60d and 90d (#14443)', () => {
    // Certificate categories: A has 2 in 30d + 1 at day 45 + 2 no-expiry (delta=1 -> null);
    // B has 0 in 30d + 2 at day 45 + 2 no-expiry (delta=2 -> partner MUST also be nulled or total suppressed).
    const certRows: HrVyOpsCertAggregateRow[] = [
      certRow({ employee_id: 'ca-1', category: 'ehs_safety', expires_on: '2026-10-25', has_evidence_file: true }),
      certRow({ employee_id: 'ca-2', category: 'ehs_safety', expires_on: '2026-10-25', has_evidence_file: true }),
      certRow({ employee_id: 'ca-3', category: 'ehs_safety', expires_on: '2026-11-29', has_evidence_file: true }),
      certRow({ employee_id: 'ca-4', category: 'ehs_safety', expires_on: null, has_evidence_file: true }),
      certRow({ employee_id: 'ca-5', category: 'ehs_safety', expires_on: null, has_evidence_file: true }),
      certRow({ employee_id: 'cb-1', category: 'fire_pccc', expires_on: '2026-11-29', has_evidence_file: true }),
      certRow({ employee_id: 'cb-2', category: 'fire_pccc', expires_on: '2026-11-29', has_evidence_file: true }),
      certRow({ employee_id: 'cb-3', category: 'fire_pccc', expires_on: null, has_evidence_file: true }),
      certRow({ employee_id: 'cb-4', category: 'fire_pccc', expires_on: null, has_evidence_file: true }),
    ];
    for (const h of [60, 90] as const) {
      const pack = aggregateCertificatesDisciplinePack({
        horizonDays: h,
        isGlobalPack: false,
        asOf: AS_OF,
        activeEmployeeCount: 9,
        erasedCertExcludedCount: 0,
        employeesWithoutValidCertCount: 0,
        certRows,
        certsTruncated: false,
        erasedDiscExcludedCount: 0,
        discRows: [],
        discTruncated: false,
      });
      const catA = pack.certificates.categories.find((c) => c.category === 'ehs_safety');
      const catB = pack.certificates.categories.find((c) => c.category === 'fire_pccc');
      expect(catA?.expiringWithinHorizonCount).toBeNull();
      expect(
        pack.certificates.expiringWithinHorizon.suppressed || catB?.expiringWithinHorizonCount === null,
      ).toBe(true);
    }

    // Discipline forms: khien_trach has 2 in 30d + 1 at day 45 + 2 past 90d (delta=1 -> null);
    // cach_chuc has 0 in 30d + 2 at day 45 + 2 past 90d (delta=2 -> partner MUST also be nulled or total suppressed).
    const discRows: HrVyOpsDiscAggregateRow[] = [
      discRow({ employee_id: 'da-1', discipline_form: 'khien_trach', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'da-2', discipline_form: 'khien_trach', expunged_after_on: '2026-10-30' }),
      discRow({ employee_id: 'da-3', discipline_form: 'khien_trach', expunged_after_on: '2026-11-29' }),
      discRow({ employee_id: 'da-4', discipline_form: 'khien_trach', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'da-5', discipline_form: 'khien_trach', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'db-1', discipline_form: 'cach_chuc', expunged_after_on: '2026-11-29' }),
      discRow({ employee_id: 'db-2', discipline_form: 'cach_chuc', expunged_after_on: '2026-11-29' }),
      discRow({ employee_id: 'db-3', discipline_form: 'cach_chuc', expunged_after_on: '2027-06-01' }),
      discRow({ employee_id: 'db-4', discipline_form: 'cach_chuc', expunged_after_on: '2027-06-01' }),
    ];
    for (const h of [60, 90] as const) {
      const pack = aggregateCertificatesDisciplinePack({
        horizonDays: h,
        isGlobalPack: false,
        asOf: AS_OF,
        activeEmployeeCount: 9,
        erasedCertExcludedCount: 0,
        employeesWithoutValidCertCount: 9,
        certRows: [],
        certsTruncated: false,
        erasedDiscExcludedCount: 0,
        discRows,
        discTruncated: false,
      });
      const formA = pack.discipline.byForm.find((f) => f.form === 'khien_trach');
      const formB = pack.discipline.byForm.find((f) => f.form === 'cach_chuc');
      expect(formA?.expungementUpcomingCount).toBeNull();
      expect(
        pack.discipline.expungementUpcoming.suppressed || formB?.expungementUpcomingCount === null,
      ).toBe(true);
    }
  });
});
