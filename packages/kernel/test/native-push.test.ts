// SPDX-License-Identifier: AGPL-3.0-only
// Native push constants, contract validation, and command/query registry exports (#4883, ADR-0059).
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type Transaction } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { QueryContext } from '@ludy/kernel-runtime';
import { zNativePushRegister, zNativePushUnregister } from '@ludy/kernel-contract';
import {
  NATIVE_PUSH_DEVICE_LIMIT,
  NATIVE_PUSH_FAILURE_LIMIT,
  NATIVE_PUSH_KINDS,
  NATIVE_PUSH_MAX_AGE_HOURS,
  kernelCommands,
  kernelQueries,
  nativePushCommands,
  nativePushDevices,
  nativePushQueries,
  nativePushTargets,
  recordNativePushDelivery,
  registerNativePushDevice,
  unregisterNativePushDevice,
} from '../src/index.ts';

const VALID_ID = '01950000-0000-7000-8000-000000000001';
const ORG_ID = '01950000-0000-7000-8000-000000000010';
const USER_ID = '01950000-0000-7000-8000-000000000020';
const SUBJECT_ID = '01950000-0000-7000-8000-000000000030';
const DEVICE_ID = '01950000-0000-7000-8000-000000000040';

function createMockTargetsContext(options: {
  kind?: string;
  command: string;
  installed: (module: string) => boolean;
  appsOff?: string[];
  queriesSeen?: string[];
}): QueryContext {
  const baseDriver = new DummyDriver();
  const trx = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        ...baseDriver,
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiledQuery: CompiledQuery) => {
            const q = compiledQuery.sql.toLowerCase();
            options.queriesSeen?.push(q);
            if (q.includes('ludy_kernel.native_push_targets')) {
              return {
                rows: [
                  {
                    user_id: USER_ID,
                    org_slug: 'acme',
                    kind: options.kind ?? 'kernel.approval_waiting',
                    subject_id: SUBJECT_ID,
                    device_id: DEVICE_ID,
                    generation: 1,
                    platform: 'apns',
                    token: 'apns-token-unit-test',
                    session_valid: true,
                  },
                ] as unknown as R[],
              };
            }
            if (q.includes('from "ludy_kernel"."proposal"')) {
              return {
                rows: [
                  {
                    command: options.command,
                    status: 'pending',
                    eligible_approvers: [USER_ID],
                    authors: [],
                    co_authors: [],
                  },
                ] as unknown as R[],
              };
            }
            if (q.includes('from "ludy_kernel"."tenant"')) {
              return {
                rows: [{ apps_off: options.appsOff ?? [] }] as unknown as R[],
              };
            }
            if (q.includes('ludy_kernel.approval_preset')) {
              return {
                rows: [{ approval_preset: 'accountant', approval_policy_version: 1, ledger_chief_accountant_only: true }] as unknown as R[],
              };
            }
            if (q.includes('from "ludy_kernel"."tenant_member"')) {
              return {
                rows: [{ user_id: USER_ID, role: 'owner' }] as unknown as R[],
              };
            }
            return { rows: [] as R[] };
          },
          streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
            yield { rows: [] };
          },
        }),
        beginTransaction: async () => undefined,
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
    },
  }) as unknown as Transaction<Database>;

  return {
    trx,
    orgId: ORG_ID,
    actor: { type: 'system', component: 'native-push.unit-test' },
    role: null,
    query: async () => ({ status: 'not_installed', module: 'unknown' }),
    reviserOf: () => null,
    agent: null,
    memberVy: null,
    installed: options.installed,
    command: () => null,
    open: async () => {
      throw new Error('unexpected open');
    },
    openMany: async () => {
      throw new Error('unexpected openMany');
    },
  };
}

describe('native push kernel definitions and contract schemas', () => {
  it('exports expected notification kinds, limits, risk tags, and registries', () => {
    expect(NATIVE_PUSH_KINDS).toEqual([
      'kernel.conversation_new',
      'kernel.approval_waiting',
      'hr.approval_waiting',
      'hr.attendance_reminder',
      'hr.timesheet_published',
      'hr.shift_published',
      'hr.payslip_published',
    ]);
    expect(NATIVE_PUSH_DEVICE_LIMIT).toBe(10);
    expect(NATIVE_PUSH_FAILURE_LIMIT).toBe(10);
    expect(NATIVE_PUSH_MAX_AGE_HOURS).toBe(24);

    expect(registerNativePushDevice.risk).toBe('R2');
    expect(registerNativePushDevice.sideEffect).toBe('external');
    expect(unregisterNativePushDevice.risk).toBe('R1');
    expect(recordNativePushDelivery.access).toBe('system');
    expect(nativePushDevices.access).toEqual(['owner', 'admin', 'member', 'viewer']);
    expect(nativePushTargets.access).toBe('system');

    expect(nativePushCommands).toEqual([registerNativePushDevice, unregisterNativePushDevice, recordNativePushDelivery]);
    expect(nativePushQueries).toEqual([nativePushDevices, nativePushTargets]);

    const commands = new Set(kernelCommands);
    for (const cmd of nativePushCommands) expect(commands.has(cmd)).toBe(true);

    const queries = new Set(kernelQueries({ inboundDomain: null }));
    for (const q of nativePushQueries) expect(queries.has(q)).toBe(true);
  });

  it('validates registration tokens and unregister selectors strictly', () => {
    expect(
      zNativePushRegister.parse({
        platform: 'apns',
        token: '  apns-device-token-test  ',
        label: '  iPhone 15  ',
      }),
    ).toEqual({
      platform: 'apns',
      token: 'apns-device-token-test',
      label: 'iPhone 15',
    });

    expect(() => zNativePushRegister.parse({ platform: 'webpush', token: 'test-device-token' })).toThrow();
    expect(() => zNativePushRegister.parse({ platform: 'fcm', token: 'too-short' })).toThrow();
    expect(() => zNativePushRegister.parse({ platform: 'fcm', token: 'token with spaces test' })).toThrow();
    expect(() => zNativePushRegister.parse({ platform: 'fcm', token: 'apns-token-\0-invalid' })).toThrow();
    expect(() => zNativePushRegister.parse({ platform: 'fcm', token: 'test-device-token', label: 'Phone\0One' })).toThrow();
    expect(() => zNativePushRegister.parse({ platform: 'apns', token: 'test-device-token', extra: true })).toThrow();

    expect(zNativePushUnregister.parse({ id: VALID_ID })).toEqual({ id: VALID_ID });
    expect(zNativePushUnregister.parse({ current: true })).toEqual({ current: true });
    expect(zNativePushUnregister.parse({ platform: 'fcm', token: '  test-device-token  ' })).toEqual({
      platform: 'fcm',
      token: 'test-device-token',
    });
    expect(() => zNativePushUnregister.parse({ platform: 'fcm', token: 'apns-token-\0-invalid' })).toThrow();
    expect(() => zNativePushUnregister.parse({ current: false })).toThrow();
    expect(() => zNativePushUnregister.parse({ id: 'bad-id' })).toThrow();
  });

  it('suppresses approval targets when the proposal app is uninstalled at deployment level or switched off per org', async () => {
    const uninstalledSeen: string[] = [];
    const uninstalledCtx = createMockTargetsContext({
      command: 'ads.write.enable',
      installed: (module) => module !== 'ads',
      appsOff: [],
      queriesSeen: uninstalledSeen,
    });
    expect(await nativePushTargets.handler(uninstalledCtx, { notificationId: VALID_ID })).toBeNull();
    expect(uninstalledSeen.some((q) => q.includes('from "ludy_kernel"."tenant"'))).toBe(false);

    const switchedOffSeen: string[] = [];
    const switchedOffCtx = createMockTargetsContext({
      command: 'ads.write.enable',
      installed: () => true,
      appsOff: ['ads'],
      queriesSeen: switchedOffSeen,
    });
    expect(await nativePushTargets.handler(switchedOffCtx, { notificationId: VALID_ID })).toBeNull();
    expect(switchedOffSeen.some((q) => q.includes('from "ludy_kernel"."tenant"'))).toBe(true);

    const kernelCmdSeen: string[] = [];
    const kernelCmdCtx = createMockTargetsContext({
      command: 'kernel.unmapped.command',
      installed: () => false,
      appsOff: [],
      queriesSeen: kernelCmdSeen,
    });
    expect(await nativePushTargets.handler(kernelCmdCtx, { notificationId: VALID_ID })).toBeNull();
    expect(kernelCmdSeen.some((q) => q.includes('from "ludy_kernel"."tenant"'))).toBe(true);

    const enabledCtx = createMockTargetsContext({
      command: 'ads.write.enable',
      installed: (module) => module === 'ads',
      appsOff: [],
    });
    expect(await nativePushTargets.handler(enabledCtx, { notificationId: VALID_ID })).toEqual({
      orgSlug: 'acme',
      kind: 'kernel.approval_waiting',
      subjectId: SUBJECT_ID,
      targets: [
        {
          deviceId: DEVICE_ID,
          generation: 1,
          platform: 'apns',
          token: 'apns-token-unit-test',
          sessionValid: true,
        },
      ],
    });
  });

  it('suppresses hr.* native push targets when hr is uninstalled or switched off per org (#9727)', async () => {
    const uninstalledCtx = createMockTargetsContext({
      kind: 'hr.payslip_published',
      command: 'hr.payroll.run.approve',
      installed: (module) => module !== 'hr',
      appsOff: [],
    });
    expect(await nativePushTargets.handler(uninstalledCtx, { notificationId: VALID_ID })).toBeNull();

    const switchedOffCtx = createMockTargetsContext({
      kind: 'hr.payslip_published',
      command: 'hr.payroll.run.approve',
      installed: () => true,
      appsOff: ['hr'],
    });
    expect(await nativePushTargets.handler(switchedOffCtx, { notificationId: VALID_ID })).toBeNull();

    const enabledCtx = createMockTargetsContext({
      kind: 'hr.payslip_published',
      command: 'hr.payroll.run.approve',
      installed: (module) => module === 'hr',
      appsOff: [],
    });
    expect(await nativePushTargets.handler(enabledCtx, { notificationId: VALID_ID })).toEqual({
      orgSlug: 'acme',
      kind: 'hr.payslip_published',
      subjectId: SUBJECT_ID,
      targets: [
        {
          deviceId: DEVICE_ID,
          generation: 1,
          platform: 'apns',
          token: 'apns-token-unit-test',
          sessionValid: true,
        },
      ],
    });
  });
});
