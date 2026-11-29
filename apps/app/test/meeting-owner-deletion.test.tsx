// SPDX-License-Identifier: AGPL-3.0-only
// The owner's meeting deletion section of the personal-data screen (#2703), rendered on the server: an owner sees every meeting of the
// org as date, recorder, visibility, status and retention dates with a delete per row, never a title; an admin does not see the section.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeetingOwnerList } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['meetings'] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: state.qc, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), getConfig: () => ({ modules: state.modules }) }));

const { setOrgModules } = await import('../src/lib/org-modules.ts');
const { PersonalDataPage } = await import('../src/routes/personal-data.tsx');

const RECORDER = '00000000-0000-7000-8000-0000000000b1';
const page: MeetingOwnerList = {
  items: [
    {
      id: '00000000-0000-7000-8000-0000000000c1',
      recorderUserId: RECORDER,
      startedAt: '2026-11-01T02:00:00.000Z',
      visibility: 'attendees',
      status: 'completed',
      audioRetentionDate: '2027-02-01',
      videoRetentionDate: '2026-12-01',
      textRetentionDate: null,
    },
  ],
  next: { afterStartedAt: '2026-11-01T02:00:00.000Z', afterId: '00000000-0000-7000-8000-0000000000c1' },
};

type OrgAppSeed = { id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean };

function render(
  locale: 'vi' | 'en',
  role: 'owner' | 'admin',
  options: { deployed?: string[]; orgModules?: readonly string[] | null; orgApps?: OrgAppSeed[] } = {},
): string {
  state.modules = options.deployed ?? ['meetings'];
  setOrgModules(options.orgModules ?? null);
  const qc = state.qc;
  qc.clear();
  qc.setQueryData(['org', 'get'], { role, members: [{ userId: RECORDER, displayName: 'Chị Lan', email: 'lan@example.test', role: 'member' }] });
  if (options.orgApps !== undefined) {
    qc.setQueryData(['org', 'apps'], { apps: options.orgApps, version: 2, canChange: true });
  }
  qc.setQueryData(['meetings', 'ownerList'], page);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PersonalDataPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('the owner meeting deletion section (#2703)', () => {
  afterEach(() => {
    state.modules = ['meetings'];
    setOrgModules(null);
  });

  it('shows an owner each meeting as metadata with a delete button, in Vietnamese', () => {
    const html = render('vi', 'owner');
    expect(html).toContain('data-testid="meeting-owner-deletion"');
    expect(html).toContain('Xóa cuộc họp');
    expect(html).toContain('Chị Lan');
    expect(html).toContain('Chỉ người tham dự');
    expect(html).toContain('Đã xong');
    expect(html).toContain('Chữ: giữ đến khi có người xóa');
    expect(html).toContain('Video: ');
    expect(html).toContain('Trang sau');
    expect(html.match(/data-testid="meeting-owner-row"/g)).toHaveLength(1);
  });

  it('labels the section in English', () => {
    const html = render('en', 'owner');
    expect(html).toContain('Meeting deletion');
    expect(html).toContain('Attendees only');
    expect(html).toContain('Text: kept until someone deletes it');
    expect(html).toContain('>Delete<');
  });

  it('is not shown to an admin', () => {
    expect(render('vi', 'admin')).not.toContain('data-testid="meeting-owner-deletion"');
  });

  it('stays visible and renders meetings for an owner when Meetings is turned off for the org (apps_off), while remaining hidden for admins (#3507)', () => {
    const orgApps: OrgAppSeed[] = [{ id: 'meetings', deployment: true, entitled: true, enabled: false, effective: false }];
    const vi = render('vi', 'owner', { deployed: ['meetings'], orgModules: ['kernel'], orgApps });
    expect(vi).toContain('data-testid="meeting-owner-deletion"');
    expect(vi).toContain('Xóa cuộc họp');
    expect(vi).toContain('Chị Lan');
    expect(vi.match(/data-testid="meeting-owner-row"/g)).toHaveLength(1);

    const en = render('en', 'owner', { deployed: ['meetings'], orgModules: ['kernel'], orgApps });
    expect(en).toContain('data-testid="meeting-owner-deletion"');
    expect(en).toContain('>Delete<');

    expect(render('vi', 'admin', { deployed: ['meetings'], orgModules: ['kernel'], orgApps })).not.toContain('data-testid="meeting-owner-deletion"');
  });

  it('is hidden when Meetings is not entitled in the org plan or not deployed (#3507)', () => {
    const notEntitled = render('vi', 'owner', {
      deployed: ['meetings'],
      orgModules: ['kernel'],
      orgApps: [{ id: 'meetings', deployment: true, entitled: false, enabled: true, effective: false }],
    });
    expect(notEntitled).not.toContain('data-testid="meeting-owner-deletion"');

    const notDeployed = render('vi', 'owner', {
      deployed: [],
      orgModules: ['kernel'],
      orgApps: [{ id: 'meetings', deployment: false, entitled: true, enabled: true, effective: false }],
    });
    expect(notDeployed).not.toContain('data-testid="meeting-owner-deletion"');
  });
});
