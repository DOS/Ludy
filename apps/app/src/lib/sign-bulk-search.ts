// SPDX-License-Identifier: AGPL-3.0-only
// Search-param parser for /o/$slug/sign/bulk, kept out of routes/sign-bulk.tsx so router.tsx can lazy-load the route (#8173).
export function parseSignBulkSearch(search: Record<string, unknown>): { templateId?: string } {
  const raw = search.templateId;
  if (typeof raw === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return { templateId: raw.toLowerCase() };
  }
  return {};
}
