// SPDX-License-Identifier: AGPL-3.0-only
// The commands of quote acceptance and the sales order (#2696, ADR-0050) are a person's: no agent may run one (the ADR-0029 allowlist is `agent` on a command, and it is absent
// on all of them), each is R1 and internal (nothing posted, no stock moved, nothing sent), and the three that write are the writers' (owners, admins, members), not a viewer's.
import { describe, expect, it } from 'vitest';
import { zSalesOrderDeliver, zSalesOrderUndeliver } from '@ludy/kernel-contract';
import { quoteAccept, quoteDecline, salesOrderCancel, salesOrderCommands, salesOrderConfirm, salesOrderCreateDirect, salesOrderDeliver, salesOrderGet, salesOrderHandoff, salesOrderList, salesOrderQueries, salesOrderUndeliver } from '../src/sales-orders.ts';
import { crmCommands, crmQueries } from '../src/index.ts';

describe('the sales order commands', () => {
  it('lists every command and query of the step in the module', () => {
    expect(salesOrderCommands.map((c) => c.name)).toEqual([
      'crm.quote.accept',
      'crm.quote.decline',
      'crm.quote.public_accept_finalize',
      'crm.quote.public_accept_recover',
      'crm.quote.public_decline_finalize',
      'crm.sales_order.create_direct',
      'crm.sales_order.confirm',
      'crm.sales_order.finalize_self_service',
      'crm.sales_order.cancel',
      'crm.sales_order.deliver',
      'crm.sales_order.undeliver',
    ]);
    expect(salesOrderQueries.map((q) => q.name)).toEqual(['crm.sales_order.get', 'crm.sales_order.list', 'crm.deal.sales_orders', 'crm.sales_order.handoff', 'crm.sales_order.commission_facts']);
    for (const command of salesOrderCommands) expect(crmCommands).toContain(command);
    for (const query of salesOrderQueries) expect(crmQueries).toContain(query);
  });

  it('lets no agent run a command or a query of it', () => {
    for (const unit of [...salesOrderCommands, ...salesOrderQueries]) expect((unit as { agent?: unknown }).agent, unit.name).toBeUndefined();
  });

  it('makes each command R1 and internal, for owners, admins and members only', () => {
    for (const command of [quoteAccept, quoteDecline, salesOrderCreateDirect, salesOrderConfirm, salesOrderCancel, salesOrderDeliver, salesOrderUndeliver]) {
      expect(command.risk, command.name).toBe('R1');
      expect(command.sideEffect, command.name).toBe('internal');
      expect([...command.access].sort(), command.name).toEqual(['admin', 'member', 'owner']);
    }
  });

  it('lets everyone read orders, viewers included', () => {
    for (const query of [salesOrderGet, salesOrderList, salesOrderHandoff]) expect([...query.access].sort(), query.name).toEqual(['admin', 'member', 'owner', 'viewer']);
  });

  it('validates partial delivery quantity and exact deliveryId inputs (#11937)', () => {
    const orderId = '00000000-0000-4000-8000-000000000001';
    const deliveryId = '00000000-0000-4000-8000-000000000002';
    expect(zSalesOrderDeliver.safeParse({ orderId, lineNo: 1 }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId, lineNo: 1, quantity: '10' }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId, lineNo: 1, quantity: '0.125' }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId, lineNo: 1, quantity: '1.123456' }).success).toBe(true);
    for (const bad of ['', '0', '0.0', '-5', '1.1234567', 'abc', '1e3', ' 10 ', '\u200b10', '\ufeff10', '10\n', 10]) {
      expect(zSalesOrderDeliver.safeParse({ orderId, lineNo: 1, quantity: bad }).success, String(bad)).toBe(false);
    }
    expect(zSalesOrderUndeliver.safeParse({ orderId, lineNo: 1 }).success).toBe(true);
    expect(zSalesOrderUndeliver.safeParse({ orderId, lineNo: 1, deliveryId }).success).toBe(true);
    expect(zSalesOrderUndeliver.safeParse({ orderId, lineNo: 1, deliveryId: 'not-a-uuid' }).success).toBe(false);
  });
});
