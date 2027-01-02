// SPDX-License-Identifier: AGPL-3.0-only
// Helpers for one-page campaign landing pages (/p/<slug>, #12123): public URL, UTM builder, Vietnamese slugifier, and the editor's save.
import type {
  LandingPageCatalogItemInput,
  LandingPageCatalogSaveInput,
  LandingPageCreateInput,
  LandingPageDetail,
  LandingPageUpdateInput,
} from '@ludy/kernel-contract';
import { serverOrigin } from './api-base.ts';

export interface UtmParamsInput {
  readonly utmSource?: string | undefined;
  readonly utmMedium?: string | undefined;
  readonly utmCampaign?: string | undefined;
  readonly utmContent?: string | undefined;
  readonly utmTerm?: string | undefined;
}

export function landingPageUrl(slug: string, origin?: string): string {
  const base = origin ?? (typeof location === 'undefined' ? '' : serverOrigin());
  return `${base}/p/${slug}`;
}

export function buildUtmUrl(baseUrl: string, params: UtmParamsInput): string {
  const entries: [string, string][] = [];
  const push = (key: string, val: string | undefined) => {
    const clean = val?.trim();
    if (clean) entries.push([key, clean.slice(0, 120)]);
  };
  push('utm_source', params.utmSource);
  push('utm_medium', params.utmMedium);
  push('utm_campaign', params.utmCampaign);
  push('utm_content', params.utmContent);
  push('utm_term', params.utmTerm);
  if (entries.length === 0) return baseUrl;
  const query = new URLSearchParams(entries).toString();
  return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${query}`;
}

// Vietnamese title -> lowercase URL slug matching LANDING_PAGE_SLUG (3 to 60 chars, [a-z0-9-]).
export function slugFromTitle(title: string): string {
  const base = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return base.length >= 3 ? base : `${base || 'chien-dich'}-page`.slice(0, 60);
}

export interface LandingPageSaveApi {
  create: (input: LandingPageCreateInput) => Promise<{ page: LandingPageDetail }>;
  update: (input: LandingPageUpdateInput) => Promise<{ page: LandingPageDetail }>;
  catalogSave: (input: LandingPageCatalogSaveInput) => Promise<{ page: LandingPageDetail }>;
}

// An existing page may be live, so its content, its order switch and its catalog go in one command: a refused catalog
// saves nothing (#12659). A new page is a draft nobody can order from until it is published, so two steps are safe.
export async function saveLandingPage(
  api: LandingPageSaveApi,
  input: {
    pageId: string | null;
    payload: LandingPageCreateInput;
    // null: the catalog did not change.
    catalogItems: LandingPageCatalogItemInput[] | null;
    onDraftCreated: (id: string) => void;
  },
): Promise<{ page: LandingPageDetail }> {
  const { pageId, payload, catalogItems, onDraftCreated } = input;
  if (pageId) return api.update({ id: pageId, ...payload, ...(catalogItems ? { catalogItems } : {}) });
  const created = await api.create(payload);
  onDraftCreated(created.page.id);
  return catalogItems ? api.catalogSave({ pageId: created.page.id, items: catalogItems }) : created;
}

export interface LandingPagePublishApi extends LandingPageSaveApi {
  publish: (input: { id: string; publish: boolean }) => Promise<{ page: LandingPageDetail }>;
}

// When a save succeeded and publish failed, the loaded `page` prop is stale, so the next save always sends the
// catalog instead of comparing only against the old prop (#12681).
export function shouldSendCatalogItems(catalogDirty: boolean, publishFailedAfterSave: boolean): boolean {
  return catalogDirty || publishFailedAfterSave;
}

export async function saveAndPublishLandingPage(
  api: LandingPagePublishApi,
  input: {
    pageId: string | null;
    payload: LandingPageCreateInput;
    catalogItems: LandingPageCatalogItemInput[] | null;
    onDraftCreated: (id: string) => void;
    onSavedBeforePublishFail: () => void;
  },
): Promise<{ page: LandingPageDetail }> {
  const saved = await saveLandingPage(api, {
    pageId: input.pageId,
    payload: input.payload,
    catalogItems: input.catalogItems,
    onDraftCreated: input.onDraftCreated,
  });
  try {
    return await api.publish({ id: saved.page.id, publish: true });
  } catch (err) {
    input.onSavedBeforePublishFail();
    throw err;
  }
}
