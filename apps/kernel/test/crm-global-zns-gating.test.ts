// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for global-org MCP ZNS proposal gating (#11197):
// Ensures Dy/Vy booking and order ZNS proposal tools refuse global orgs without an active Zalo OA
// before surfacing VN-only VND cap setup prompts or creating pending ZNS proposals, while keeping
// vn orgs (and global orgs with an active Zalo OA channel) unchanged.
import { describe, expect, it } from 'vitest';
import type { McpZnsStatus } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';

const BOOKING_ID = '00000000-0000-4000-8000-000000000001';
const ORDER_ID = '00000000-0000-4000-8000-000000000002';

const dyActor: UserActor = {
  type: 'user',
  userId: 'u1',
  aal: 'aal1',
  mcp: { grantId: 'g1', clientId: 'dy', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
};

function makeRuntime(opts: { localizationPack: 'vn' | 'global'; znsStatus: McpZnsStatus }) {
  const executed: Array<{ name: string; input: unknown }> = [];
  const runtime = {
    query: async (name: string) => {
      if (name === 'kernel.mcp.about') {
        return {
          orgName: opts.localizationPack === 'global' ? 'Global Co' : 'VN Co',
          countryCode: opts.localizationPack === 'global' ? 'US' : 'VN',
          localizationPack: opts.localizationPack,
          baseCurrency: opts.localizationPack === 'global' ? 'USD' : 'VND',
          clientName: 'Dy',
          scopes: ['ludy.read', 'ludy.engage.write'],
        };
      }
      if (name === 'crm.mcp.zns_status') {
        return opts.znsStatus;
      }
      throw new Error(`Unexpected query: ${name}`);
    },
    execute: async (name: string, input: unknown) => {
      executed.push({ name, input });
      return { proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' };
    },
  } as unknown as Runtime;
  return { runtime, executed };
}

const unconfiguredZns: McpZnsStatus = {
  configured: false,
  channelActive: false,
  bookingRemindersEnabled: false,
  enabledOrderNoticeTypes: [],
  monthKey: '2026-12',
  monthlyCapVnd: null,
  spentVnd: '0.00',
  remainingVnd: '0.00',
  sentCount: 0,
  queuedCount: 0,
  failedCount: 0,
  unknownCount: 0,
  orderNoticeCostsVnd: { order_confirmed: null, order_shipped: null, order_delivered: null },
};

const activeZns: McpZnsStatus = {
  configured: true,
  channelActive: true,
  bookingRemindersEnabled: true,
  enabledOrderNoticeTypes: ['order_confirmed'],
  monthKey: '2026-12',
  monthlyCapVnd: '100000.00',
  spentVnd: '0.00',
  remainingVnd: '100000.00',
  sentCount: 0,
  queuedCount: 0,
  failedCount: 0,
  unknownCount: 0,
  orderNoticeCostsVnd: { order_confirmed: '350.00', order_shipped: null, order_delivered: null },
};

describe('MCP ZNS proposal gating for global orgs (#11197)', () => {
  it('refuses ludy_booking_zns_remind and ludy_order_zns_notify for global orgs without active Zalo OA without VN setup prompts', async () => {
    const { runtime, executed } = makeRuntime({ localizationPack: 'global', znsStatus: unconfiguredZns });
    const tools = toolsFor(runtime, dyActor, 'org-global', new DraftBudget(), new McpWriteBudget());
    const bookingTool = tools.find((t) => t.name === 'ludy_booking_zns_remind');
    const orderTool = tools.find((t) => t.name === 'ludy_order_zns_notify');

    await expect(bookingTool?.read({ bookingId: BOOKING_ID })).rejects.toMatchObject({
      code: 'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG',
      status: 409,
    });
    await expect(orderTool?.read({ orderId: ORDER_ID, noticeType: 'order_confirmed' })).rejects.toMatchObject({
      code: 'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG',
      status: 409,
    });
    expect(executed).toHaveLength(0);
  });

  it('keeps VN setup error for unconfigured vn orgs and allows configured vn or active-Zalo global orgs', async () => {
    const vnUnconfigured = makeRuntime({ localizationPack: 'vn', znsStatus: unconfiguredZns });
    const vnTools = toolsFor(vnUnconfigured.runtime, dyActor, 'org-vn', new DraftBudget(), new McpWriteBudget());
    const vnOrderTool = vnTools.find((t) => t.name === 'ludy_order_zns_notify');
    await expect(vnOrderTool?.read({ orderId: ORDER_ID, noticeType: 'order_confirmed' })).rejects.toMatchObject({
      code: 'ORDER_ZNS_CAP_NOT_CONFIGURED',
      status: 409,
    });

    const globalActiveUnconfigured = makeRuntime({
      localizationPack: 'global',
      znsStatus: { ...unconfiguredZns, channelActive: true },
    });
    const globalActiveTools = toolsFor(globalActiveUnconfigured.runtime, dyActor, 'org-global-active', new DraftBudget(), new McpWriteBudget());
    await expect(
      globalActiveTools.find((t) => t.name === 'ludy_order_zns_notify')?.read({ orderId: ORDER_ID, noticeType: 'order_confirmed' }),
    ).rejects.toMatchObject({
      code: 'ORDER_ZNS_CAP_NOT_CONFIGURED',
      status: 409,
    });
    await expect(
      globalActiveTools.find((t) => t.name === 'ludy_booking_zns_remind')?.read({ bookingId: BOOKING_ID }),
    ).resolves.toMatchObject({ status: 'pending' });
    expect(globalActiveUnconfigured.executed).toHaveLength(1);

    for (const pack of ['vn', 'global'] as const) {
      const { runtime, executed } = makeRuntime({ localizationPack: pack, znsStatus: activeZns });
      const tools = toolsFor(runtime, dyActor, `org-${pack}`, new DraftBudget(), new McpWriteBudget());
      const bookingTool = tools.find((t) => t.name === 'ludy_booking_zns_remind');
      const orderTool = tools.find((t) => t.name === 'ludy_order_zns_notify');

      await expect(bookingTool?.read({ bookingId: BOOKING_ID })).resolves.toMatchObject({ status: 'pending' });
      await expect(orderTool?.read({ orderId: ORDER_ID, noticeType: 'order_confirmed' })).resolves.toMatchObject({
        status: 'pending',
      });
      expect(executed).toHaveLength(2);
    }
  });
});
