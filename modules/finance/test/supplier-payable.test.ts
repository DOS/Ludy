// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for 331 ledger netting of supplier payable candidates (#7608).
import { describe, expect, it } from 'vitest';
import { allocateAskablePayables, type SupplierPayableCandidate } from '../src/domain/supplier-payable.ts';

function bill(over: Partial<SupplierPayableCandidate> & { id: string; total: string }): SupplierPayableCandidate {
  return {
    invoiceDate: '2026-10-01',
    invoiceSeries: '1C26TAA',
    invoiceNumber: '1',
    isReserved: false,
    hasActiveFxSettlement: false,
    ...over,
  };
}

describe('allocateAskablePayables (#7608)', () => {
  it('returns a single unpaid bill when the 331 balance covers its full total', () => {
    const askable = allocateAskablePayables([bill({ id: 'DOC-1', total: '110' })], '110');
    expect([...askable]).toEqual(['doc-1']);
  });

  it('hides a bill paid in full by a plain voucher (331 balance = 0)', () => {
    const askable = allocateAskablePayables([bill({ id: 'doc-1', total: '110' })], '0');
    expect([...askable]).toEqual([]);
  });

  it('applies FIFO oldest-first settlement when two bills exist and a plain voucher pays the older one', () => {
    const sep = bill({ id: 'doc-sep', invoiceDate: '2026-09-10', invoiceNumber: '1', total: '200' });
    const oct = bill({ id: 'doc-oct', invoiceDate: '2026-10-10', invoiceNumber: '2', total: '300' });
    // Total billed = 500; plain voucher paid 200 -> 331 balance = 300 -> newest (oct) stays askable, sep is settled.
    const askable = allocateAskablePayables([sep, oct], '300');
    expect([...askable]).toEqual(['doc-oct']);
  });

  it('hides a bill that is only partially paid by a plain voucher (0 < due < total)', () => {
    const doc = bill({ id: 'doc-1', total: '110' });
    const askable = allocateAskablePayables([doc], '60');
    expect([...askable]).toEqual([]);
  });

  it('hides a partially paid older bill while keeping a newer fully open bill askable', () => {
    const sep = bill({ id: 'doc-sep', invoiceDate: '2026-09-10', total: '200' });
    const oct = bill({ id: 'doc-oct', invoiceDate: '2026-10-10', total: '300' });
    // Plain voucher paid 100 of 500 -> balance = 400. Oct gets 300 (full -> askable), Sep gets 100 of 200 (partial -> hidden).
    const askable = allocateAskablePayables([sep, oct], '400');
    expect([...askable]).toEqual(['doc-oct']);
  });

  it('restores a bill when a plain voucher is reversed and the 331 balance returns to full', () => {
    const doc = bill({ id: 'doc-1', total: '110' });
    expect([...allocateAskablePayables([doc], '0')]).toEqual([]);
    expect([...allocateAskablePayables([doc], '110')]).toEqual(['doc-1']);
  });

  it('reserves approved or pending bills first so their balance does not leak onto other bills', () => {
    const sep = bill({ id: 'doc-sep', invoiceDate: '2026-09-10', total: '200' });
    const octReserved = bill({ id: 'doc-oct', invoiceDate: '2026-10-10', total: '300', isReserved: true });
    // Total billed = 500; plain voucher paid 200 (settling sep); oct is reserved (approved/pending).
    // Balance is 300, which must be reserved for oct -> 0 left for sep -> neither is askable.
    const askable = allocateAskablePayables([sep, octReserved], '300');
    expect([...askable]).toEqual([]);
  });

  it('consumes reserved bills oldest-first and leaves remaining balance for unreserved bills', () => {
    const r1 = bill({ id: 'doc-r1', invoiceDate: '2026-09-01', total: '100', isReserved: true });
    const r2 = bill({ id: 'doc-r2', invoiceDate: '2026-09-15', total: '150', isReserved: true });
    const open = bill({ id: 'doc-open', invoiceDate: '2026-10-01', total: '200' });
    // Balance 450 - 100 - 150 = 200 -> open is askable; reserved bills are never in askable.
    const askable = allocateAskablePayables([r2, open, r1], '450');
    expect([...askable]).toEqual(['doc-open']);
  });

  it('keeps an unpaid older bill askable when a newer bill was already paid via supplier_payment and excluded before allocation', () => {
    // Sep (200) unpaid, Oct (300) already paid via supplier_payment (status = 'paid') so excluded from candidates; 331 balance = 200.
    const sep = bill({ id: 'doc-sep', invoiceDate: '2026-09-10', total: '200' });
    const askable = allocateAskablePayables([sep], '200');
    expect([...askable]).toEqual(['doc-sep']);
  });

  it('consumes remaining book VND of a partially FX-settled bill without leaking onto VND bills and excludes the FX bill', () => {
    // USD bill book total = 5,000,000, partially FX-settled = 2,500,000 (remaining book = 2,500,000).
    // VND bill = 1,000,000. 331 balance = 3,500,000.
    const fxBill = bill({
      id: 'doc-fx',
      invoiceDate: '2026-10-15',
      total: '5000000',
      fxSettledBookVnd: '2500000',
      hasActiveFxSettlement: true,
    });
    const vndBill = bill({ id: 'doc-vnd', invoiceDate: '2026-10-01', total: '1000000' });
    // fxBill consumes 2,500,000 (not askable because hasActiveFxSettlement); 1,000,000 left -> vndBill is askable.
    expect([...allocateAskablePayables([vndBill, fxBill], '3500000')]).toEqual(['doc-vnd']);

    // If a plain voucher then pays the 1,000,000 VND bill, 331 balance drops to 2,500,000 -> fxBill consumes 2,500,000 -> vndBill gets 0 -> hidden.
    expect([...allocateAskablePayables([vndBill, fxBill], '2500000')]).toEqual([]);
  });

  it('skips a fully FX-settled bill (remainingBook = 0) so it consumes zero balance', () => {
    const fxBill = bill({
      id: 'doc-fx',
      invoiceDate: '2026-10-15',
      total: '5000000',
      fxSettledBookVnd: '5000000',
      hasActiveFxSettlement: true,
    });
    const vndBill = bill({ id: 'doc-vnd', invoiceDate: '2026-10-01', total: '1000000' });
    expect([...allocateAskablePayables([vndBill, fxBill], '1000000')]).toEqual(['doc-vnd']);
  });

  it('does not double-subtract FX-settled book VND for a stale reserved bill with active FX settlement', () => {
    // Stale pending proposal on a USD bill (book 5,000,000) that was later partially FX-settled (2,500,000).
    // 331 balance = 3,500,000 (2,500,000 remaining on USD bill + 1,000,000 on unpaid VND bill).
    // Reserved USD bill must only reserve its remainingBook (2,500,000), leaving 1,000,000 for the VND bill.
    const staleReservedFx = bill({
      id: 'doc-fx-reserved',
      invoiceDate: '2026-10-15',
      total: '5000000',
      isReserved: true,
      fxSettledBookVnd: '2500000',
      hasActiveFxSettlement: true,
    });
    const vndBill = bill({ id: 'doc-vnd', invoiceDate: '2026-10-01', total: '1000000' });
    expect([...allocateAskablePayables([vndBill, staleReservedFx], '3500000')]).toEqual(['doc-vnd']);
  });

  it('hides all bills when there is an advance or overpayment (331 balance < 0)', () => {
    const doc = bill({ id: 'doc-1', total: '110' });
    expect([...allocateAskablePayables([doc], '-500')]).toEqual([]);
  });

  it('keeps all current bills askable when an opening balance credit makes 331 balance larger than current bills', () => {
    const b1 = bill({ id: 'doc-1', invoiceDate: '2026-10-01', total: '200' });
    const b2 = bill({ id: 'doc-2', invoiceDate: '2026-10-15', total: '300' });
    // Opening balance credit 1000 + 200 + 300 = 1500.
    const askable = allocateAskablePayables([b1, b2], '1500');
    expect([...askable].sort()).toEqual(['doc-1', 'doc-2']);
  });

  it('breaks same-day ties by numeric invoiceNumber, then invoiceSeries, then id (matching allocateReceivable)', () => {
    // Numeric invoiceNumber: '10' is newer than '2', so with balance 100, '10' stays open and '2' is settled.
    const n2 = bill({ id: 'id-z', invoiceDate: '2026-10-01', invoiceSeries: '1C26TAA', invoiceNumber: '2', total: '100' });
    const n10 = bill({ id: 'id-a', invoiceDate: '2026-10-01', invoiceSeries: '1C26TAA', invoiceNumber: '10', total: '100' });
    expect([...allocateAskablePayables([n2, n10], '100')]).toEqual(['id-a']);

    // Same date and invoiceNumber: larger invoiceSeries is newer.
    const sA = bill({ id: 'id-z', invoiceDate: '2026-10-01', invoiceSeries: '1C26TAA', invoiceNumber: '5', total: '100' });
    const sB = bill({ id: 'id-a', invoiceDate: '2026-10-01', invoiceSeries: '1C26TAB', invoiceNumber: '5', total: '100' });
    expect([...allocateAskablePayables([sA, sB], '100')]).toEqual(['id-a']);

    // Same date, invoiceNumber, and invoiceSeries: larger id is newer.
    const iA = bill({ id: '00000000-0000-4000-8000-000000000001', invoiceDate: '2026-10-01', invoiceSeries: '1C26TAA', invoiceNumber: '5', total: '100' });
    const iB = bill({ id: '00000000-0000-4000-8000-000000000002', invoiceDate: '2026-10-01', invoiceSeries: '1C26TAA', invoiceNumber: '5', total: '100' });
    expect([...allocateAskablePayables([iA, iB], '100')]).toEqual(['00000000-0000-4000-8000-000000000002']);
  });

  it('subtracts namedSettledVnd so a newer bill paid by invoiceAllocations does not hide an older unpaid bill (#9825)', () => {
    const older = bill({ id: 'doc-old', invoiceDate: '2026-09-01', total: '2000000' });
    const newerPaid = bill({ id: 'doc-new', invoiceDate: '2026-09-10', total: '2000000', namedSettledVnd: '2000000' });
    expect([...allocateAskablePayables([older, newerPaid], '2000000')]).toEqual(['doc-old']);

    // Partial named payment hides the partially paid bill while leaving the older full bill askable.
    const newerPartial = bill({ id: 'doc-partial', invoiceDate: '2026-09-10', total: '2000000', namedSettledVnd: '500000' });
    expect([...allocateAskablePayables([older, newerPartial], '3500000')]).toEqual(['doc-old']);
  });
});
