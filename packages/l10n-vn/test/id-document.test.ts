// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { extractVietnameseIdDocumentFields } from '../src/index.ts';

describe('extractVietnameseIdDocumentFields', () => {
  it('parses standard CCCD QR pipe payload', () => {
    const parsed = extractVietnameseIdDocumentFields(
      '079095000001|023000001|Nguyễn Văn An|15081995|Nam|12 Đường Lê Lợi, Phường Bến Nghé, Quận 1, TP.HCM|10052021',
    );
    expect(parsed).toEqual({
      documentKind: 'cccd',
      displayName: 'Nguyễn Văn An',
      idNumber: '079095000001',
      birthDate: '1995-08-15',
      address: '12 Đường Lê Lợi, Phường Bến Nghé, Quận 1, TP.HCM',
      socialInsuranceNo: null,
    });
  });

  it('parses printed CCCD Vietnamese and English labels across lines', () => {
    const text = [
      'CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM',
      'CĂN CƯỚC CÔNG DÂN / Citizen Identity Card',
      'Số / No.: 001200123456',
      'Họ và tên / Full name:',
      'Trần Thị Bình',
      'Ngày sinh / Date of birth: 03/02/2000',
      'Nơi thường trú / Place of residence: Số 5 Nguyễn Trãi',
      'Thanh Xuân, Hà Nội',
      'Có giá trị đến: 03/02/2040',
    ].join('\n');

    const parsed = extractVietnameseIdDocumentFields(text);
    expect(parsed).toEqual({
      documentKind: 'cccd',
      displayName: 'Trần Thị Bình',
      idNumber: '001200123456',
      birthDate: '2000-02-03',
      address: 'Số 5 Nguyễn Trãi, Thanh Xuân, Hà Nội',
      socialInsuranceNo: null,
    });
  });

  it('parses BHXH card text and extracts 10-digit social insurance code', () => {
    const text = [
      'BẢO HIỂM XÃ HỘI VIỆT NAM',
      'Mã số BHXH: 7900000001',
      'Họ và tên: Lê Minh Châu',
      'Ngày sinh: 20-11-1992',
      'Số CCCD: 079092000002',
    ].join('\n');

    const parsed = extractVietnameseIdDocumentFields(text);
    expect(parsed).toEqual({
      documentKind: 'bhxh',
      displayName: 'Lê Minh Châu',
      idNumber: '079092000002',
      birthDate: '1992-11-20',
      address: null,
      socialInsuranceNo: '7900000001',
    });
  });

  it('normalizes NFD Vietnamese text to NFC and accepts birth years in 1900..currentYear', () => {
    const nfdText = [
      'CĂN CƯỚC CÔNG DÂN',
      'Số: 079005000008',
      'Họ và tên: Nguyễn Thị Hoa',
      'Ngày sinh: 01/05/1919',
    ]
      .join('\n')
      .normalize('NFD');

    const parsed = extractVietnameseIdDocumentFields(nfdText);
    expect(parsed.documentKind).toBe('cccd');
    expect(parsed.displayName).toBe('Nguyễn Thị Hoa'.normalize('NFC'));
    expect(parsed.birthDate).toBe('1919-05-01');
  });

  it('parses inline space-joined BHXH and CCCD labels without newlines', () => {
    const inline =
      'BAO HIEM XA HOI VIET NAM Ma so BHXH: 7900000001 Ho va ten: Tran Minh Duc Ngay sinh: 10/04/1991 So CCCD: 001091000003';
    expect(extractVietnameseIdDocumentFields(inline)).toEqual({
      documentKind: 'bhxh',
      displayName: 'Tran Minh Duc',
      idNumber: '001091000003',
      birthDate: '1991-04-10',
      address: null,
      socialInsuranceNo: '7900000001',
    });
  });

  it('returns empty unknown result for noise or empty text without throwing', () => {
    expect(extractVietnameseIdDocumentFields('   \n  \x00 ')).toEqual({
      documentKind: 'unknown',
      displayName: null,
      idNumber: null,
      birthDate: null,
      address: null,
      socialInsuranceNo: null,
    });
  });
});
