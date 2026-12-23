// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for multi-party Zalo group safe progress updates and per-signer 1-to-1 follow-up copy (#12009).
import { describe, expect, it } from 'vitest';
import {
  buildIndividualSignerNudge,
  buildSafeGroupProgressMessage,
  containsSensitiveSigningLeak,
  isConfidentialFollowUpSourceKind,
  isMultiSignerFollowUpEligible,
} from '../src/index.ts';

describe('isMultiSignerFollowUpEligible', () => {
  it('returns true for in-flight multi-signer envelopes with pending signers', () => {
    const signers = [
      { id: 's1', name: 'Nguyễn Văn An', status: 'signed', signerRole: 'signer' },
      { id: 's2', name: 'Trần Thị Bình', status: 'pending', signerRole: 'signer' },
    ];
    expect(isMultiSignerFollowUpEligible({ status: 'sent', signers })).toBe(true);
    expect(isMultiSignerFollowUpEligible({ status: 'in_progress', signers })).toBe(true);
    expect(isMultiSignerFollowUpEligible({ status: 'partially_signed', signers })).toBe(true);
  });

  it('returns false for draft, completed, single-signer, or CC-only envelopes', () => {
    const twoSigners = [
      { id: 's1', name: 'Nguyễn Văn An', status: 'signed', signerRole: 'signer' },
      { id: 's2', name: 'Trần Thị Bình', status: 'pending', signerRole: 'signer' },
    ];
    expect(isMultiSignerFollowUpEligible({ status: 'draft', signers: twoSigners })).toBe(false);
    expect(isMultiSignerFollowUpEligible({ status: 'completed', signers: twoSigners })).toBe(false);
    expect(isMultiSignerFollowUpEligible({ status: 'expired', signers: twoSigners })).toBe(false);
    expect(
      isMultiSignerFollowUpEligible({
        status: 'sent',
        signers: [
          { id: 's1', name: 'Nguyễn Văn An', status: 'pending', signerRole: 'signer' },
          { id: 's2', name: 'Kế toán CC', status: 'pending', signerRole: 'cc' },
        ],
      }),
    ).toBe(false);
    expect(
      isMultiSignerFollowUpEligible({
        status: 'in_progress',
        signers: [
          { id: 's1', name: 'Nguyễn Văn An', status: 'signed', signerRole: 'signer' },
          { id: 's2', name: 'Trần Thị Bình', status: 'signed', signerRole: 'signer' },
        ],
      }),
    ).toBe(false);
  });
});

describe('buildSafeGroupProgressMessage', () => {
  it('formats Vietnamese diacritics, progress ratio, roles, due date, and sequential order cleanly', () => {
    const result = buildSafeGroupProgressMessage({
      envelopeTitle: 'Hợp đồng cung cấp dịch vụ thiết kế năm 2026',
      routingMode: 'sequential',
      dueDateText: '28/12/2026 17:00',
      signers: [
        { id: 's3', name: 'Phạm Thu Dung', roleLabel: 'Pháp chế', routingOrder: 3, status: 'waiting', signerRole: 'approver' },
        { id: 's1', name: 'Nguyễn Văn An', roleLabel: 'Giám đốc', routingOrder: 1, status: 'signed', signerRole: 'signer' },
        { id: 's2', name: 'Trần Thị Bình', roleLabel: 'Kế toán trưởng', routingOrder: 2, status: 'viewed', signerRole: 'signer' },
        { id: 's4', name: 'Hộp thư lưu trữ', roleLabel: 'Nhận bản sao', routingOrder: 4, status: 'pending', signerRole: 'cc' },
      ],
    });

    expect(result.allowed).toBe(true);
    expect(result.blockedReason).toBeNull();
    expect(result.signedCount).toBe(1);
    expect(result.totalCount).toBe(3);
    expect(result.pendingCount).toBe(2);
    expect(result.completedNames).toEqual(['Nguyễn Văn An (Giám đốc)']);
    expect(result.pendingNames).toEqual(['Trần Thị Bình (Kế toán trưởng)', 'Phạm Thu Dung (Pháp chế)']);

    expect(result.text).toContain('Cập nhật tiến độ ký: "Hợp đồng cung cấp dịch vụ thiết kế năm 2026"');
    expect(result.text).toContain('Tiến độ: 1/3 người đã ký (Ký tuần tự)');
    expect(result.text).toContain('Hạn ký: 28/12/2026 17:00');
    expect(result.text).toContain('- Nguyễn Văn An (Giám đốc)');
    expect(result.text).toContain('- Trần Thị Bình (Kế toán trưởng) (đến lượt ký)');
    expect(result.text).toContain('- Phạm Thu Dung (Pháp chế) (chờ lượt sau)');
    expect(result.text).not.toContain('Hộp thư lưu trữ');
    expect(containsSensitiveSigningLeak(result.text)).toBe(false);
  });

  it('formats parallel order without sequential turn labels and supports English locale', () => {
    const result = buildSafeGroupProgressMessage({
      envelopeTitle: 'Service Agreement Q1',
      routingMode: 'parallel',
      locale: 'en',
      signers: [
        { id: 's1', name: 'Alice Nguyen', roleLabel: 'CEO', status: 'signed', signerRole: 'signer' },
        { id: 's2', name: 'Bob Tran', roleLabel: 'CFO', status: 'pending', signerRole: 'signer' },
        { id: 's3', name: 'Chau Le', roleLabel: 'Partner', status: 'viewed', signerRole: 'signer' },
      ],
    });

    expect(result.allowed).toBe(true);
    expect(result.text).toContain('Progress: 1/3 signed (Parallel signing)');
    expect(result.text).toContain('- Bob Tran (CFO)');
    expect(result.text).toContain('- Chau Le (Partner)');
    expect(result.text).not.toContain('(current turn)');
    expect(result.text).not.toContain('(waiting in queue)');
    expect(containsSensitiveSigningLeak(result.text)).toBe(false);
  });

  it('marks all tied sequential signers in pending/viewed status as current turn and waiting signers as queued', () => {
    const result = buildSafeGroupProgressMessage({
      envelopeTitle: 'Biên bản bàn giao thiết bị',
      routingMode: 'sequential',
      signers: [
        { id: 's1', name: 'Nguyễn Văn An', routingOrder: 1, status: 'signed', signerRole: 'signer' },
        { id: 's2', name: 'Trần Thị Bình', routingOrder: 2, status: 'pending', signerRole: 'signer' },
        { id: 's3', name: 'Lê Minh Châu', routingOrder: 2, status: 'viewed', signerRole: 'signer' },
        { id: 's4', name: 'Phạm Thu Dung', routingOrder: 3, status: 'waiting', signerRole: 'approver' },
      ],
    });

    expect(result.allowed).toBe(true);
    expect(result.text).toContain('- Trần Thị Bình (đến lượt ký)');
    expect(result.text).toContain('- Lê Minh Châu (đến lượt ký)');
    expect(result.text).toContain('- Phạm Thu Dung (chờ lượt sau)');
    expect(containsSensitiveSigningLeak(result.text)).toBe(false);
  });

  it('preserves ordinary Vietnamese and English words containing "pin" such as pin Lithium and Pinterest', () => {
    const lithium = buildSafeGroupProgressMessage({
      envelopeTitle: 'Hợp đồng mua bán pin Lithium',
      signers: [
        { id: 's1', name: 'Nguyễn Văn An', status: 'signed', signerRole: 'signer' },
        { id: 's2', name: 'Trần Thị Bình', status: 'pending', signerRole: 'signer' },
      ],
    });
    expect(lithium.text).toContain('Hợp đồng mua bán pin Lithium');
    expect(containsSensitiveSigningLeak(lithium.text)).toBe(false);

    const pinterest = buildSafeGroupProgressMessage({
      envelopeTitle: 'Hợp đồng quảng cáo Pinterest',
      signers: [
        { id: 's1', name: 'Nguyễn Văn An', status: 'signed', signerRole: 'signer' },
        { id: 's2', name: 'Trần Thị Bình', status: 'pending', signerRole: 'signer' },
      ],
    });
    expect(pinterest.text).toContain('Hợp đồng quảng cáo Pinterest');
    expect(containsSensitiveSigningLeak(pinterest.text)).toBe(false);
  });

  it('strictly blocks confidential hr_contract and meeting_minutes envelopes from group updates', () => {
    expect(isConfidentialFollowUpSourceKind('hr_contract')).toBe(true);
    expect(isConfidentialFollowUpSourceKind('meeting_minutes')).toBe(true);
    expect(isConfidentialFollowUpSourceKind('manual')).toBe(false);

    for (const sourceKind of ['hr_contract', 'meeting_minutes']) {
      const result = buildSafeGroupProgressMessage({
        envelopeTitle: 'Hợp đồng lao động bảo mật',
        sourceKind,
        signers: [
          { id: 's1', name: 'Nguyễn Văn An', status: 'signed', signerRole: 'signer' },
          { id: 's2', name: 'Trần Thị Bình', status: 'pending', signerRole: 'signer' },
        ],
      });
      expect(result.allowed).toBe(false);
      expect(result.blockedReason).toBe('confidential');
      expect(result.text).toBe('');
    }
  });

  it('enforces strict zero-token-leak invariant even when untrusted fields contain signing URLs, tokens, OTPs, or PINs', () => {
    const result = buildSafeGroupProgressMessage({
      envelopeTitle: 'Hợp đồng https://app.ludy.vn/-/sign#secretToken1234567890 OTP: 482910',
      dueDateText: '30/12/2026 PIN=908123',
      signers: [
        {
          id: 's1',
          name: 'Nguyễn Văn A /-/sign#tok_abcdef1234567890',
          roleLabel: 'Giám đốc token=test00000000',
          status: 'signed',
          signerRole: 'signer',
        },
        {
          id: 's2',
          name: 'Trần Thị B #fragTokenSecret999999',
          roleLabel: 'Đối tác mã OTP 654321',
          status: 'pending',
          signerRole: 'signer',
        },
      ],
    });

    expect(result.allowed).toBe(true);
    expect(result.text).not.toContain('/-/sign');
    expect(result.text).not.toContain('https://');
    expect(result.text).not.toContain('secretToken1234567890');
    expect(result.text).not.toContain('tok_abcdef1234567890');
    expect(result.text).not.toContain('fragTokenSecret999999');
    expect(result.text).not.toContain('482910');
    expect(result.text).not.toContain('908123');
    expect(result.text).not.toContain('654321');
    expect(result.text).not.toContain('test00000000');
    expect(containsSensitiveSigningLeak(result.text)).toBe(false);
  });
});

describe('buildIndividualSignerNudge', () => {
  it('labels per-signer copy explicitly as private 1-to-1 and never to post in group', () => {
    const result = buildIndividualSignerNudge({
      envelopeTitle: 'Hợp đồng thuê văn phòng',
      signerName: 'Trần Thị Bình',
      roleLabel: 'Đại diện Bên B',
      signingUrl: 'https://app.ludy.vn/-/sign#privateOneTimeToken0001',
      dueDateText: '28/12/2026',
      requireEmailOtp: true,
      isCurrentTurn: true,
    });

    expect(result.privateLabel).toBe('Gửi riêng cho Trần Thị Bình (không gửi vào nhóm)');
    expect(result.warningNotice).toContain('không dán liên kết ký cá nhân vào nhóm Zalo');
    expect(result.text).toContain('Chào Trần Thị Bình (Đại diện Bên B),');
    expect(result.text).toContain('đến lượt Anh/Chị');
    expect(result.text).toContain('https://app.ludy.vn/-/sign#privateOneTimeToken0001');
    expect(result.text).toContain('Hạn ký: 28/12/2026.');
    expect(result.text).toContain('OTP 6 chữ số');
  });

  it('works cleanly without a minted signingUrl and in English locale', () => {
    const result = buildIndividualSignerNudge({
      envelopeTitle: 'Master Service Agreement',
      signerName: 'Bob Tran',
      locale: 'en',
      isCurrentTurn: false,
    });

    expect(result.privateLabel).toBe('Send privately to Bob Tran (do not post in group)');
    expect(result.warningNotice).toContain('Never paste a personal signing link into a Zalo group chat');
    expect(result.text).toContain('Hi Bob Tran,');
    expect(result.text).toContain('Gentle reminder to review and sign "Master Service Agreement".');
    expect(result.text).not.toContain('/-/sign');
  });

  it('produces accurate upcoming-turn notice for sequential signers still in waiting status', () => {
    const viWaiting = buildIndividualSignerNudge({
      envelopeTitle: 'Hợp đồng dịch vụ',
      signerName: 'Phạm Thu Dung',
      signerStatus: 'waiting',
      requireEmailOtp: true,
    });
    expect(viWaiting.text).toContain('đang trong quy trình ký tuần tự');
    expect(viWaiting.text).toContain('Khi người ký trước hoàn tất');
    expect(viWaiting.text).not.toContain('đã nhận qua email');
    expect(viWaiting.text).not.toContain('OTP');

    const enWaiting = buildIndividualSignerNudge({
      envelopeTitle: 'Service Agreement',
      signerName: 'Dung Pham',
      signerStatus: 'waiting',
      locale: 'en',
    });
    expect(enWaiting.text).toContain('currently in sequential signing');
    expect(enWaiting.text).not.toContain('sent to your email');
  });
});
