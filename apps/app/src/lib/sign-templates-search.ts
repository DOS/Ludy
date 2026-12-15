// SPDX-License-Identifier: AGPL-3.0-only
// Search params of the eSign templates page (#8426), kept apart from the page so the router and tests load it cheaply.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deep link into one template: `?template=<uuid>` opens that template, for example right after a sent contract is
 * saved as a template. Anything that is not a UUID is dropped, so the page falls back to its usual first template; a
 * UUID the org cannot read is dropped too once the list has loaded without it and the detail answers not found or
 * forbidden (shouldDropDeepLinkedTemplate, #8486).
 */
export function parseSignTemplatesSearch(search: Record<string, unknown>): {
  template?: string;
  studio?: '1';
} {
  const out: { template?: string; studio?: '1' } = {};
  const raw = search.template;
  if (typeof raw === 'string' && UUID_RE.test(raw)) {
    out.template = raw.toLowerCase();
  }
  if (search.studio === '1' || search.studio === 1) {
    out.studio = '1';
  }
  return out;
}

/**
 * Whether a deep-linked template the org cannot read should be let go (#8486). The page keeps a linked id selected
 * before the list shows it (a just-saved template); once the list has loaded without it and the detail answers 404,
 * 403 or 400 (or a NOT_FOUND / FORBIDDEN / BAD_REQUEST code: a UUID the loose search check let through but the
 * server's strict UUID check refuses), the id is stale or foreign, so the page falls back to its first template.
 */
export function shouldDropDeepLinkedTemplate(input: {
  readonly pendingId: string | null;
  readonly selectedId: string | null;
  readonly listLoaded: boolean;
  readonly listIds: readonly string[];
  readonly detailError: unknown;
}): boolean {
  const { pendingId, selectedId, listLoaded, listIds, detailError } = input;
  if (!pendingId || pendingId !== selectedId || !listLoaded) return false;
  if (listIds.includes(pendingId)) return false;
  if (!detailError || typeof detailError !== 'object') return false;
  const { status, code } = detailError as { status?: unknown; code?: unknown };
  if (status === 404 || status === 403 || status === 400) return true;
  return typeof code === 'string' && (code.endsWith('NOT_FOUND') || code === 'FORBIDDEN' || code === 'BAD_REQUEST');
}

/**
 * The search to replace the URL with once a deep-linked template was let go (#8552): without `template`, so a reload
 * or a shared copy of the address does not open the dropped id again. Null when the URL no longer names that id
 * (nothing to clear).
 */
export function signTemplatesSearchAfterDrop(
  search: { readonly template?: string | undefined },
  droppedId: string | null,
): Record<string, never> | null {
  if (!droppedId || search.template !== droppedId) return null;
  return {};
}
