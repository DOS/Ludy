// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Project Meta Fields typed validation and currency-grouped decimal.js rollups (#9476).
import { describe, expect, it } from 'vitest';
import type { ProjectMetaField, ProjectMetaFieldValue } from '@ludy/kernel-contract';
import { pgJsonbOptionsTextBytes, zProjectMetaFieldOptionsArray } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import {
  computeProjectMetaFieldRollups,
  keyHoldsContactPii,
  validateAndNormalizeMetaFieldWrite,
  validateNormalizedMetaOptions,
} from '../src/meta-fields.ts';

const MONEY_FIELD_ID = '01900000-0000-7000-8000-000000000201';
const NUMBER_FIELD_ID = '01900000-0000-7000-8000-000000000202';
const ARCHIVED_MONEY_ID = '01900000-0000-7000-8000-000000000203';
const TEXT_FIELD_ID = '01900000-0000-7000-8000-000000000204';
const DATE_FIELD_ID = '01900000-0000-7000-8000-000000000205';
const SELECT_FIELD_ID = '01900000-0000-7000-8000-000000000206';

const FIELDS: ProjectMetaField[] = [
  {
    id: MONEY_FIELD_ID,
    key: 'gia_tri_hd',
    label: 'Giá trị HĐ',
    fieldType: 'money',
    currencyCode: 'VND',
    optionsJson: null,
    position: 0,
    archivedAt: null,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  },
  {
    id: NUMBER_FIELD_ID,
    key: 'so_dot_tt',
    label: 'Số đợt thanh toán',
    fieldType: 'number',
    currencyCode: null,
    optionsJson: null,
    position: 1,
    archivedAt: null,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  },
  {
    id: ARCHIVED_MONEY_ID,
    key: 'old_money',
    label: 'Old Money',
    fieldType: 'money',
    currencyCode: 'VND',
    optionsJson: null,
    position: 2,
    archivedAt: '2027-01-02T00:00:00.000Z',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  },
];

describe('project meta fields unit checks (#9476)', () => {
  it('validates and normalizes typed meta field writes without losing decimal precision', () => {
    expect(
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'money', currencyCode: 'VND', optionsJson: null },
        { valueMoney: '150000000.2500' },
      ),
    ).toEqual({
      valueText: null,
      valueNumber: null,
      valueMoney: '150000000.25',
      valueCurrency: 'VND',
      valueDate: null,
      valueOption: null,
    });

    expect(
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'number', currencyCode: null, optionsJson: null },
        { valueNumber: '3.1415' },
      ),
    ).toEqual({
      valueText: null,
      valueNumber: '3.1415',
      valueMoney: null,
      valueCurrency: null,
      valueDate: null,
      valueOption: null,
    });

    expect(
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'text', currencyCode: null, optionsJson: null },
        { valueText: '   ' },
      ),
    ).toBeNull();

    expect(() =>
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'date', currencyCode: null, optionsJson: null },
        { valueDate: '2027-02-29' },
      ),
    ).toThrow();

    expect(() =>
      validateAndNormalizeMetaFieldWrite(
        {
          fieldType: 'select',
          currencyCode: null,
          optionsJson: [{ key: 'vip', label: 'VIP', colorToken: 'success' }],
        },
        { valueOption: 'unknown_key' },
      ),
    ).toThrow();

    expect(() =>
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'money', currencyCode: 'VND', optionsJson: null },
        { valueNumber: '100' },
      ),
    ).toThrow();

    expect(() =>
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'money', currencyCode: 'VND', optionsJson: null },
        { valueCurrency: 'USD' },
      ),
    ).toThrow();

    expect(
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'money', currencyCode: 'VND', optionsJson: null },
        { valueMoney: null, valueCurrency: null },
      ),
    ).toBeNull();

    // 30 options whose compact JSON is <= 8192 bytes (~8101) but PostgreSQL jsonb::text exceeds 8192 (~8280).
    const denseOptions = Array.from({ length: 30 }, (_, idx) => ({
      key: `opt_${String(idx).padStart(2, '0')}_${'k'.repeat(33)}`,
      label: 'ệ'.repeat(60),
      colorToken: 'label-orange' as const,
    }));
    expect(new TextEncoder().encode(JSON.stringify(denseOptions)).length).toBeLessThanOrEqual(8192);
    expect(pgJsonbOptionsTextBytes(denseOptions)).toBeGreaterThan(8192);
    expect(zProjectMetaFieldOptionsArray.safeParse(denseOptions).success).toBe(false);

    expect(
      validateAndNormalizeMetaFieldWrite(
        { fieldType: 'text', currencyCode: null, optionsJson: null },
        { valueText: 'Công ty ABC' },
      )?.valueText,
    ).toBe('Công ty ABC');
    expect(TEXT_FIELD_ID).toBeTruthy();
    expect(DATE_FIELD_ID).toBeTruthy();
    expect(SELECT_FIELD_ID).toBeTruthy();
  });

  it('computes exact currency-grouped decimal.js rollups and never mixes currencies or counts archived fields', () => {
    const val = (projectField: ProjectMetaField, overrides: Partial<ProjectMetaFieldValue>): ProjectMetaFieldValue => ({
      fieldId: projectField.id,
      key: projectField.key,
      label: projectField.label,
      fieldType: projectField.fieldType,
      valueText: null,
      valueNumber: null,
      valueMoney: null,
      valueCurrency: null,
      valueDate: null,
      valueOption: null,
      ...overrides,
    });

    const valuesByProject = new Map<string, ProjectMetaFieldValue[]>([
      [
        'p1',
        [
          val(FIELDS[0]!, { valueMoney: '10000000.1', valueCurrency: 'VND' }),
          val(FIELDS[1]!, { valueNumber: '10' }),
          val(FIELDS[2]!, { valueMoney: '999999', valueCurrency: 'VND' }),
        ],
      ],
      [
        'p2',
        [
          val(FIELDS[0]!, { valueMoney: '20000000.2', valueCurrency: 'VND' }),
          val(FIELDS[1]!, { valueNumber: '0' }),
        ],
      ],
      [
        'p3',
        [
          val(FIELDS[0]!, { valueMoney: '1250.5', valueCurrency: 'USD' }),
          val(FIELDS[1]!, { valueNumber: '0' }),
        ],
      ],
    ]);

    const rollups = computeProjectMetaFieldRollups(FIELDS, valuesByProject);
    expect(rollups).toEqual([
      {
        fieldId: MONEY_FIELD_ID,
        key: 'gia_tri_hd',
        label: 'Giá trị HĐ',
        fieldType: 'money',
        currencyCode: 'VND',
        totalsByCurrency: [
          {
            currencyCode: 'VND',
            count: 2,
            sum: '30000000.3',
            avg: '15000000.15',
          },
          {
            currencyCode: 'USD',
            count: 1,
            sum: '1250.5',
            avg: '1250.5',
          },
        ],
      },
      {
        fieldId: NUMBER_FIELD_ID,
        key: 'so_dot_tt',
        label: 'Số đợt thanh toán',
        fieldType: 'number',
        currencyCode: null,
        totalsByCurrency: [
          {
            currencyCode: null,
            count: 3,
            sum: '10',
            avg: '3.3333',
          },
        ],
      },
    ]);
  });

  it('rejects option keys containing contact PII with META_FIELD_VALUE_INVALID and allows clean keys (#9523)', () => {
    const captureValidationError = (fn: () => unknown): DomainError => {
      try {
        fn();
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        return err as DomainError;
      }
      throw new Error('Expected validateNormalizedMetaOptions to throw DomainError');
    };

    const piiKeys = [
      'tel_0912345678',
      '  TEL_0912345678  ',
      'tel-0912345678',
      'hotline-19001234',
      'user_12345678',
      'user-12345678',
      '0912345678',
      '84912345678',
      '0912_345_678',
      '0912-345-678',
      'zalo-090-123-456',
      'alice@pdpl.test',
      'https://evil.example/path',
      'evil.example',
    ];

    for (const badKey of piiKeys) {
      expect(keyHoldsContactPii(badKey), badKey).toBe(true);
      const err = captureValidationError(() =>
        validateNormalizedMetaOptions([
          { key: 'nhap', label: 'Nháp', colorToken: 'neutral' },
          { key: badKey, label: 'Lựa chọn', colorToken: 'neutral' },
        ]),
      );
      expect(err).toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
    }

    const cleanOptions = validateNormalizedMetaOptions([
      { key: '  Da_Ky ', label: ' Đã ký ', colorToken: 'success' },
      { key: 'phase-2', label: 'Giai đoạn 2', colorToken: 'neutral' },
      { key: '2026-2027', label: 'Năm 2026-2027', colorToken: 'primary' },
      { key: '2026-01-15', label: 'Mốc 2026-01-15', colorToken: 'neutral' },
      // Clean option key with PII in label stays allowed so PDPL find/erase can redact labels.
      { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
    ]);
    expect(cleanOptions).toEqual([
      { key: 'da_ky', label: 'Đã ký', colorToken: 'success' },
      { key: 'phase-2', label: 'Giai đoạn 2', colorToken: 'neutral' },
      { key: '2026-2027', label: 'Năm 2026-2027', colorToken: 'primary' },
      { key: '2026-01-15', label: 'Mốc 2026-01-15', colorToken: 'neutral' },
      { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
    ]);

    const denseOptions = Array.from({ length: 30 }, (_, idx) => ({
      key: `opt_${String(idx).padStart(2, '0')}_${'k'.repeat(33)}`,
      label: 'ệ'.repeat(60),
      colorToken: 'label-orange' as const,
    }));
    const byteErr = captureValidationError(() => validateNormalizedMetaOptions(denseOptions));
    expect(byteErr).toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
  });
});
