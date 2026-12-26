// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vietnam Signer Trust Upgrade (#11873):
// - Purpose-bound visible diagonal watermark on KYC/CCCD/DKKD image attachments in the Audit Dossier PDF
// - Deterministic JPEG/PNG image decoding & PDF 1.7 embedding ($0 self-host, 100% AI-off)
// - Contract-field CCCD/MST/company-name consistency checks & confidential hr_contract/meeting_minutes AI exclusion
import { deflateSync } from 'node:zlib';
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
import type { CommandContext } from '@ludy/kernel-runtime';
import {
  buildWatermarkedKycAuditPdf,
  decodePngToRgb,
  formatKycWatermarkText,
  normalizeKycContractRef,
  parseJpegHeader,
} from '../src/audit-watermark.ts';
import {
  evaluateDeterministicKycAttachment,
  extractContractKycExpectations,
  isConfidentialAiExcludedSourceKind,
  signKycProposeAi,
} from '../src/kyc.ts';
import { crc32 } from '../src/png.ts';

const VALID_SHA = 'a'.repeat(64);
const ORG_ID = '01900000-0000-7000-8000-000000000c10';
const USER_ID = '01900000-0000-7000-8000-000000000c11';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000c21';
const FIELD_ID = '01900000-0000-7000-8000-000000000c22';
const FILE_ID = '01900000-0000-7000-8000-000000000c23';
const SIGNER_ID = '01900000-0000-7000-8000-000000000c24';

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body, 0, body.length), 0);
  return Buffer.concat([len, body, crcBuf]);
}

function makeTestPng(width: number, height: number): Uint8Array {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 4] = 0x20;
      row[1 + x * 4 + 1] = 0x60;
      row[1 + x * 4 + 2] = 0xb0;
      row[1 + x * 4 + 3] = 0xff;
    }
    rawRows.push(row);
  }
  const idat = deflateSync(Buffer.concat(rawRows));
  return new Uint8Array(
    Buffer.concat([
      sig,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', idat),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

function makeTestJpeg(width: number, height: number): Uint8Array {
  // Minimal valid JPEG SOI + SOF0 + EOI frame header for deterministic PDF DCTDecode embedding tests.
  return Uint8Array.of(
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x10, // APP0 len=16
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, // SOF0 len=17
    0x08, // 8-bit precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, // 3 components (RGB)
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
    0xff, 0xd9, // EOI
  );
}

describe('KYC Audit PDF watermark helpers (#11873)', () => {
  it('formats Vietnamese and English purpose-bound watermark text in Asia/Ho_Chi_Minh timezone', () => {
    expect(
      formatKycWatermarkText({
        contractRef: '#CS-AB12-CD34',
        dateIso: '2026-12-22T18:30:00.000Z',
        locale: 'vi',
      }),
    ).toBe('Chỉ dùng cho hợp đồng #CS-AB12-CD34 trên Ludy - 23/12/2026');

    expect(
      formatKycWatermarkText({
        contractRef: 'CS-AB12-CD34',
        dateIso: '2026-12-22T18:30:00.000Z',
        locale: 'en',
      }),
    ).toBe('For contract #CS-AB12-CD34 on Ludy only - 2026-12-23');

    expect(normalizeKycContractRef(null, ENVELOPE_ID)).toBe(ENVELOPE_ID.slice(0, 8).toUpperCase());
  });

  it('decodes valid PNG and JPEG headers and rejects malformed buffers cleanly', () => {
    const png = makeTestPng(8, 6);
    const decodedPng = decodePngToRgb(png);
    expect(decodedPng).not.toBeNull();
    expect(decodedPng?.width).toBe(8);
    expect(decodedPng?.height).toBe(6);
    expect(decodedPng?.data.byteLength).toBe(8 * 6 * 3);
    expect(decodePngToRgb(Uint8Array.of(1, 2, 3, 4))).toBeNull();

    const jpeg = makeTestJpeg(320, 200);
    expect(parseJpegHeader(jpeg)).toEqual({
      width: 320,
      height: 200,
      colorSpace: 'DeviceRGB',
    });
    expect(parseJpegHeader(Uint8Array.of(0xff, 0xd8, 0x00))).toBeNull();
  });

  it('builds a deterministic watermarked Audit Dossier PDF embedding PNG and JPEG KYC attachments with AI off', () => {
    const input = {
      envelopeId: ENVELOPE_ID,
      envelopeTitle: 'Hợp đồng cung cấp dịch vụ phần mềm',
      certificateCode: 'CS-1187-TRUST',
      signingDateIso: '2026-12-22T09:15:00.000Z',
      locale: 'vi' as const,
      attachments: [
        {
          filename: 'cccd-mat-truoc.png',
          contentType: 'image/png',
          sha256: VALID_SHA,
          fieldLabel: 'Ảnh CCCD mặt trước',
          signerName: 'Nguyễn Văn An',
          bytes: makeTestPng(16, 12),
        },
        {
          filename: 'giay-dkkd.jpg',
          contentType: 'image/jpeg',
          sha256: 'b'.repeat(64),
          fieldLabel: 'Giấy chứng nhận ĐKKD',
          signerName: 'Nguyễn Văn An',
          bytes: makeTestJpeg(400, 260),
        },
      ],
    };

    const pdfA = buildWatermarkedKycAuditPdf(input);
    const pdfB = buildWatermarkedKycAuditPdf(input);

    // 100% deterministic byte-for-byte output with zero external APIs or AI calls.
    expect(Buffer.compare(Buffer.from(pdfA), Buffer.from(pdfB))).toBe(0);

    const text = Buffer.from(pdfA).toString('latin1');
    expect(text.startsWith('%PDF-1.7\n')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/Type /XObject /Subtype /Image /Width 16 /Height 12');
    expect(text).toContain('/Type /XObject /Subtype /Image /Width 400 /Height 260');
    expect(text).toContain('/Filter /DCTDecode');
    expect(text).toContain('/Type /ExtGState /ca 0.36 /CA 0.36');
    expect(text).toContain('/ToUnicode');
    expect(text).toContain('/Count 2');
  });

  it('falls back cleanly when an image attachment is corrupt without throwing', () => {
    const pdf = buildWatermarkedKycAuditPdf({
      envelopeId: ENVELOPE_ID,
      envelopeTitle: 'Hợp đồng dịch vụ',
      certificateCode: 'CS-FALL-BACK',
      signingDateIso: '2026-12-22T09:15:00.000Z',
      locale: 'en',
      attachments: [
        {
          filename: 'corrupt.png',
          contentType: 'image/png',
          sha256: VALID_SHA,
          fieldLabel: 'ID Photo',
          signerName: 'Tran Minh',
          bytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00),
        },
      ],
    });
    const text = Buffer.from(pdf).toString('latin1');
    expect(text.startsWith('%PDF-1.7\n')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/Type /ExtGState');
  });
});

describe('Contract-field KYC consistency check & confidential AI exclusion (#11873)', () => {
  it('extracts MST, CCCD, and company name from signer-scoped contract fields without misclassifying party B metadata or truncating 12/13-digit numbers', () => {
    const extracted = extractContractKycExpectations(
      [
        { signerId: 'signer-a', fieldKey: 'party_a_mst', label: 'Mã số thuế bên A', valueText: '0109999999' },
        { signerId: 'signer-a', fieldKey: 'party_a_cccd', label: 'Số CCCD bên A', valueText: '001099000001' },
        { signerId: 'signer-b', fieldKey: 'party_b_rep', label: 'Họ tên & chức vụ Bên B', valueText: 'Nguyễn Văn An, Giám đốc' },
        { signerId: 'signer-b', fieldKey: 'party_b_addr', label: 'Địa chỉ bên B', valueText: '123 Lê Lợi, Quận 1' },
        { signerId: 'signer-b', fieldKey: 'party_b_mst', label: 'Mã số thuế bên B', valueText: '0312345678001' },
        { signerId: 'signer-b', fieldKey: 'party_b_company', label: 'Tên công ty bên B', valueText: 'Công ty TNHH Minh Anh' },
        { signerId: 'signer-b', fieldKey: 'signer_cccd', label: 'Số CCCD', valueText: '079099123456' },
      ],
      'signer-b',
    );
    expect(extracted).toEqual({
      taxCode: '0312345678-001',
      nationalId: '079099123456',
      companyName: 'Công ty TNHH Minh Anh',
    });

    // A 12-digit personal ID inside an MST field must not be truncated into a 10-digit MST.
    const twelveDigitInMst = extractContractKycExpectations([
      { fieldKey: 'mst', label: 'MST', valueText: '079099123456' },
    ]);
    expect(twelveDigitInMst.taxCode).toBeNull();

    // Never borrow signer A's CCCD/MST/company name when evaluating signer B's attachment.
    const otherSignerOnly = extractContractKycExpectations(
      [
        { signerId: 'signer-a', fieldKey: 'party_a_mst', label: 'Mã số thuế', valueText: '0109999999' },
        { signerId: 'signer-a', fieldKey: 'party_a_cccd', label: 'Số CCCD', valueText: '001099000001' },
        { signerId: 'signer-a', fieldKey: 'party_a_company', label: 'Tên công ty', valueText: 'Công ty A' },
      ],
      'signer-b',
    );
    expect(otherSignerOnly).toEqual({
      taxCode: null,
      nationalId: null,
      companyName: null,
    });

    // When one signer owns conflicting MST or CCCD values, return null rather than picking arbitrarily.
    const ambiguous = extractContractKycExpectations(
      [
        { signerId: 'signer-b', fieldKey: 'mst_1', label: 'MST bên A', valueText: '0101111111' },
        { signerId: 'signer-b', fieldKey: 'mst_2', label: 'MST bên B', valueText: '0312222222' },
        { signerId: 'signer-b', fieldKey: 'cccd_1', label: 'Số CCCD', valueText: '079099111111' },
        { signerId: 'signer-b', fieldKey: 'cccd_2', label: 'CCCD bảo lãnh', valueText: '079099222222' },
      ],
      'signer-b',
    );
    expect(ambiguous).toEqual({
      taxCode: null,
      nationalId: null,
      companyName: null,
    });
  });

  it('flags CCCD mismatch against contract field using masked last-4 digits in findings', () => {
    const mismatch = evaluateDeterministicKycAttachment({
      fieldLabel: 'Ảnh CCCD',
      filename: 'cccd.png',
      mimeType: 'image/png',
      sizeBytes: 24_000,
      attachmentSha256: VALID_SHA,
      storedFileSha256: VALID_SHA,
      signerName: 'Nguyễn Văn An',
      obligationCounterpartyName: 'Công ty TNHH Minh Anh',
      expectedNationalId: '079099123456',
      idQrOrText: '079099999999||NGUYEN VAN AN|01011990|Nam|TP HCM|01012022',
      inspectState: 'image_metadata_only',
    });

    expect(mismatch.status).toBe('mismatch');
    const cccdCheck = mismatch.findings.deterministicChecks.find((c) => c.category === 'national_id');
    expect(cccdCheck).toMatchObject({
      category: 'national_id',
      status: 'mismatch',
      extractedValue: '********9999',
      expectedValue: '********3456',
    });

    const match = evaluateDeterministicKycAttachment({
      fieldLabel: 'Ảnh CCCD',
      filename: 'cccd.png',
      mimeType: 'image/png',
      sizeBytes: 24_000,
      attachmentSha256: VALID_SHA,
      storedFileSha256: VALID_SHA,
      signerName: 'Nguyễn Văn An',
      obligationCounterpartyName: 'Công ty TNHH Minh Anh',
      expectedNationalId: '079099123456',
      idQrOrText: '079099123456||NGUYEN VAN AN|01011990|Nam|TP HCM|01012022',
      inspectState: 'image_metadata_only',
    });

    const matchedCccd = match.findings.deterministicChecks.find((c) => c.category === 'national_id');
    expect(matchedCccd).toMatchObject({
      category: 'national_id',
      status: 'matched',
      extractedValue: '********3456',
      expectedValue: '********3456',
    });

    // A DKKD listing a different legal representative's CCCD should flag needs_review, not a false mismatch.
    const dkkdOtherCccd = evaluateDeterministicKycAttachment({
      fieldLabel: 'Giấy ĐKKD',
      filename: 'dkkd.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12_000,
      attachmentSha256: VALID_SHA,
      storedFileSha256: VALID_SHA,
      signerName: 'Nguyễn Văn An',
      obligationCounterpartyName: 'Công ty TNHH Minh Anh',
      expectedTaxCode: '0312345678',
      expectedNationalId: '079099123456',
      inspectState: 'inspected',
      pages: [
        {
          page: 1,
          text: [
            'GIẤY CHỨNG NHẬN ĐĂNG KÝ DOANH NGHIỆP',
            'Tên công ty: Công ty TNHH Minh Anh',
            'MST: 0312345678',
            'Người đại diện: Nguyễn Văn An',
            'CCCD người đại diện khác: 001088000111',
          ].join('\n'),
        },
      ],
    });
    expect(dkkdOtherCccd.status).toBe('matched');
    expect(dkkdOtherCccd.findings.deterministicChecks.find((c) => c.category === 'national_id')?.status).toBe('needs_review');
  });

  it.each(['hr_contract', 'meeting_minutes'] as const)(
    'refuses sign.kyc.propose_ai on confidential %s envelopes with SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN (403)',
    async (sourceKind) => {
      expect(isConfidentialAiExcludedSourceKind(sourceKind)).toBe(true);
      expect(isConfidentialAiExcludedSourceKind('standalone')).toBe(false);

      const conn: DatabaseConnection = {
        executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
          const text = compiled.sql;
          let rows: Array<Record<string, unknown>> = [];
          if (text.includes('can_read_sign_file') || text.includes('can_access_meeting_minutes_envelope')) {
            rows = [{ allowed: true }];
          } else if (text.includes('"ludy_sign"."envelope_obligation"')) {
            rows = [];
          } else if (text.includes('"ludy_sign"."envelope"')) {
            rows = [
              {
                id: ENVELOPE_ID,
                title: 'Confidential doc',
                status: 'sent',
                source_kind: sourceKind,
                source_id: sourceKind === 'meeting_minutes' ? '01900000-0000-7000-8000-000000000c29' : null,
                created_by: USER_ID,
                retained_org_visible: null,
                retained_reader_ids: null,
              },
            ];
          } else if (text.includes('"ludy_sign"."field"') && text.includes('attachment_file_id')) {
            rows = [
              {
                id: FIELD_ID,
                envelope_id: ENVELOPE_ID,
                signer_id: SIGNER_ID,
                field_type: 'attachment',
                label: 'CCCD',
                attachment_file_id: FILE_ID,
                attachment_filename: 'cccd.png',
                attachment_content_type: 'image/png',
                attachment_size_bytes: 1024,
                attachment_sha256: VALID_SHA,
                filled_at: new Date(),
              },
            ];
          } else if (text.includes('"ludy_kernel"."file"')) {
            rows = [
              {
                id: FILE_ID,
                storage_key: 'org/file.png',
                generation: '1',
                sha256: VALID_SHA,
                content_type: 'image/png',
                size_bytes: '1024',
                source: 'sign_attachment',
              },
            ];
          } else if (text.includes('"ludy_sign"."signer"')) {
            rows = [{ id: SIGNER_ID, name: 'Nguyen Van A', email: 'a@example.com', role_label: 'Employee' }];
          } else if (text.includes('"ludy_sign"."kyc_check"')) {
            rows = [];
          }
          return { rows } as QueryResult<R>;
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
      const ctx = {
        trx: db as unknown as Transaction<Database>,
        orgId: ORG_ID,
        actor: { type: 'user', userId: USER_ID, aal: 'aal1', sessionId: 'sess-11873' },
        role: 'owner' as MemberRole,
        now: new Date(),
        audit: () => {},
        emit: async () => {},
      } as unknown as CommandContext;

      await expect(
        signKycProposeAi.handler(ctx, {
          envelopeId: ENVELOPE_ID,
          fieldId: FIELD_ID,
          promptVersion: 'v1',
          extractedPages: [],
          proposal: {
            suggestedStatus: 'needs_review',
            summaryNote: 'Test',
            findings: [],
            proposedByAi: true,
          },
        }),
      ).rejects.toMatchObject({
        code: 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN',
        status: 403,
      });
    },
  );
});
