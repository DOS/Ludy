// SPDX-License-Identifier: AGPL-3.0-only
// Open-core seat ceiling hook unit tests (Issue #12738, Slice 1C, Section 4.3).
import { describe, expect, it } from 'vitest';
import {
  buildKernelCommands,
  resolveSeatHardLimit,
  type SeatCeilingSnapshotReader,
} from '@ludy/kernel';
import { DomainError } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { moduleDefinitions, selfHostBilling, type Billing } from '../src/kernel.ts';
import { toORPCError } from '../src/rpc.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'ludy-auth',
};

describe('seat ceiling hook (Slice 1C)', () => {
  it('resolves hard seat limit only from fresh and stale snapshots with non-negative integer ceilings', async () => {
    expect(await resolveSeatHardLimit(undefined, ORG_ID)).toBeNull();
    expect(await resolveSeatHardLimit(async () => ({ kind: 'self_host' }), ORG_ID)).toBeNull();
    expect(await resolveSeatHardLimit(async () => ({ kind: 'unavailable' }), ORG_ID)).toBeNull();
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'fresh', snapshot: { quotas: { seats: { hard: null } } } }),
        ORG_ID,
      ),
    ).toBeNull();
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'stale', snapshot: { quotas: { seats: { hard: null } } } }),
        ORG_ID,
      ),
    ).toBeNull();
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'fresh', snapshot: { quotas: { seats: { hard: 5 } } } }),
        ORG_ID,
      ),
    ).toBe(5);
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'stale', snapshot: { quotas: { seats: { hard: 1 } } } }),
        ORG_ID,
      ),
    ).toBe(1);
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'fresh', snapshot: { quotas: { seats: { hard: 0 } } } }),
        ORG_ID,
      ),
    ).toBe(0);
    // Malformed negative or fractional values fail open to null rather than crashing invite flows.
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'fresh', snapshot: { quotas: { seats: { hard: -1 } } } }),
        ORG_ID,
      ),
    ).toBeNull();
    expect(
      await resolveSeatHardLimit(
        async () => ({ kind: 'fresh', snapshot: { quotas: { seats: { hard: 2.5 } } } }),
        ORG_ID,
      ),
    ).toBeNull();
    // Unexpected adapter exceptions fail open per ADR-0053.
    expect(
      await resolveSeatHardLimit(async () => {
        throw new Error('billing timeout');
      }, ORG_ID),
    ).toBeNull();
  });

  it('registers kernel.member.invite.create and kernel.member.invite.accept once each with or without billingSnapshot', () => {
    const reader: SeatCeilingSnapshotReader = async () => ({
      kind: 'fresh',
      snapshot: { quotas: { seats: { hard: 5 } } },
    });

    for (const cmds of [buildKernelCommands(), buildKernelCommands({ billingSnapshot: reader })]) {
      const creates = cmds.filter((c) => c.name === 'kernel.member.invite.create');
      const accepts = cmds.filter((c) => c.name === 'kernel.member.invite.accept');
      expect(creates).toHaveLength(1);
      expect(accepts).toHaveLength(1);
    }
  });

  it('wires billing.snapshot cleanly in moduleDefinitions without breaking self-host or legacy Billing ports', () => {
    const config = loadConfig(BASE_ENV);
    const legacyBilling: Billing = { entitlements: async () => ['full'] };
    const customBilling: Billing = {
      entitlements: async () => ['full'],
      snapshot: async () => ({ kind: 'self_host' }),
    };

    for (const billing of [selfHostBilling, legacyBilling, customBilling]) {
      const defs = moduleDefinitions(config, billing);
      expect(defs.commands.filter((c) => c.name === 'kernel.member.invite.create')).toHaveLength(1);
      expect(defs.commands.filter((c) => c.name === 'kernel.member.invite.accept')).toHaveLength(1);
    }
  });

  it('maps QUOTA_EXCEEDED DomainError to 403 ORPCError with seats resource details', () => {
    const err = new DomainError(
      'QUOTA_EXCEEDED',
      403,
      'Tổ chức đã đạt giới hạn số thành viên của gói hiện tại (tối đa 5 chỗ, hiện có 5); hãy nâng cấp gói hoặc thu hồi lời mời chờ',
      { resource: 'seats', limit: 5, current: 5 },
    );
    expect(toORPCError(err)).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      message: err.message,
      data: { resource: 'seats', limit: 5, current: 5 },
    });
  });
});
