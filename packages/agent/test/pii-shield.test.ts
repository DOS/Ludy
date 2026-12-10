// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the deterministic, request-scoped PII Privacy Shield (Wave 67a, #7913).
import { describe, expect, it } from 'vitest';
import { createPiiShield } from '../src/index.ts';

describe('createPiiShield', () => {
  it('replaces known entities longest-first so shorter substrings never collide', () => {
    const shield = createPiiShield();
    shield.registerKnownEntities({
      parties: ['An Phat', 'Cong ty TNHH An Phat', 'Cong ty TNHH An Phat (VN)'],
    });

    const input = 'Khach hang Cong ty TNHH An Phat (VN) va Cong ty TNHH An Phat lien ket voi An Phat.';
    const masked = shield.maskText(input);

    expect(masked).not.toContain('An Phat');
    expect(masked).toContain('[PARTY_3]');
    expect(masked).toContain('[PARTY_2]');
    expect(masked).toContain('[PARTY_1]');
    expect(shield.unmaskText(masked)).toBe(input);
  });

  it('masks Vietnamese mobile numbers, +84 format, and 02x landline numbers bijectively', () => {
    const shield = createPiiShield();
    const text =
      'Lien he 0912 345 678 (hoac +84 912 345 678), hotline Ha Noi 024 3825 1234, VP HCM (028) 3822-1234, so khac 0398765432.';
    const masked = shield.maskText(text);

    expect(masked).not.toContain('0912');
    expect(masked).not.toContain('3825');
    expect(masked).not.toContain('3822');
    expect(masked).not.toContain('0398765432');
    // 0912 345 678 and +84 912 345 678 share canonical key -> same placeholder [PHONE_1].
    expect(masked).toContain('[PHONE_1] (hoac [PHONE_1])');
    expect(masked).toContain('[PHONE_2]');
    expect(masked).toContain('[PHONE_3]');
    expect(masked).toContain('[PHONE_4]');

    const unmasked = shield.unmaskText(masked);
    expect(unmasked).toContain('0912 345 678');
    expect(unmasked).toContain('024 3825 1234');
    expect(unmasked).toContain('(028) 3822-1234');
    expect(unmasked).toContain('0398765432');
  });

  it('masks +84 landline numbers and maps them to the same placeholder as domestic 02x', () => {
    const shield = createPiiShield();
    const masked = shield.maskText('Goi 024 3825 1234 hoac +84 24 3825 1234');
    expect(masked).toBe('Goi [PHONE_1] hoac [PHONE_1]');
    expect(shield.unmaskText(masked)).toBe('Goi 024 3825 1234 hoac 024 3825 1234');
  });

  it('masks 10-digit and 13-digit MST/tax codes, emails, and contextualized bank accounts', () => {
    const shield = createPiiShield();
    const input =
      'MST: 0312345678, chi nhanh 0101234567-001, ma khac 0101234567, STK: 1903 1234 5678 90, email ketoan@acme.example.com.';
    const masked = shield.maskText(input);

    expect(masked).not.toContain('0312345678');
    expect(masked).not.toContain('0101234567');
    expect(masked).not.toContain('1903');
    expect(masked).not.toContain('ketoan@acme.example.com');
    expect(masked).toContain('MST: [TAX_1]');
    expect(masked).toContain('[TAX_2]');
    expect(masked).toContain('[TAX_3]');
    expect(masked).toContain('STK: [BANK_1]');
    expect(masked).toContain('[EMAIL_1]');
    expect(shield.unmaskText(masked)).toBe(input);
  });

  it('preserves non-PII financial values: dates, VND amounts, account codes, and UUIDs', () => {
    const shield = createPiiShield();
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const text = `Ngay 2026-10-15, TK 331 va 1331 co so du 32832000 VND (hoac 1000000000 VND), id ${uuid}.`;
    expect(shield.maskText(text)).toBe(text);
  });

  it('recursively masks nested JSON tool outputs without mutating input or non-PII primitives', () => {
    const shield = createPiiShield();
    const createdAt = new Date('2026-10-15T00:00:00.000Z');
    const raw = {
      legalEntityId: '550e8400-e29b-41d4-a716-446655440000',
      asOf: '2026-10-15',
      truncated: false,
      rowCount: 2,
      createdAt,
      overdue: {
        total: '45000000',
        parties: [
          {
            partyId: '660e8400-e29b-41d4-a716-446655440001',
            name: 'Cong ty TNHH Sao Mai',
            taxCode: '0101234567',
            email: 'billing@saomai.example.com',
            phone: '0912345678',
            bankAccount: '0011001234567',
            amount: '32832000',
            accountCode: '331',
          },
        ],
      },
      memo: 'Hoa don Cong ty TNHH Sao Mai, lien he 024 3825 1234',
    };

    const masked = shield.maskValue(raw);

    // Original object is not mutated.
    expect(raw.overdue.parties[0]?.name).toBe('Cong ty TNHH Sao Mai');
    // Primitives, dates, UUIDs, amounts, account codes stay intact.
    expect(masked.legalEntityId).toBe(raw.legalEntityId);
    expect(masked.asOf).toBe('2026-10-15');
    expect(masked.truncated).toBe(false);
    expect(masked.rowCount).toBe(2);
    expect(masked.createdAt).toBe(createdAt);
    expect(masked.overdue.total).toBe('45000000');

    const party = masked.overdue.parties[0];
    expect(party).toBeDefined();
    expect(party?.partyId).toBe('660e8400-e29b-41d4-a716-446655440001');
    expect(party?.name).toBe('[PARTY_1]');
    expect(party?.taxCode).toBe('[TAX_1]');
    expect(party?.email).toBe('[EMAIL_1]');
    expect(party?.phone).toBe('[PHONE_1]');
    expect(party?.bankAccount).toBe('[BANK_1]');
    expect(party?.amount).toBe('32832000');
    expect(party?.accountCode).toBe('331');

    // Party name learned from JSON is reused in subsequent text masking.
    expect(masked.memo).toBe('Hoa don [PARTY_1], lien he [PHONE_2]');
    expect(shield.stats().total).toBe(6);
  });

  it('unmasks streaming SSE chunks safely across partial placeholder boundaries', () => {
    const shield = createPiiShield({
      parties: ['Cong ty TNHH An Phat'],
      taxCodes: ['0101234567'],
    });
    expect(shield.maskText('Cong ty TNHH An Phat MST: 0101234567')).toBe('[PARTY_1] MST: [TAX_1]');

    const unmasker = shield.createStreamUnmasker();
    const chunks = ['Khach hang [PAR', 'TY_1] (MST ', '[TA', 'X_1]) no ', '[PARTY_99] va [non-token] xong.'];
    const emitted: string[] = [];
    for (const chunk of chunks) {
      emitted.push(unmasker.push(chunk));
    }
    emitted.push(unmasker.end());

    // First chunk holds "[PAR" so partial token never leaks early.
    expect(emitted[0]).toBe('Khach hang ');
    expect(emitted.join('')).toBe('Khach hang Cong ty TNHH An Phat (MST 0101234567) no [PARTY_99] va [non-token] xong.');
  });

  it('flushes dangling partial bracket prefixes cleanly on end()', () => {
    const shield = createPiiShield({ parties: ['Cong ty ABC'] });
    const unmasker = shield.createStreamUnmasker();
    expect(unmasker.push('Dang viet [PAR')).toBe('Dang viet ');
    expect(unmasker.end()).toBe('[PAR');
  });

  it('does not hold trailing brackets from an unmasked party name in stream buffer', () => {
    const shield = createPiiShield({ parties: ['Cong ty ABC ['] });
    const token = shield.maskText('Cong ty ABC [');
    expect(token).toBe('[PARTY_1]');

    const unmasker = shield.createStreamUnmasker();
    expect(unmasker.push(token)).toBe('Cong ty ABC [');
    expect(unmasker.push(' da thanh toan')).toBe(' da thanh toan');
    expect(unmasker.end()).toBe('');
  });

  it('masks shared DAG references and cyclic objects without leaking raw PII', () => {
    const shield = createPiiShield();
    const sharedParty = {
      partyId: '660e8400-e29b-41d4-a716-446655440001',
      name: 'Cong ty TNHH Dung Chung',
      email: 'shared@acme.example.com',
      reviewedByName: 'Nguyen Van Kiem Tra',
    };
    const dag = { a: sharedParty, b: sharedParty };
    const maskedDag = shield.maskValue(dag);

    expect(maskedDag.a.name).toBe('[PARTY_1]');
    expect(maskedDag.a.email).toBe('[EMAIL_1]');
    expect(maskedDag.a.reviewedByName).toBe('[PARTY_2]');
    expect(maskedDag.b.name).toBe('[PARTY_1]');
    expect(maskedDag.b.email).toBe('[EMAIL_1]');
    expect(maskedDag.b.reviewedByName).toBe('[PARTY_2]');
    expect(maskedDag.a).toBe(maskedDag.b);
    expect(JSON.stringify(maskedDag)).not.toContain('Dung Chung');
    expect(JSON.stringify(maskedDag)).not.toContain('shared@acme.example.com');
    expect(JSON.stringify(maskedDag)).not.toContain('Nguyen Van Kiem Tra');

    const cyclic: Record<string, unknown> = {
      partyName: 'Cong ty Vong Tron',
      phone: '0912345678',
    };
    cyclic['self'] = cyclic;
    const maskedCyclic = shield.maskValue(cyclic);

    expect(maskedCyclic['partyName']).toBe('[PARTY_3]');
    expect(maskedCyclic['phone']).toBe('[PHONE_1]');
    expect(maskedCyclic['self']).toBe(maskedCyclic);
    expect((maskedCyclic['self'] as Record<string, unknown>)['partyName']).toBe('[PARTY_3]');
  });

  it('does not expose raw PII maps via JSON.stringify(shield)', () => {
    const shield = createPiiShield({
      parties: ['Cong ty Bi Mat'],
      emails: ['secret@acme.example.com'],
    });
    const serialized = JSON.stringify(shield);
    expect(serialized).not.toContain('Cong ty Bi Mat');
    expect(serialized).not.toContain('secret@acme.example.com');
  });
});
