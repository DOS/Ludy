// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { orgActor } from './support/actors.ts';
import { useDbFixture } from './support/db-fixture.ts';
import { setupFinanceOrg } from './support/finance.ts';
import { rpc } from '../src/rpc.ts';

describe('finance.voucher.print_payload', () => {
  const fix = useDbFixture();

  it('prints a cash voucher (02-TT) and checks draftWatermark', async () => {
    const o = await setupFinanceOrg(fix);
    
    // Create a voucher proposal
    const propId = await rpc.kernel.proposal.request(
      {
        kind: 'finance.cash_voucher',
        payload: {
          type: 'cash_payment',
          date: '2026-11-01',
          cashAccount: '111',
          party: null,
          personName: 'Nguyen Van A',
          description: 'Payment',
          lines: [{ account: '642', amount: '105', memo: 'Payment for 105' }],
          total: '105'
        }
      },
      { actor: orgActor(o), orgId: o.org.id }
    );
    
    // Fetch unposted
    const unposted = await rpc.finance.vouchers.printPayload({ id: propId.id }, { actor: orgActor(o), orgId: o.org.id });
    expect(unposted.template).toBe('02-TT');
    expect(unposted.draftWatermark).toBe(true);
    expect(unposted.amountInWords).toBe('Một trăm linh năm đồng chẵn');
    expect(unposted.totalAmount).toBe('105');
    
    // Approve it (posts the voucher)
    await rpc.kernel.proposal.approve({ id: propId.id, approved: true }, { actor: orgActor(o, { ...o.owner, role: 'owner' }), orgId: o.org.id });
    
    // The proposal response doesn't directly give the voucher ID, but we can query it.
    const vId = await fix.db.selectFrom('ludy_finance.cash_voucher').select('id').where('org_id', '=', o.org.id).executeTakeFirstOrThrow();
    
    const posted = await rpc.finance.vouchers.printPayload({ id: vId.id }, { actor: orgActor(o), orgId: o.org.id });
    expect(posted.template).toBe('02-TT');
    expect(posted.draftWatermark).toBe(false);
    expect(posted.totalAmount).toBe('105');
    expect(posted.voucherCode).toMatch(/^PC/);
    expect(posted.companyName).toBe(o.org.name);
  });
  
  it('prints a purchase document (01-VT) and enforces cross-org isolation', async () => {
    const o = await setupFinanceOrg(fix);
    
    const party = await fix.db.insertInto('ludy_kernel.party').values({ org_id: o.org.id, name: 'Vendor' }).returning('id').executeTakeFirstOrThrow();
    
    const doc = await fix.db.insertInto('ludy_finance.purchase_document').values({
      org_id: o.org.id,
      party_id: party.id,
      legal_entity_id: o.entities.company.id,
      invoice_series: 'AA/20',
      invoice_number: '00123',
      invoice_date: '2026-11-01',
      subtotal: '1000000',
      vat_amount: '0',
      total: '1000000',
      direction: 'purchase'
    }).returning('id').executeTakeFirstOrThrow();

    await fix.db.insertInto('ludy_finance.purchase_line').values({
      org_id: o.org.id,
      document_id: doc.id,
      line_no: 1,
      description: 'Goods',
      amount: '1000000',
      debit_account: '156'
    }).execute();

    const jeId = await fix.db.insertInto('ludy_finance.journal_entry').values({
      org_id: o.org.id,
      source_type: 'finance.purchase_document',
      source_id: doc.id,
      entry_date: '2026-11-01',
      description: 'Goods'
    }).returning('id').executeTakeFirstOrThrow();

    await fix.db.insertInto('ludy_finance.journal_line').values([
      { org_id: o.org.id, entry_id: jeId.id, line_no: 1, account_code: '156', debit: '1000000', credit: '0' },
      { org_id: o.org.id, entry_id: jeId.id, line_no: 2, account_code: '331', debit: '0', credit: '1000000' }
    ]).execute();
    
    const payload = await rpc.finance.vouchers.printPayload({ id: doc.id }, { actor: orgActor(o), orgId: o.org.id });
    expect(payload.template).toBe('01-VT');
    expect(payload.totalAmount).toBe('1000000');
    expect(payload.amountInWords).toBe('Một triệu đồng chẵn');
    expect(payload.voucherCode).toBe('AA/2000123');
    expect(payload.lines[0]?.creditAccount).toBe('331');
    
    // Cross org
    const o2 = await setupFinanceOrg(fix);
    await expect(rpc.finance.vouchers.printPayload({ id: doc.id }, { actor: orgActor(o2), orgId: o2.org.id })).rejects.toThrow('VOUCHER_NOT_FOUND');
  });
});
