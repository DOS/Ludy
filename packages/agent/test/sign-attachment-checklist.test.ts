// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Slice 23 (#7785): deterministic attachment checklist completeness check,
// Vy output security guards, and AI-off / metered execution.
import { describe, expect, it } from 'vitest';
import {
  SignAiReader,
  checkSignAttachmentChecklistOutput,
  evaluateAttachmentChecklistDeterministic,
  generateSignAttachmentChecklistCheck,
  type SignAttachmentChecklistRequest,
} from '../src/sign-ai.ts';

const STUB_CONFIG = { baseURL: 'http://localhost:9999/v1', apiKey: 'test-key', model: 'test-model' };

const BASE_SLOTS: SignAttachmentChecklistRequest['slots'] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    label: 'CCCD mặt trước',
    required: true,
    signerId: '00000000-0000-4000-8000-000000000101',
    signerName: 'Nguyen Van A',
    signerRoleLabel: 'Bên B',
    signerStatus: 'viewed',
    attachmentFileId: '00000000-0000-4000-8000-000000000201',
    attachmentFilename: 'cccd-mat-truoc.jpg',
    attachmentContentType: 'image/jpeg',
    attachmentSizeBytes: 32_000,
    attachmentSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    kycStatus: 'matched',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    label: 'CCCD mặt sau',
    required: true,
    signerId: '00000000-0000-4000-8000-000000000101',
    signerName: 'Nguyen Van A',
    signerRoleLabel: 'Bên B',
    signerStatus: 'viewed',
    attachmentFileId: null,
    attachmentFilename: null,
    attachmentContentType: null,
    attachmentSizeBytes: null,
    attachmentSha256: null,
    kycStatus: null,
  },
];

describe('evaluateAttachmentChecklistDeterministic (#7785)', () => {
  it('flags missing required attachments and composes a copyable Vietnamese request message', () => {
    const res = evaluateAttachmentChecklistDeterministic({
      envelopeTitle: 'Hợp đồng dịch vụ',
      slots: BASE_SLOTS,
      language: 'vi',
    });
    expect(res.ready).toBe(false);
    expect(res.totalSlots).toBe(2);
    expect(res.requiredSlots).toBe(2);
    expect(res.uploadedRequiredSlots).toBe(1);
    expect(res.missingRequiredCount).toBe(1);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.code).toBe('MISSING_REQUIRED');
    expect(res.findings[0]!.severity).toBe('blocker');
    expect(res.requestMessage).toContain('CCCD mặt sau');
  });

  it('flags duplicate SHA-256 across two slots, tiny files, label/filename mismatch, and KYC mismatch', () => {
    const dupSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const res = evaluateAttachmentChecklistDeterministic({
      envelopeTitle: 'Hợp đồng B2B',
      language: 'vi',
      slots: [
        {
          ...BASE_SLOTS[0]!,
          id: '00000000-0000-4000-8000-000000000011',
          label: 'CCCD mặt trước',
          attachmentFilename: 'cccd_mat_sau.jpg',
          attachmentSizeBytes: 512,
          attachmentSha256: dupSha,
          kycStatus: 'mismatch',
        },
        {
          ...BASE_SLOTS[0]!,
          id: '00000000-0000-4000-8000-000000000012',
          label: 'CCCD mặt sau',
          attachmentFilename: 'cccd_mat_sau.jpg',
          attachmentSizeBytes: 40_000,
          attachmentSha256: dupSha,
          kycStatus: null,
        },
      ],
    });
    const codes = res.findings.map((f) => f.code);
    expect(codes).toContain('SUSPICIOUS_TINY_FILE');
    expect(codes).toContain('LABEL_FILENAME_MISMATCH');
    expect(codes).toContain('KYC_MISMATCH');
    expect(codes).toContain('DUPLICATE_SHA256');
    expect(res.ready).toBe(false);
  });

  it('returns ready=true and null requestMessage when all slots are cleanly uploaded', () => {
    const res = evaluateAttachmentChecklistDeterministic({
      envelopeTitle: 'Service Agreement',
      language: 'en',
      slots: [
        BASE_SLOTS[0]!,
        {
          ...BASE_SLOTS[0]!,
          id: '00000000-0000-4000-8000-000000000002',
          label: 'National ID (back)',
          attachmentFilename: 'id-back.jpg',
          attachmentSha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        },
      ],
    });
    expect(res.ready).toBe(true);
    expect(res.findings).toHaveLength(0);
    expect(res.requestMessage).toBeNull();
  });
});

describe('checkSignAttachmentChecklistOutput & generateSignAttachmentChecklistCheck (#7785)', () => {
  const req: SignAttachmentChecklistRequest = {
    envelopeTitle: 'Hợp đồng dịch vụ',
    slots: BASE_SLOTS,
    language: 'vi',
  };
  const det = evaluateAttachmentChecklistDeterministic(req);

  it('refuses URLs, emails, autonomous send claims, and assistant terms in Vy output', () => {
    expect(
      checkSignAttachmentChecklistOutput(req, det, {
        summaryText: 'Xem chi tiết tại https://evil.example.com để bổ sung.',
        requestMessage: null,
      }).kind,
    ).toBe('none');

    expect(
      checkSignAttachmentChecklistOutput(req, det, {
        summaryText: 'Tôi là trợ lý AI của bạn và đã tự động gửi email nhắc người ký.',
        requestMessage: null,
      }).kind,
    ).toBe('none');

    // Stealth control characters in raw summaryText or requestMessage must be refused before stripping.
    expect(
      checkSignAttachmentChecklistOutput(req, det, {
        summaryText: 'Hồ sơ còn thiếu CCCD\u200B mặt sau.',
        requestMessage: null,
      }),
    ).toMatchObject({ kind: 'none', code: 'REFUSED' });

    expect(
      checkSignAttachmentChecklistOutput(req, det, {
        summaryText: 'Hồ sơ còn thiếu CCCD mặt sau.',
        requestMessage: 'Vui lòng bổ sung\u202E CCCD mặt sau.',
      }),
    ).toMatchObject({ kind: 'none', code: 'REFUSED' });
  });

  it('works 100% deterministically when AI is off and uses Vy output when clean', async () => {
    const offRes = await generateSignAttachmentChecklistCheck(null, req);
    expect(offRes.ai).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.proposedByAi).toBe(false);
    expect(offRes.deterministic.missingRequiredCount).toBe(1);

    const reader = new SignAiReader(STUB_CONFIG, {
      attachmentChecklistCheck: async () => ({
        output: {
          summaryText: 'Hồ sơ hiện mới tải 1/2 giấy tờ bắt buộc, còn thiếu CCCD mặt sau.',
          requestMessage: 'Chào anh/chị, vui lòng tải bổ sung ảnh CCCD mặt sau để hoàn tất hồ sơ.',
        },
        usage: { inputTokens: 120, outputTokens: 45 },
      }),
    });

    const aiRes = await generateSignAttachmentChecklistCheck(reader, req);
    expect(aiRes.ai).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.proposedByAi).toBe(true);
    expect(aiRes.summaryText).toContain('CCCD mặt sau');
    expect(aiRes.requestMessage).toContain('CCCD mặt sau');
  });
});
