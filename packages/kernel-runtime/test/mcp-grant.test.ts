// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the shared requireMcpGrant helper (#8209).
import { describe, expect, it } from 'vitest';
import { DomainError, requireMcpGrant, type Actor, type McpGrant } from '../src/index.ts';

const COMPANY_GRANT: McpGrant = {
  grantId: 'grant-1',
  clientId: 'client-1',
  clientName: 'Test Client',
  scopes: ['ludy.read', 'ludy.engage.write'],
  kind: 'company',
};

const MEMBER_GRANT: McpGrant = {
  grantId: 'grant-2',
  clientId: 'client-2',
  clientName: 'Member Client',
  scopes: ['ludy.read'],
  kind: 'member',
};

const userActor = (mcp?: McpGrant): Actor => ({
  type: 'user',
  userId: 'user-1',
  aal: 'aal1',
  ...(mcp ? { mcp } : {}),
});

describe('requireMcpGrant', () => {
  it('accepts company and member grants when companyOnly is false', () => {
    expect(requireMcpGrant({ actor: userActor(COMPANY_GRANT) })).toBe(COMPANY_GRANT);
    expect(requireMcpGrant({ actor: userActor(MEMBER_GRANT) })).toBe(MEMBER_GRANT);
  });

  it('rejects non-user actors and non-MCP user actors', () => {
    const systemActor: Actor = { type: 'system', component: 'worker' };
    expect(() => requireMcpGrant({ actor: systemActor })).toThrow(DomainError);
    expect(() => requireMcpGrant({ actor: userActor() })).toThrow('Chỉ khách MCP mới dùng được truy vấn này');
  });

  it('rejects member grants when companyOnly is true', () => {
    expect(requireMcpGrant({ actor: userActor(COMPANY_GRANT) }, { companyOnly: true })).toBe(COMPANY_GRANT);
    expect(() => requireMcpGrant({ actor: userActor(MEMBER_GRANT) }, { companyOnly: true })).toThrow(
      'Chỉ khách MCP của công ty mới dùng được truy vấn này',
    );
  });

  it('enforces required scope when provided', () => {
    expect(requireMcpGrant({ actor: userActor(COMPANY_GRANT) }, { companyOnly: true, scope: 'ludy.engage.write' })).toBe(COMPANY_GRANT);
    const readOnlyCompany: McpGrant = { ...COMPANY_GRANT, scopes: ['ludy.read'] };
    expect(() => requireMcpGrant({ actor: userActor(readOnlyCompany) }, { companyOnly: true, scope: 'ludy.engage.write' })).toThrow(
      'Quyền kết nối MCP này không có quyền gửi yêu cầu Engage',
    );
    expect(() =>
      requireMcpGrant(
        { actor: userActor(readOnlyCompany) },
        { companyOnly: true, scope: 'ludy.social.draft', scopeMessage: 'Kết nối này không được phép dùng truy vấn soạn bài này' },
      ),
    ).toThrow('Kết nối này không được phép dùng truy vấn soạn bài này');
  });
});
