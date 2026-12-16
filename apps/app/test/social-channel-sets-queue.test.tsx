// SPDX-License-Identifier: AGPL-3.0-only
// Channel Sets shared queue UI and per-channel inheritance/override controls (#9256) rendered in Vietnamese and English.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const C1 = '10000000-0000-4000-8000-000000000001';
const C2 = '10000000-0000-4000-8000-000000000002';
const SET_A = '20000000-0000-4000-8000-000000000001';
const SET_B = '20000000-0000-4000-8000-000000000002';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: state.current,
    errorMessage: String,
    takeOrgLeftNotice: () => null,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

const { ChannelSetsCard, QueueFollow } = await import('../src/components/social-channel-sets.tsx');

const SETS = [
  {
    id: SET_A,
    name: 'Brand A',
    connectionIds: [C1, C2],
    updatedAt: '2026-12-16T00:00:00.000Z',
    queue: { timeZone: 'Asia/Ho_Chi_Minh', slots: [{ weekday: 1, minute: 540 }, { weekday: 3, minute: 1200 }] },
    following: [C1],
  },
  {
    id: SET_B,
    name: 'Brand B',
    connectionIds: [C1],
    updatedAt: '2026-12-16T00:00:00.000Z',
    queue: { timeZone: 'Asia/Ho_Chi_Minh', slots: [{ weekday: 5, minute: 600 }] },
    following: [],
  },
];

function render(node: ReactNode, locale: 'vi' | 'en') {
  const qc = state.current;
  qc.clear();
  qc.setQueryData(['social', 'channelSets', 'list'], SETS);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('ChannelSetsCard and QueueFollow (#9256)', () => {
  beforeEach(() => state.current.clear());

  it('shows the shared queue follower summary on ChannelSetsCard in Vietnamese and English', () => {
    const channels = [
      { id: C1, provider: 'facebook_page', displayName: 'Page A' },
      { id: C2, provider: 'instagram', displayName: 'IG A' },
    ];
    const viHtml = render(<ChannelSetsCard channels={channels} canEdit />, 'vi');
    expect(viHtml).toContain('Brand A');
    expect(viHtml).toContain('Lịch đăng chung');
    expect(viHtml).toContain('2 khung giờ, 1/2 kênh đang theo lịch nhóm');

    const enHtml = render(<ChannelSetsCard channels={channels} canEdit={false} />, 'en');
    expect(enHtml).toContain('Shared posting schedule');
    expect(enHtml).toContain('2 slots, 1/2 channels following');
  });

  it('renders group inheritance badge and 1-click override/reset buttons in QueueFollow', () => {
    const inheritingVi = render(<QueueFollow connectionId={C1} followsSet={{ id: SET_A, name: 'Brand A' }} canEdit unsaved={false} />, 'vi');
    expect(inheritingVi).toContain('Đang dùng lịch theo nhóm: Brand A');
    expect(inheritingVi).toContain('Dùng lịch riêng');
    expect(inheritingVi).toContain('Dùng lịch theo nhóm: Brand B');

    const ownEn = render(<QueueFollow connectionId={C1} followsSet={null} canEdit unsaved={false} />, 'en');
    expect(ownEn).toMatch(/Channel.*own schedule/);
    expect(ownEn).toContain('Use the group schedule: Brand A');
    expect(ownEn).toContain('Use the group schedule: Brand B');

    const ungrouped = render(<QueueFollow connectionId="10000000-0000-4000-8000-000000000099" followsSet={null} canEdit unsaved={false} />, 'vi');
    expect(ungrouped).toBe('');
  });
});
