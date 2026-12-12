// SPDX-License-Identifier: AGPL-3.0-only
// Search params of the eSign templates page (#8426), kept apart from the page so the router and tests load it cheaply.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deep link into one template: `?template=<uuid>` opens that template, for example right after a sent contract is
 * saved as a template. Anything that is not a UUID is dropped, so the page falls back to its usual first template; a
 * UUID the org cannot read stays selected and the page shows its usual detail error.
 */
export function parseSignTemplatesSearch(search: Record<string, unknown>): { template?: string } {
  const raw = search.template;
  if (typeof raw === 'string' && UUID_RE.test(raw)) {
    return { template: raw.toLowerCase() };
  }
  return {};
}
