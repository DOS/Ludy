// SPDX-License-Identifier: AGPL-3.0-only
// UI helpers, i18n parity, coworker guardrails, and AI_FEATURE_NAMES wiring tests for campaign landing pages (#12123).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi as vitest } from 'vitest';
import {
  RESTOCK_WAITLIST_LIST_OFFSET_MAX,
  type LandingPageCatalogItemInput,
  type LandingPageCreateInput,
  type LandingPageDetail,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import {
  buildUtmUrl,
  buildWaitlistItemOptions,
  canLoadNextWaitlistPage,
  landingPageUrl,
  RESTOCK_WAITLIST_PAGE_SIZE,
  saveAndPublishLandingPage,
  saveLandingPage,
  shouldApplyWaitlistDraftResponse,
  shouldCloseWaitlistDialogAfterSend,
  shouldSendCatalogItems,
  slugFromTitle,
} from '../src/lib/social-landing-pages.ts';

const AGENTS_SRC = readFileSync(
  fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
  'utf8',
);
const PAGE_SRC = readFileSync(
  fileURLToPath(new URL('../src/routes/social-landing-pages.tsx', import.meta.url)),
  'utf8',
);

function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj === 'string') {
    out[prefix] = obj;
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      Object.assign(out, flattenStrings(v, prefix ? `${prefix}.${k}` : k));
    }
  }
  return out;
}

describe('campaign landing page helpers & UI invariants (#12123)', () => {
  it('slugifies Vietnamese titles into valid LANDING_PAGE_SLUG values', () => {
    expect(slugFromTitle('Ưu đãi Tết Đinh Mùi 2027')).toBe('uu-dai-tet-dinh-mui-2027');
    expect(slugFromTitle('  Khai trương & Quà tặng  ')).toBe('khai-truong-qua-tang');
    expect(slugFromTitle('A')).toBe('a-page');
    expect(slugFromTitle('')).toBe('chien-dich-page');
    expect(slugFromTitle('x'.repeat(80))).toHaveLength(60);
  });

  it('builds public URLs and UTM-tagged share URLs cleanly', () => {
    const base = landingPageUrl('uu-dai-tet', 'https://ludy.vn');
    expect(base).toBe('https://ludy.vn/p/uu-dai-tet');
    expect(buildUtmUrl(base, {})).toBe(base);
    expect(
      buildUtmUrl(base, {
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'tet-2027',
        utmContent: 'banner-1',
        utmTerm: 'ke-toan',
      }),
    ).toBe('https://ludy.vn/p/uu-dai-tet?utm_source=facebook&utm_medium=cpc&utm_campaign=tet-2027&utm_content=banner-1&utm_term=ke-toan');
  });

  it('keeps VI/EN i18n parity, coworker placeholder rules, zero em dashes, and AI_FEATURE_NAMES wiring', () => {
    const viFlat = flattenStrings(vi.social.landingPages);
    const enFlat = flattenStrings(en.social.landingPages);
    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());

    for (const [k, v] of [...Object.entries(viFlat), ...Object.entries(enFlat)]) {
      expect(v, `key ${k} must not contain em dash`).not.toContain('\u2014');
      expect(v.toLowerCase(), `key ${k} must not call Uy an assistant`).not.toContain('trợ lý');
      expect(v.toLowerCase(), `key ${k} must not call Uy an assistant`).not.toContain('assistant');
      expect(v, `key ${k} must use {coworker} instead of hardcoding Uy`).not.toMatch(/\bUy\b/);
      expect(v, `key ${k} must not add a Hỏi Uy chat button`).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
    }

    expect(vi.nav.engageSidebar.socialLandingPages).toBeTruthy();
    expect(en.nav.engageSidebar.socialLandingPages).toBeTruthy();
    expect(vi.nav.socialLandingPages).toBeTruthy();
    expect(en.nav.socialLandingPages).toBeTruthy();
    expect(vi.social.providerLandingPage).toBeTruthy();
    expect(en.social.providerLandingPage).toBeTruthy();
    expect(vi.aiMeter.features.social_landing_page_draft).toBeTruthy();
    expect(en.aiMeter.features.social_landing_page_draft).toBeTruthy();

    expect(AGENTS_SRC).toContain("'social_landing_page_draft'");
    expect(PAGE_SRC).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
    expect(PAGE_SRC).toContain("page.status !== 'published' && page.submissionCount === 0");
    expect(PAGE_SRC).toContain('confirmDeleteOpen');
    expect(PAGE_SRC).toContain("t('deleteConfirmTitle')");
  });
});

describe('saving a landing page with its catalog (#12659)', () => {
  const payload = { slug: 'tet-2027', title: 'Tet', headline: 'Tet', catalogEnabled: true } as LandingPageCreateInput;
  const items: LandingPageCatalogItemInput[] = [
    { sourceKind: 'custom', sourceId: null, displayTitle: 'Tea', unitPrice: '250000', currency: 'VND', vatRate: '0%', maxQty: 5, active: true },
  ];
  const answer = (id: string) => ({ page: { id } as LandingPageDetail });
  const makeApi = () => ({
    create: vitest.fn(async () => answer('new-page')),
    update: vitest.fn(async () => answer('live-page')),
    catalogSave: vitest.fn(async () => answer('new-page')),
  });

  it('sends the order switch and the items of an existing page in one update', async () => {
    const api = makeApi();
    await saveLandingPage(api, { pageId: 'live-page', payload, catalogItems: items, onDraftCreated: () => undefined });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenCalledWith({ id: 'live-page', ...payload, catalogItems: items });
    expect(api.catalogSave).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it('leaves the items out when the catalog did not change', async () => {
    const api = makeApi();
    await saveLandingPage(api, { pageId: 'live-page', payload, catalogItems: null, onDraftCreated: () => undefined });
    expect(api.update).toHaveBeenCalledWith({ id: 'live-page', ...payload });
  });

  it('reports the new draft before its catalog is saved, so a retry updates that draft', async () => {
    const api = makeApi();
    api.catalogSave.mockRejectedValueOnce(new Error('refused'));
    const created: string[] = [];
    await expect(
      saveLandingPage(api, { pageId: null, payload, catalogItems: items, onDraftCreated: (id) => created.push(id) }),
    ).rejects.toThrow('refused');
    expect(created).toEqual(['new-page']);
    expect(api.update).not.toHaveBeenCalled();
  });

  it('always sends the catalog on the next save after save succeeds and publish fails (#12681)', async () => {
    const api = {
      ...makeApi(),
      publish: vitest.fn(async () => answer('live-page')),
    };
    api.publish.mockRejectedValueOnce(new Error('page limit reached'));
    let publishFailedAfterSave = false;

    const changedItems: LandingPageCatalogItemInput[] = [{ ...items[0]!, unitPrice: '300000' }];
    await expect(
      saveAndPublishLandingPage(api, {
        pageId: 'live-page',
        payload,
        catalogItems: changedItems,
        onDraftCreated: () => undefined,
        onSavedBeforePublishFail: () => {
          publishFailedAfterSave = true;
        },
      }),
    ).rejects.toThrow('page limit reached');
    expect(publishFailedAfterSave).toBe(true);
    expect(api.update).toHaveBeenCalledWith({ id: 'live-page', ...payload, catalogItems: changedItems });

    // Even when the user reverts the price back to the stale page prop (catalogDirty === false), the next save sends it.
    const sendCatalog = shouldSendCatalogItems(false, publishFailedAfterSave);
    expect(sendCatalog).toBe(true);
    await saveLandingPage(api, {
      pageId: 'live-page',
      payload,
      catalogItems: sendCatalog ? items : null,
      onDraftCreated: () => undefined,
    });
    expect(api.update).toHaveBeenLastCalledWith({ id: 'live-page', ...payload, catalogItems: items });

    // A save failure before publish does not mark publish as failed after save.
    let failedBeforePublish = false;
    api.update.mockRejectedValueOnce(new Error('invalid catalog'));
    api.publish.mockClear();
    await expect(
      saveAndPublishLandingPage(api, {
        pageId: 'live-page',
        payload,
        catalogItems: changedItems,
        onDraftCreated: () => undefined,
        onSavedBeforePublishFail: () => {
          failedBeforePublish = true;
        },
      }),
    ).rejects.toThrow('invalid catalog');
    expect(failedBeforePublish).toBe(false);
    expect(api.publish).not.toHaveBeenCalled();
    expect(shouldSendCatalogItems(false, failedBeforePublish)).toBe(false);
    expect(PAGE_SRC).toContain('saveAndPublishLandingPage');
    expect(PAGE_SRC.match(/shouldSendCatalogItems\(catalogDirty,\s*publishFailedAfterSaveRef\.current\)/g)).toHaveLength(2);
    expect(PAGE_SRC).toContain('publishFailedAfterSaveRef.current = true');
  });
});

describe('restock waitlist dialog guard, pagination/filter, and toast copy (#13091)', () => {
  it('applies AI draft responses only for the currently open row and latest request sequence', () => {
    expect(
      shouldApplyWaitlistDraftResponse({
        requestedWaitlistId: 'wl-1',
        currentWaitlistId: 'wl-1',
        requestSeq: 2,
        currentSeq: 2,
      }),
    ).toBe(true);
    expect(
      shouldApplyWaitlistDraftResponse({
        requestedWaitlistId: 'wl-1',
        currentWaitlistId: null,
        requestSeq: 2,
        currentSeq: 3,
      }),
    ).toBe(false);
    expect(
      shouldApplyWaitlistDraftResponse({
        requestedWaitlistId: 'wl-1',
        currentWaitlistId: 'wl-2',
        requestSeq: 2,
        currentSeq: 3,
      }),
    ).toBe(false);
    expect(
      shouldApplyWaitlistDraftResponse({
        requestedWaitlistId: 'wl-1',
        currentWaitlistId: 'wl-1',
        requestSeq: 1,
        currentSeq: 2,
      }),
    ).toBe(false);
  });

  it('closes the waitlist dialog after send only if the same row is still open', () => {
    expect(shouldCloseWaitlistDialogAfterSend({ sentWaitlistId: 'wl-1', currentWaitlistId: 'wl-1' })).toBe(true);
    expect(shouldCloseWaitlistDialogAfterSend({ sentWaitlistId: 'wl-1', currentWaitlistId: 'wl-2' })).toBe(false);
    expect(shouldCloseWaitlistDialogAfterSend({ sentWaitlistId: 'wl-1', currentWaitlistId: null })).toBe(false);
  });

  it('builds deduplicated product filter options and bounds next-page navigation', () => {
    const options = buildWaitlistItemOptions(
      [
        { displayTitle: 'Unsaved item' },
        { id: 'item-1', displayTitle: 'Tra oolong' },
        { id: 'item-2', displayTitle: 'Ca phe rang' },
      ],
      [
        { catalogItemId: 'item-1', itemTitle: 'Tra oolong' },
        { catalogItemId: 'item-archived', itemTitle: 'Hop qua cu' },
      ],
      { id: 'item-selected-empty', title: 'San pham het luot cho' },
    );
    expect(options).toEqual([
      { id: 'item-1', title: 'Tra oolong' },
      { id: 'item-2', title: 'Ca phe rang' },
      { id: 'item-archived', title: 'Hop qua cu' },
      { id: 'item-selected-empty', title: 'San pham het luot cho' },
    ]);

    expect(canLoadNextWaitlistPage(true, 0, RESTOCK_WAITLIST_PAGE_SIZE)).toBe(true);
    expect(canLoadNextWaitlistPage(false, 0, RESTOCK_WAITLIST_PAGE_SIZE)).toBe(false);
    expect(
      canLoadNextWaitlistPage(true, RESTOCK_WAITLIST_LIST_OFFSET_MAX - RESTOCK_WAITLIST_PAGE_SIZE, RESTOCK_WAITLIST_PAGE_SIZE),
    ).toBe(true);
    expect(canLoadNextWaitlistPage(true, RESTOCK_WAITLIST_LIST_OFFSET_MAX, RESTOCK_WAITLIST_PAGE_SIZE)).toBe(false);
  });

  it('clarifies restockDone copy and wires guard + filter/pagination in social-landing-pages.tsx', () => {
    expect(vi.social.landingPages.restockDone).toContain('Chưa gửi email');
    expect(vi.social.landingPages.restockDone).toContain('MCP');
    expect(vi.social.landingPages.restockDone).not.toContain('và báo cho danh sách chờ');
    expect(en.social.landingPages.restockDone).toContain('not sent yet');
    expect(en.social.landingPages.restockDone).toContain('MCP');
    expect(en.social.landingPages.restockDone).not.toContain('waitlist notified');

    expect(PAGE_SRC).toContain('shouldApplyWaitlistDraftResponse');
    expect(PAGE_SRC).toContain('shouldCloseWaitlistDialogAfterSend');
    expect(PAGE_SRC).toContain('placeholderData: keepPreviousData');
    expect(PAGE_SRC).toContain('restockWaitlistQuery.isError');
    expect(PAGE_SRC).toContain('invalidatePendingWaitlistDraft');
    expect(PAGE_SRC).toContain('waitlistDraftNoticeMutation.error');
    expect(PAGE_SRC).toContain('waitlist-item-filter');
    expect(PAGE_SRC).toContain('waitlist-prev-page');
    expect(PAGE_SRC).toContain('waitlist-next-page');
    expect(PAGE_SRC).toContain('offset: waitlistOffset');
    expect(PAGE_SRC).toContain('catalogItemId: waitlistCatalogItemId');
  });
});
