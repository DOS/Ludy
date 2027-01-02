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
});
