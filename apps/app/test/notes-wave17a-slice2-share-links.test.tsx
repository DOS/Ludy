// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17A Slice 2 (Refs #8344, Refs #8337): unit and SSR tests for public read-only note view (/-/note/:token),
// NoteShareDialog (private note refusal, expiry/OTP controls, active/revoked link list), helper parsers, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteShareLinkItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildPublicNoteShareUrl,
  noteShareTokenOfHash,
  parseNoteShareAllowedEmailsInput,
} from '../src/lib/note-share.ts';

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-mock-dialog>{children}</div> : null),
  DialogClose: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: vi.fn(),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  orpc: {
    notes: {
      shareLinks: {
        key: () => ['notes', 'shareLinks'],
        list: {
          queryOptions: () => ({ queryKey: ['notes', 'shareLinks', 'list'], queryFn: async () => [] }),
        },
      },
    },
  },
  queryClient: { invalidateQueries: vi.fn() },
}));

const { PublicNoteView } = await import('../src/routes/public-note.tsx');
const { NoteShareDialog } = await import('../src/components/note-share-dialog.tsx');

function renderWithProviders(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('note-share client helpers (#8344)', () => {
  it('builds /-/note/:token URLs and extracts valid 43-char tokens from location hashes', () => {
    const token = 'A'.repeat(43);
    expect(buildPublicNoteShareUrl('https://app.ludy.vn/', token)).toBe(`https://app.ludy.vn/-/note/${token}`);
    expect(noteShareTokenOfHash(`#${token}`)).toBe(token);
    expect(noteShareTokenOfHash('#too-short')).toBeNull();
  });

  it('parses comma/newline-separated allowlists and enforces valid emails and the 20-email cap', () => {
    expect(parseNoteShareAllowedEmailsInput('')).toEqual({ ok: true, emails: null });
    expect(parseNoteShareAllowedEmailsInput('Alice@Example.COM, bob@example.com\nalice@example.com')).toEqual({
      ok: true,
      emails: ['alice@example.com', 'bob@example.com'],
    });
    expect(parseNoteShareAllowedEmailsInput('not-an-email')).toEqual({ ok: false, reason: 'invalid' });
    const tooMany = Array.from({ length: 21 }, (_, i) => `u${i}@example.com`).join(',');
    expect(parseNoteShareAllowedEmailsInput(tooMany)).toEqual({ ok: false, reason: 'tooMany' });
  });
});

describe('PublicNoteView (#8344)', () => {
  it('renders opaque not-found alert without leaking reason', () => {
    const html = renderWithProviders('vi', <PublicNoteView state={{ kind: 'invalid' }} />);
    expect(html).toContain('data-testid="public-note-invalid"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Liên kết ghi chú này không hợp lệ, đã hết hạn hoặc đã bị thu hồi.');
  });

  it('renders 6-digit email OTP gate without showing any note content', () => {
    const html = renderWithProviders(
      'vi',
      <PublicNoteView
        state={{
          kind: 'ok',
          view: {
            requiresEmailOtp: true,
            org: 'Công ty ABC',
            expiresAt: '2027-06-01T00:00:00.000Z',
          },
        }}
        token={'B'.repeat(43)}
      />,
    );
    expect(html).toContain('data-testid="public-note-otp-gate"');
    expect(html).toContain('data-testid="public-note-otp-email-input"');
    expect(html).toContain('Công ty ABC');
    expect(html).not.toContain('data-testid="public-note-content"');
  });

  it('renders read-only Markdown content safely with no raw HTML execution', () => {
    const html = renderWithProviders(
      'en',
      <PublicNoteView
        state={{
          kind: 'ok',
          view: {
            requiresEmailOtp: false,
            org: 'Acme Co',
            title: 'Public Handbook',
            body: '# Welcome\n\n<script>alert(1)</script>\n\n**Read only** guide.',
            tags: ['sop'],
            updatedAt: '2026-12-12T10:00:00.000Z',
            expiresAt: '2027-01-12T10:00:00.000Z',
          },
        }}
      />,
    );
    expect(html).toContain('data-testid="public-note-content"');
    expect(html).toContain('Public Handbook');
    expect(html).toContain('Acme Co');
    expect(html).toContain('#sop');
    expect(html).toContain('<strong>Read only</strong>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('NoteShareDialog (#8344)', () => {
  it('blocks private notes with a clear explanation', () => {
    const html = renderWithProviders(
      'vi',
      <NoteShareDialog
        open
        onOpenChange={vi.fn()}
        slug="demo"
        noteId="01900000-0000-7000-8000-000000000001"
        noteVisibility="private"
        linksOverride={[]}
      />,
    );
    expect(html).toContain('data-testid="note-share-private-blocked"');
    expect(html).toContain('data-close-label="Đóng"');
    expect(html).not.toContain('data-testid="note-share-create-form"');
  });

  it('renders share form and active/revoked link list for shared org notes', () => {
    const links: NoteShareLinkItem[] = [
      {
        id: '01900000-0000-7000-8000-000000000011',
        noteId: '01900000-0000-7000-8000-000000000001',
        requireOtp: true,
        allowedEmails: ['a@example.com'],
        expiresAt: '2027-06-01T00:00:00.000Z',
        revokedAt: null,
        createdBy: '01900000-0000-7000-8000-000000000099',
        createdAt: '2026-12-12T08:00:00.000Z',
        updatedAt: '2026-12-12T08:00:00.000Z',
        active: true,
      },
      {
        id: '01900000-0000-7000-8000-000000000012',
        noteId: '01900000-0000-7000-8000-000000000001',
        requireOtp: false,
        allowedEmails: null,
        expiresAt: null,
        revokedAt: '2026-12-12T09:00:00.000Z',
        createdBy: '01900000-0000-7000-8000-000000000099',
        createdAt: '2026-12-11T08:00:00.000Z',
        updatedAt: '2026-12-12T09:00:00.000Z',
        active: false,
      },
    ];
    const html = renderWithProviders(
      'vi',
      <NoteShareDialog
        open
        onOpenChange={vi.fn()}
        slug="demo"
        noteId="01900000-0000-7000-8000-000000000001"
        noteVisibility="org"
        linksOverride={links}
      />,
    );
    expect(html).toContain('data-testid="note-share-create-form"');
    expect(html).toContain('data-testid="note-share-expiry-select"');
    expect(html).toContain('data-testid="note-share-otp-checkbox"');
    expect(html).toContain('data-testid="note-share-revoke-01900000-0000-7000-8000-000000000011"');
    expect(html).not.toContain('data-testid="note-share-revoke-01900000-0000-7000-8000-000000000012"');
  });
});

describe('notes.publicShare & publicNote EN/VI i18n parity (#8344)', () => {
  it('keeps identical non-empty keys in VI and EN with zero em/en dashes', () => {
    for (const [section, viObj, enObj] of [
      ['notes.publicShare', viMessages.notes.publicShare, en.notes.publicShare],
      ['publicNote', viMessages.publicNote, en.publicNote],
    ] as const) {
      expect(Object.keys(viObj).sort(), section).toEqual(Object.keys(enObj).sort());
      for (const [k, v] of Object.entries(viObj)) {
        expect(v.trim().length, `vi ${section}.${k}`).toBeGreaterThan(0);
        expect(v, `vi ${section}.${k} no em/en dash`).not.toMatch(/[—–]/);
      }
      for (const [k, v] of Object.entries(enObj)) {
        expect(v.trim().length, `en ${section}.${k}`).toBeGreaterThan(0);
        expect(v, `en ${section}.${k} no em/en dash`).not.toMatch(/[—–]/);
      }
    }
  });
});
