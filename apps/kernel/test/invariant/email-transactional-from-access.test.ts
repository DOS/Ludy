// SPDX-License-Identifier: AGPL-3.0-only
// Who may read `email.sender.transactional_from` (#12170): only the system (the mail worker). The runtime's own rule for a `system` query is run here on every kind of caller, with no database: a user of any
// role, an MCP grant, an org-chart agent, and a member's Vy (which has its own branch of the rule) are each refused with FORBIDDEN; the system is let through. The database test of the same query
// (../email-sender-transactional-from.db.test.ts) covers the user and the MCP grant against a real database. It sits in the invariant suite because it pins an authorization boundary.
import { describe, expect, it } from 'vitest';
import { Runtime, type Actor } from '@ludy/kernel-runtime';
import { emailQueries } from '@ludy/mod-email';

type Entered = Record<string, unknown>;
const def = emailQueries.find((q) => q.name === 'email.sender.transactional_from');
const authorize = (actor: Actor, entered: Entered): void =>
  (Runtime.prototype as unknown as { authorizeQuery: (this: object, d: unknown, a: Actor, e: Entered) => void }).authorizeQuery.call({}, def, actor, entered);
const refusal = (actor: Actor, entered: Entered): string | null => {
  try {
    authorize(actor, entered);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? 'OTHER';
  }
};

describe('email.sender.transactional_from is a system query', () => {
  it('is registered with system access', () => {
    expect(def?.access).toBe('system');
  });
  it('refuses a user of every role, an MCP grant, an agent and a member Vy, and lets the system through', () => {
    const user = { type: 'user', userId: 'u1', aal: 'aal1' } as const;
    for (const role of ['owner', 'admin', 'member', 'viewer']) expect(refusal(user, { role }), role).toBe('FORBIDDEN');
    const mcp = { ...user, mcp: { grantId: 'g1', clientId: 'c1', clientName: 'Test', scopes: ['ludy.read'], kind: 'company' as const } };
    expect(refusal(mcp, { role: 'owner' })).toBe('FORBIDDEN');
    expect(refusal({ type: 'agent', agentId: 'a1', runId: 'r1' }, { agent: { roleKey: 'finance' } })).toBe('FORBIDDEN');
    expect(refusal({ type: 'agent', agentId: 'a1', runId: 'r1', memberVy: true }, { memberVy: { role: 'owner' } })).toBe('FORBIDDEN');
    expect(refusal({ type: 'system', component: 'mail' }, {})).toBe(null);
  });
});
