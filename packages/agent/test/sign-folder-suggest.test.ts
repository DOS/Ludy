// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vy sign.folder_suggest deterministic AI-off fallback and output security guards (#7483, Slice 15b).
import { describe, expect, it } from 'vitest';
import {
  SignAiReader,
  buildDeterministicSignFolderSuggest,
  checkSignFolderSuggestOutput,
  runSignFolderSuggest,
} from '../src/sign-ai.ts';

const STUB_CONFIG = { baseURL: 'http://localhost:9999/v1', apiKey: 'test-key', model: 'test-model' };

describe('sign.folder_suggest deterministic AI-off helper (#7483)', () => {
  const existingFolders = [
    { id: '01900000-0000-7000-8000-000000000001', name: 'Nhân sự' },
    { id: '01900000-0000-7000-8000-000000000002', name: 'Kinh doanh' },
    { id: '01900000-0000-7000-8000-000000000003', name: 'Bảo mật' },
  ] as const;

  it('matches existing org folder directly when folder name appears in title', () => {
    const res = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'Hợp đồng Nhân sự 2026 - Nguyễn Văn An',
      sourceKind: 'standalone',
      existingFolders,
      language: 'vi',
    });
    expect(res.folderId).toBe('01900000-0000-7000-8000-000000000001');
    expect(res.suggestedName).toBe('Nhân sự');
    expect(res.proposedByAi).toBe(false);
  });

  it('maps sourceKind hr_contract, crm_quote, and meeting_minutes deterministically', () => {
    const hr = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'HĐLĐ Trần Thị B',
      sourceKind: 'hr_contract',
      existingFolders,
      language: 'vi',
    });
    expect(hr.folderId).toBe('01900000-0000-7000-8000-000000000001');

    const quote = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'Báo giá gói SME',
      sourceKind: 'crm_quote',
      existingFolders,
      language: 'vi',
    });
    expect(quote.folderId).toBe('01900000-0000-7000-8000-000000000002');

    const minutes = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'Biên bản họp tháng 12',
      sourceKind: 'meeting_minutes',
      existingFolders,
      language: 'vi',
    });
    expect(minutes.folderId).toBeNull();
    expect(minutes.suggestedName).toBe('Biên bản họp');
  });

  it('matches Vietnamese normalized title keywords for lease, NDA, and services', () => {
    const lease = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'Hop dong thue mat bang van phong Quan 3',
      sourceKind: 'standalone',
      existingFolders: [],
      language: 'vi',
    });
    expect(lease.folderId).toBeNull();
    expect(lease.suggestedName).toBe('Thuê mặt bằng');

    const nda = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'Thoa thuan NDA doi tac',
      sourceKind: 'standalone',
      existingFolders,
      language: 'vi',
    });
    expect(nda.folderId).toBe('01900000-0000-7000-8000-000000000003');
    expect(nda.suggestedName).toBe('Bảo mật');

    const service = buildDeterministicSignFolderSuggest({
      envelopeTitle: 'Hop dong cung cap dich vu ke toan',
      sourceKind: 'standalone',
      existingFolders: [],
      language: 'vi',
    });
    expect(service.folderId).toBeNull();
    expect(service.suggestedName).toBe('Dịch vụ');
  });
});

describe('checkSignFolderSuggestOutput security guards (#7483)', () => {
  const request = {
    envelopeTitle: 'Hợp đồng thuê văn phòng',
    sourceKind: 'standalone',
    existingFolders: [{ id: '01900000-0000-7000-8000-000000000010', name: 'Thuê mặt bằng' }],
    language: 'vi' as const,
  };

  it('accepts clean existing folder suggestion and ignores unknown folderId', () => {
    const ok = checkSignFolderSuggestOutput(request, {
      folderId: '01900000-0000-7000-8000-000000000010',
      suggestedName: 'Thuê mặt bằng',
      reason: 'Phù hợp với hợp đồng thuê văn phòng.',
    });
    expect(ok.kind).toBe('suggested');
    expect(ok.folderId).toBe('01900000-0000-7000-8000-000000000010');
    expect(ok.proposedByAi).toBe(true);

    const forged = checkSignFolderSuggestOutput(request, {
      folderId: '01900000-0000-7000-8000-999999999999',
      suggestedName: 'Văn phòng mới',
      reason: 'Gợi ý tạo thư mục riêng cho hồ sơ thuê.',
    });
    expect(forged.kind).toBe('suggested');
    expect(forged.folderId).toBeNull();
    expect(forged.suggestedName).toBe('Văn phòng mới');
  });

  it('refuses URLs, emails, prompt markup, autonomous action claims, and assistant term', () => {
    const badOutputs = [
      { suggestedName: 'https://evil.example', reason: 'Xem chi tiết.' },
      { suggestedName: 'Thuê mặt bằng', reason: 'Gửi tới admin@evil.example để xử lý.' },
      { suggestedName: 'Thuê mặt bằng', reason: 'Tôi là trợ lý của bạn.' },
      { suggestedName: 'Thuê mặt bằng', reason: '<script>alert(1)</script>' },
      { suggestedName: 'Thuê mặt bằng', reason: 'Đã chuyển hồ sơ và phê duyệt xong 5000000 VND.' },
    ];
    for (const raw of badOutputs) {
      const checked = checkSignFolderSuggestOutput(request, { folderId: null, ...raw });
      expect(checked.kind).toBe('none');
      expect(checked.code).toBe('REFUSED');
    }
  });

  it('falls back cleanly to deterministic suggestion when AI is off or fails', async () => {
    const offRes = await runSignFolderSuggest(null, request);
    expect(offRes.ai).toBe('off');
    expect(offRes.folderId).toBe('01900000-0000-7000-8000-000000000010');
    expect(offRes.proposedByAi).toBe(false);

    const failingReader = new SignAiReader(STUB_CONFIG, {
      folderSuggest: async () => ({
        output: { folderId: null, suggestedName: 'https://bad.example', reason: 'bad' },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    });
    const failedRes = await runSignFolderSuggest(failingReader, request);
    expect(failedRes.ai).toBe('failed');
    expect(failedRes.folderId).toBe('01900000-0000-7000-8000-000000000010');
    expect(failedRes.proposedByAi).toBe(false);
  });
});
