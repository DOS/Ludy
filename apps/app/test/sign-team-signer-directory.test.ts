// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 43A (#12484): Workspace Team Member Picker in Signer Directory.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import enSignChunk from '../src/i18n/chunks/en/sign.ts';
import viSignChunk from '../src/i18n/chunks/vi/sign.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      h(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const {
  SignerPanel,
  isSignerWorkspaceMemberRole,
  mergeSignerDirectoryOptions,
} = await import('../src/components/sign/signer-panel.tsx');
const { CloneEnvelopeDialog } = await import('../src/components/sign/clone-envelope-dialog.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        children: node,
      }),
    ),
  );
}

function makeSigner(overrides: Partial<SignSignerRecord> = {}): SignSignerRecord {
  return {
    id: '01900000-0000-7000-8000-000000012401',
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: null,
    name: 'Nguyen Van An',
    email: 'an@example.com',
    phone: '0900000001',
    deliveryMode: 'email',
    requireEmailOtp: false,
    hasPasscode: false,
    status: 'pending',
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    preExpiryRemindedAt: null,
    preExpiryRemindStatus: null,
    autoReminderCount: 0,
    lastAutoRemindedAt: null,
    delegatedFromName: null,
    delegatedFromEmail: null,
    userId: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

describe('eSign Wave 43A: Workspace Team Member Picker in Signer Directory (#12484)', () => {
  it('merges active workspace members and deduplicates cleanly against past signers and CRM contacts', () => {
    const merged = mergeSignerDirectoryOptions(
      [
        { name: 'Nguyen Van An', email: 'an@example.com', phone: '0900000001' },
        { name: 'Tran Thi Bich', email: 'bich@example.org', phone: null },
      ],
      [
        { name: 'Tran Thi Bich', email: 'BICH@EXAMPLE.ORG', phone: '0900000005' },
        { name: 'Le Minh Tuan', email: 'tuan@example.com', phone: '0900000003' },
        { name: 'Pham Quoc Bao', email: 'bao@example.org', phone: '0900000004' },
      ],
      [
        { userId: 'u-1', displayName: 'Nguyen Van An', email: 'AN@EXAMPLE.COM', role: 'owner' },
        { userId: 'u-2', displayName: 'Le Minh Tuan', email: 'tuan@example.com', role: 'admin' },
        { userId: 'u-3', displayName: 'Vo Thi Lan', email: 'lan@example.com', role: 'member' },
        { userId: 'u-4', displayName: null, email: 'ops@example.com', role: 'viewer' },
        { userId: 'u-5', displayName: 'Duplicate Lan', email: 'LAN@EXAMPLE.COM', role: 'member' },
        { userId: 'u-6', displayName: '   ', email: '   ', role: 'member' },
      ],
    );

    expect(merged).toHaveLength(6);

    // Past signer who is also an active team member is deduplicated, tagged as team, and keeps phone.
    expect(merged[0]).toMatchObject({
      name: 'Nguyen Van An',
      email: 'an@example.com',
      phone: '0900000001',
      source: 'team',
      memberRole: 'owner',
    });

    // External past signer stays tagged as past and backfills missing phone from matching CRM contact.
    expect(merged[1]).toMatchObject({
      name: 'Tran Thi Bich',
      email: 'bich@example.org',
      phone: '0900000005',
      source: 'past',
    });

    // CRM contact who is also an active team member is deduplicated, tagged as team, and keeps phone.
    expect(merged[2]).toMatchObject({
      name: 'Le Minh Tuan',
      email: 'tuan@example.com',
      phone: '0900000003',
      source: 'team',
      memberRole: 'admin',
    });

    // External CRM contact stays tagged as crm.
    expect(merged[3]).toMatchObject({
      name: 'Pham Quoc Bao',
      email: 'bao@example.org',
      source: 'crm',
    });

    // Pure workspace members are appended with team source and role; null displayName falls back to email.
    expect(merged[4]).toMatchObject({
      name: 'Vo Thi Lan',
      email: 'lan@example.com',
      phone: null,
      source: 'team',
      memberRole: 'member',
    });
    expect(merged[5]).toMatchObject({
      name: 'ops@example.com',
      email: 'ops@example.com',
      phone: null,
      source: 'team',
      memberRole: 'viewer',
    });
  });

  it('validates known workspace member roles safely', () => {
    expect(isSignerWorkspaceMemberRole('owner')).toBe(true);
    expect(isSignerWorkspaceMemberRole('admin')).toBe(true);
    expect(isSignerWorkspaceMemberRole('member')).toBe(true);
    expect(isSignerWorkspaceMemberRole('viewer')).toBe(true);
    expect(isSignerWorkspaceMemberRole('custom')).toBe(false);
    expect(isSignerWorkspaceMemberRole(null)).toBe(false);
    expect(isSignerWorkspaceMemberRole(undefined)).toBe(false);
  });

  it('renders SignerPanel directory quick-pick toggle when only team members are provided (VI and EN)', () => {
    const teamOptions = mergeSignerDirectoryOptions([], [], [
      { userId: 'u-1', displayName: 'Vo Thi Lan', email: 'lan@example.com', role: 'admin' },
    ]);

    const viHtml = renderWithIntl(
      createElement(SignerPanel, {
        envelopeStatus: 'draft',
        routingMode: 'sequential',
        signers: [],
        activeSignerId: null,
        directoryOptions: teamOptions,
        orgSlug: 'acme',
        onSelectSigner: () => {},
        onChangeRoutingMode: () => {},
        onAddSigner: async () => {},
        onRemoveSigner: async () => {},
        onMoveSigner: async () => {},
      }),
      'vi',
    );
    expect(viHtml).toContain('data-testid="signer-directory-toggle"');
    expect(viHtml).toContain('Chọn từ danh bạ');
    expect(viHtml).toContain('max-md:min-h-11');

    const enHtml = renderWithIntl(
      createElement(SignerPanel, {
        envelopeStatus: 'draft',
        routingMode: 'sequential',
        signers: [],
        activeSignerId: null,
        directoryOptions: teamOptions,
        orgSlug: 'acme',
        onSelectSigner: () => {},
        onChangeRoutingMode: () => {},
        onAddSigner: async () => {},
        onRemoveSigner: async () => {},
        onMoveSigner: async () => {},
      }),
      'en',
    );
    expect(enHtml).toContain('data-testid="signer-directory-toggle"');
    expect(enHtml).toContain('Pick from directory');
  });

  it('renders CloneEnvelopeDialog cleanly with team directory options', () => {
    const teamOptions = mergeSignerDirectoryOptions([], [], [
      { userId: 'u-1', displayName: 'Vo Thi Lan', email: 'lan@example.com', role: 'admin' },
    ]);

    const html = renderWithIntl(
      createElement(CloneEnvelopeDialog, {
        open: true,
        onOpenChange: () => {},
        envelopeId: '01900000-0000-7000-8000-000000012484',
        envelopeTitle: 'Bien ban ban giao noi bo',
        canDuplicate: true,
        documentCount: 1,
        signers: [makeSigner()],
        fields: [],
        directoryOptions: teamOptions,
        onCompleted: () => {},
      }),
      'vi',
    );
    expect(html).toContain('data-testid="sign-clone-envelope-dialog"');
    expect(html).toContain('data-testid="sign-clone-replace-01900000-0000-7000-8000-000000012401"');
  });

  it('ships bilingual VI/EN team directory keys in catalogs and extracted sign chunks without em dashes', () => {
    const viSign = viCatalog.sign;
    const enSign = en.sign;

    expect(viSign.signer.directorySourceTeam).toBe('Nội bộ');
    expect(enSign.signer.directorySourceTeam).toBe('Team');
    expect(viSign.cloneDialog.directorySourceTeam).toBe('Nội bộ');
    expect(enSign.cloneDialog.directorySourceTeam).toBe('Team');

    expect(viSign.signer.directoryMemberRoles).toEqual({
      owner: 'Chủ sở hữu',
      admin: 'Quản trị',
      member: 'Thành viên',
      viewer: 'Chỉ xem',
    });
    expect(enSign.signer.directoryMemberRoles).toEqual({
      owner: 'Owner',
      admin: 'Admin',
      member: 'Member',
      viewer: 'Viewer',
    });

    const viExtracted = (viSignChunk as { sign: typeof viSign }).sign;
    const enExtracted = (enSignChunk as { sign: typeof enSign }).sign;
    expect(viExtracted.signer.directorySourceTeam).toBe('Nội bộ');
    expect(enExtracted.signer.directorySourceTeam).toBe('Team');

    const allStrings = [
      viSign.signer.directorySourceTeam,
      viSign.signer.directorySearchPlaceholder,
      viSign.cloneDialog.directorySourceTeam,
      ...Object.values(viSign.signer.directoryMemberRoles),
      enSign.signer.directorySourceTeam,
      enSign.signer.directorySearchPlaceholder,
      enSign.cloneDialog.directorySourceTeam,
      ...Object.values(enSign.signer.directoryMemberRoles),
    ];
    for (const text of allStrings) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toContain('\u2013');
    }
  });
});
