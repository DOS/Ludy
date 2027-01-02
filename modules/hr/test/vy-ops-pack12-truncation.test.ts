// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Pack #12 (`certificates_and_discipline_compliance_pack`) truncation suppression
// and deliberate `validCount` vs `employeesWithoutValidCert` semantics (#14448).
import { describe, expect, it } from 'vitest';
import {
  aggregateCertificatesDisciplinePack,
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

  it('keeps certificate totals visible when only discipline rows are truncated', () => {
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
      erasedDiscExcludedCount: 0,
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
  });
});
