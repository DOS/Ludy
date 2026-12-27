// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for counterparty lineage tree building, cycle safety,
// latest effective terms, expiring rollups, and search filtering (Slice 37, #7882).
import { describe, expect, it } from 'vitest';
import {
  buildCounterpartyLineage,
  type CounterpartyLineageEnvelopeInput,
  type CounterpartyLineageObligationInput,
  type CounterpartyLineageSignerInput,
} from '../src/counterparty-lineage.ts';

const ID_MASTER = '01900000-0000-7000-8000-000000000101';
const ID_ADDENDUM = '01900000-0000-7000-8000-000000000102';
const ID_RENEWAL = '01900000-0000-7000-8000-000000000103';
const ID_CYCLE_A = '01900000-0000-7000-8000-000000000201';
const ID_CYCLE_B = '01900000-0000-7000-8000-000000000202';

describe('buildCounterpartyLineage pure logic (#7882)', () => {
  it('builds master -> addendum -> renewal chain and computes latest effective terms + expiring rollup', () => {
    const envelopes: CounterpartyLineageEnvelopeInput[] = [
      {
        id: ID_MASTER,
        title: 'Hop dong khung Minh Anh 2026',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: null,
        relationshipKind: null,
        createdAt: '2026-01-05T08:00:00.000Z',
        completedAt: '2026-01-06T08:00:00.000Z',
        sourceFileId: '01900000-0000-7000-8000-000000000901',
      },
      {
        id: ID_ADDENDUM,
        title: 'Phu luc 01 dieu chinh gia',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: ID_MASTER,
        relationshipKind: 'addendum',
        createdAt: '2026-06-01T08:00:00.000Z',
        completedAt: '2026-06-02T08:00:00.000Z',
        sourceFileId: '01900000-0000-7000-8000-000000000902',
      },
      {
        id: ID_RENEWAL,
        title: 'Gia han hop dong 2027',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: ID_ADDENDUM,
        relationshipKind: 'renewal',
        createdAt: '2026-12-01T08:00:00.000Z',
        completedAt: '2026-12-02T08:00:00.000Z',
        sourceFileId: '01900000-0000-7000-8000-000000000903',
      },
    ];
    const signers: CounterpartyLineageSignerInput[] = [
      { envelopeId: ID_MASTER, name: 'Cong ty Minh Anh', email: 'MinhAnh@Example.com', userId: null, routingOrder: 1 },
      { envelopeId: ID_ADDENDUM, name: 'Minh Anh Co', email: 'minhanh@example.com', userId: null, routingOrder: 1 },
      { envelopeId: ID_RENEWAL, name: 'Minh Anh', email: 'MINHANH@EXAMPLE.COM', userId: null, routingOrder: 1 },
    ];
    const obligations: CounterpartyLineageObligationInput[] = [
      {
        envelopeId: ID_MASTER,
        counterpartyName: 'Cong ty Minh Anh',
        effectiveDate: '2026-01-06',
        expiryDate: '2026-12-31',
        contractValue: '100000000',
        currency: 'VND',
        status: 'confirmed',
      },
      {
        envelopeId: ID_RENEWAL,
        counterpartyName: 'Cong ty Minh Anh',
        effectiveDate: '2027-01-01',
        expiryDate: '2027-01-15',
        contractValue: '150000000',
        currency: 'VND',
        status: 'confirmed',
      },
    ];

    const result = buildCounterpartyLineage({
      envelopes,
      signers,
      obligations,
      todayIso: '2027-01-01',
    });

    expect(result.groups).toHaveLength(1);
    const group = result.groups[0]!;
    expect(group.counterpartyKey).toBe('email:minhanh@example.com');
    expect(group.totalContracts).toBe(3);
    expect(group.activeCount).toBe(1);
    expect(group.expiringCount).toBe(1);
    expect(group.chains[0]!.nodes.map((n) => n.depth)).toEqual([0, 1, 2]);
    expect(group.chains[0]!.latestTerms.sourceEnvelopeId).toBe(ID_RENEWAL);
    expect(group.chains[0]!.latestTerms.expiryDate).toBe('2027-01-15');
    expect(group.chains[0]!.latestTerms.contractValue).toBe('150000000');
    expect(group.chains[0]!.latestTerms.isExpiringSoon).toBe(true);
    expect(group.chains[0]!.latestTerms.isExpired).toBe(false);
  });

  it('handles parent_envelope_id cycles safely without infinite loops', () => {
    const envelopes: CounterpartyLineageEnvelopeInput[] = [
      {
        id: ID_CYCLE_A,
        title: 'Contract Cycle A',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: ID_CYCLE_B,
        relationshipKind: 'addendum',
        createdAt: '2026-02-01T08:00:00.000Z',
        completedAt: '2026-02-02T08:00:00.000Z',
        sourceFileId: null,
      },
      {
        id: ID_CYCLE_B,
        title: 'Contract Cycle B',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: ID_CYCLE_A,
        relationshipKind: 'renewal',
        createdAt: '2026-03-01T08:00:00.000Z',
        completedAt: '2026-03-02T08:00:00.000Z',
        sourceFileId: null,
      },
    ];
    const signers: CounterpartyLineageSignerInput[] = [
      { envelopeId: ID_CYCLE_A, name: 'Cycle Partner', email: 'cycle@example.com', userId: null, routingOrder: 1 },
      { envelopeId: ID_CYCLE_B, name: 'Cycle Partner', email: 'cycle@example.com', userId: null, routingOrder: 1 },
    ];

    const result = buildCounterpartyLineage({
      envelopes,
      signers,
      obligations: [],
      todayIso: '2026-06-01',
    });

    expect(result.groups).toHaveLength(1);
    const chain = result.groups[0]!.chains[0]!;
    expect(chain.rootEnvelopeId).toBe(ID_CYCLE_A);
    expect(chain.nodes.map((n) => n.id)).toEqual([ID_CYCLE_A, ID_CYCLE_B]);
    expect(chain.nodes.map((n) => n.depth)).toEqual([0, 1]);
  });

  it('exposes per-node external signerEmails and signerRoleLabels and supports searching by them', () => {
    const envelopes: CounterpartyLineageEnvelopeInput[] = [
      {
        id: ID_CYCLE_A,
        title: 'Master Service Agreement',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: null,
        relationshipKind: null,
        createdAt: '2026-02-01T08:00:00.000Z',
        completedAt: '2026-02-02T08:00:00.000Z',
        sourceFileId: null,
      },
      {
        id: ID_CYCLE_B,
        title: 'Addendum 1',
        status: 'completed',
        sourceKind: 'standalone',
        parentEnvelopeId: ID_CYCLE_A,
        relationshipKind: 'addendum',
        createdAt: '2026-03-01T08:00:00.000Z',
        completedAt: '2026-03-02T08:00:00.000Z',
        sourceFileId: null,
      },
    ];
    const signers: CounterpartyLineageSignerInput[] = [
      {
        envelopeId: ID_CYCLE_A,
        name: 'Internal Staff',
        email: 'staff@example.com',
        roleLabel: 'Director',
        userId: null,
        routingOrder: 1,
      },
      {
        envelopeId: ID_CYCLE_A,
        name: 'External Customer',
        email: 'Partner@Example.COM',
        roleLabel: 'Customer (MST 0312345678)',
        userId: null,
        routingOrder: 2,
      },
      {
        envelopeId: ID_CYCLE_B,
        name: 'Different Signer',
        email: 'other-party@example.com',
        roleLabel: 'Subsidiary (MST 0312345678-002)',
        userId: null,
        routingOrder: 1,
      },
    ];

    const bySecondEmail = buildCounterpartyLineage({
      envelopes,
      signers,
      obligations: [],
      search: 'partner@example.com',
      todayIso: '2026-06-01',
    });

    expect(bySecondEmail.groups).toHaveLength(1);
    const nodes = bySecondEmail.groups[0]!.chains[0]!.nodes;
    expect(nodes[0]!.signerEmails).toEqual(['staff@example.com', 'partner@example.com']);
    expect(nodes[0]!.signerRoleLabels).toEqual(['Director', 'Customer (MST 0312345678)']);
    expect(nodes[1]!.signerEmails).toEqual(['other-party@example.com']);
    expect(nodes[1]!.signerRoleLabels).toEqual(['Subsidiary (MST 0312345678-002)']);
  });
});
