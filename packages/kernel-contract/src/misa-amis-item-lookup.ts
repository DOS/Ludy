// SPDX-License-Identifier: AGPL-3.0-only
// Browsing the items of a MISA connection's catalogue to pick its default item (#4153, follow-up of S3b #4124 of #4103). The access code is sealed and only the worker opens it, so a person asks, the worker reads the item
// catalogue in its memory and records at most MISA_AMIS_ITEM_LOOKUP_MAX active entries for that person to pick from; the list is emptied when the person closes it, after 10 minutes, or when the connection is
// disconnected. It is private to the member who asked and nothing of it is audited, put in an event or a job, or logged. A pick only fills the typed code field: the default is still kept by `setDefaultItem`, and the next
// check validates it against the catalogue.
import { z } from 'zod';
import { zId } from './schemas.ts';

// At most this many entries are held and shown; more than that is `truncated` and the person narrows the list with a typed term.
export const MISA_AMIS_ITEM_LOOKUP_MAX = 300;
// The typed term that narrows a list: a part of an item's code or name, as the catalogue spells it (matched without regard to case or Vietnamese diacritics).
export const MISA_AMIS_ITEM_LOOKUP_TERM_MAX = 64;
// The caps of an entry: the code as the preview's own field takes it, and the name as far as it is shown.
export const MISA_AMIS_ITEM_CODE_MAX = 50;
export const MISA_AMIS_ITEM_NAME_MAX = 128;
// A list waits this long for the worker and is held this long, at most.
export const MISA_AMIS_ITEM_LOOKUP_TTL_MS = 10 * 60 * 1000;
export const MISA_AMIS_ITEM_LOOKUP_VIEW_STATES = ['none', 'requested', 'ready', 'failed'] as const;
// Why a list could not be made: a fixed code of ours, never MISA's text.
export const MISA_AMIS_ITEM_LOOKUP_FAILURE_CODES = ['credentials', 'unreachable', 'invalid_response', 'catalogue_too_large'] as const;

export const zMisaAmisItemLookupRequest = z.strictObject({ id: zId, term: z.string().trim().min(1).max(MISA_AMIS_ITEM_LOOKUP_TERM_MAX).optional() });
export type MisaAmisItemLookupRequest = z.infer<typeof zMisaAmisItemLookupRequest>;
export const zMisaAmisItemLookupQueued = z.object({ queued: z.boolean(), running: z.boolean() });
export type MisaAmisItemLookupQueued = z.infer<typeof zMisaAmisItemLookupQueued>;
export const zMisaAmisItemLookupAsk = z.strictObject({ id: zId });

// One active entry of the item catalogue. The name is null where MISA's answer carried none (the code is all the pick needs).
export const zMisaAmisItemEntry = z.strictObject({ code: z.string().min(1).max(MISA_AMIS_ITEM_CODE_MAX), name: z.string().max(MISA_AMIS_ITEM_NAME_MAX).nullable() });
export type MisaAmisItemEntry = z.infer<typeof zMisaAmisItemEntry>;
export const zMisaAmisItemLookupList = z.strictObject({ items: z.array(zMisaAmisItemEntry).max(MISA_AMIS_ITEM_LOOKUP_MAX), truncated: z.boolean() });
export type MisaAmisItemLookupList = z.infer<typeof zMisaAmisItemLookupList>;

// What the screen reads: the state of the list the signed-in member asked for, and the list itself once it is there. `other`: a list another member asked for is the current one, so nothing of it is shown (a new
// press replaces it).
export const zMisaAmisItemLookup = z.strictObject({
  state: z.enum(MISA_AMIS_ITEM_LOOKUP_VIEW_STATES),
  failure: z.enum(MISA_AMIS_ITEM_LOOKUP_FAILURE_CODES).nullable(),
  term: z.string().nullable(),
  other: z.boolean(),
  items: z.array(zMisaAmisItemEntry).max(MISA_AMIS_ITEM_LOOKUP_MAX),
  truncated: z.boolean(),
});
export type MisaAmisItemLookup = z.infer<typeof zMisaAmisItemLookup>;

// What the worker records (the system only): the request it took (the time it was filed, from the target) so an answer to an older request is ignored, and the list or the fixed reason.
export const zMisaAmisItemLookupRecord = z.strictObject({
  connectionId: zId,
  requestedAt: z.iso.datetime({ offset: true }),
  state: z.enum(['ready', 'failed']),
  failure: z.enum(MISA_AMIS_ITEM_LOOKUP_FAILURE_CODES).nullable(),
  list: zMisaAmisItemLookupList.nullable(),
});
export type MisaAmisItemLookupRecord = z.infer<typeof zMisaAmisItemLookupRecord>;
