// SPDX-License-Identifier: AGPL-3.0-only
// Contacts of the CRM (CRM plan 5 and 6, step K4, #2228): the parties of the org as a list a member searches, filters and
// saves views of, and the command that adds one by hand. A contact is a kernel `party`; nothing here is a new record.
import { z } from 'zod';
import { zPartyLoyaltyCompact } from './crm-loyalty.ts';
import { zPartyProfile } from './crm-targets.ts';
import { zFilterAstShape, zSavedViewSortShape } from './saved-view.ts';
import { zId } from './schemas.ts';

export const zPartyKind = z.enum(['organization', 'person']);

export const PARTY_JOB_TITLE_MAX_LENGTH = 120;
export const PARTY_WEBSITE_MAX_LENGTH = 254;

export function normalizePartyJobTitle(raw: string | null): string | null | undefined {
  if (raw === null) return null;
  const value = raw.replace(/\s+/g, ' ').trim();
  if (value === '') return null;
  return value.length > PARTY_JOB_TITLE_MAX_LENGTH || /\p{Cc}/u.test(value) ? undefined : value;
}

function isPrivateOrReservedHostname(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!bare) return true;
  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare.endsWith('.local') ||
    bare.endsWith('.internal') ||
    bare.endsWith('.arpa')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1, 5).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b, c] = octets as [number, number, number, number];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 31 && c === 196) ||
      (a === 192 && b === 52 && c === 193) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 175 && c === 48) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return true;
    }
    return false;
  }
  if (bare.includes(':')) {
    if (
      bare.startsWith('::') ||
      bare.startsWith('0:') ||
      bare.startsWith('64:ff9b:') ||
      bare.startsWith('100::') ||
      bare.startsWith('2001:db8:') ||
      bare.startsWith('2001:0db8:') ||
      bare.startsWith('2001::') ||
      bare.startsWith('2002:') ||
      bare.startsWith('3fff:') ||
      bare.startsWith('fc') ||
      bare.startsWith('fd') ||
      bare.startsWith('ff') ||
      /^fe[89ab][0-9a-f]:/.test(bare) ||
      /^fe[c-f][0-9a-f]:/.test(bare)
    ) {
      return true;
    }
    const teredoOrProtocol = /^2001:([0-9a-f]{1,4}):/.exec(bare);
    if (teredoOrProtocol && parseInt(teredoOrProtocol[1]!, 16) < 0x200) return true;
    return false;
  }
  return !bare.includes('.');
}

export function normalizePartyWebsite(raw: string | null): string | null | undefined {
  if (raw === null) return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  if (collapsed.length > PARTY_WEBSITE_MAX_LENGTH || /\s/.test(collapsed) || /\p{Cc}/u.test(raw)) return undefined;
  if (!/^https?:\/\//i.test(collapsed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(collapsed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (!parsed.hostname || isPrivateOrReservedHostname(parsed.hostname)) return undefined;
  return collapsed;
}

export function isSafePartyWebsiteUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  if (/[\s\p{Cc}]/u.test(raw)) return false;
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

// A person or a company by hand (kernel.party.create): validated as kernel.party.update validates its fields.
export const zPartyCreate = z.strictObject({
  kind: zPartyKind,
  name: z.string().max(1000),
  taxCode: z.string().max(40).nullable().optional(),
  address: z.string().max(2000).nullable().optional(),
  email: z.string().max(1000).nullable().optional(),
  phone: z.string().max(100).nullable().optional(),
  jobTitle: z.string().max(500).nullable().optional(),
  website: z.string().max(1000).nullable().optional(),
});
export type PartyCreate = z.infer<typeof zPartyCreate>;

// Filling a missing email or phone on an existing contact from an Inbox conversation (#6626): never overwrites a value already on file.
export const zPartyFillContact = z
  .strictObject({
    partyId: zId,
    conversationId: zId,
    email: z.string().max(1000).optional(),
    phone: z.string().max(100).optional(),
  })
  .refine((v) => v.email !== undefined || v.phone !== undefined, {
    message: 'Cần cung cấp ít nhất email hoặc số điện thoại',
  });
export type PartyFillContact = z.infer<typeof zPartyFillContact>;

export const CONTACT_PAGE_DEFAULT = 50;
export const CONTACT_PAGE_MAX = 100;

// A page of the contact list: the view's filter and sort (or an ad-hoc one: the filter bar and the view tabs share this
// input), and the cursor the previous page returned. The filter and sort are checked against the `crm.party` scope of the
// registry (422 otherwise).
export const zContactList = z.strictObject({
  filters: zFilterAstShape.optional(),
  sort: zSavedViewSortShape.nullable().optional(),
  // Opaque: the sort, its direction and the last contact shown with its sort value (a name of 300 characters fits).
  cursor: z.string().max(2000).optional(),
  limit: z.number().int().min(1).max(CONTACT_PAGE_MAX).optional(),
  // Include archived contacts when explicitly requested (e.g. duplicate checks on email or tax code).
  includeArchived: z.boolean().optional(),
});

export const zPartyReferralCounts = z.strictObject({
  customers: z.number().int().nonnegative(),
  won: z.number().int().nonnegative(),
});
export type PartyReferralCounts = z.infer<typeof zPartyReferralCounts>;

export const zContact = z.object({
  id: zId,
  kind: zPartyKind,
  name: z.string(),
  taxCode: z.string().nullable(),
  address: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  jobTitle: z.string().nullable(),
  website: z.string().nullable(),
  // The version an edit sends back (kernel.party.update).
  version: z.number().int(),
  createdAt: z.string(),
  // The company a person works at (#2438), read through a merge to the company kept; null for a company and for a person with none.
  company: z.object({ id: zId, name: z.string() }).nullable(),
  // For a company: the people who work at it (the lists' columns); 0 for a person.
  peopleCount: z.number().int(),
  // The open deals of the party (a deal sits on either kind).
  openDeals: z.number().int(),
  // Distinct referred customers and how many of them have at least one won referred deal (#8184).
  referrals: zPartyReferralCounts,
  // 'mcp' when a connected AI app added the contact (under the name of the person who connected it), and whether its text may be the app's (#4149): the screen says so.
  actorOrigin: z.enum(['ui', 'mcp']),
  tainted: z.boolean(),
  // Present when a person party has undergone PDPL erasure; excluded from bulk edit selection.
  erasedAt: z.string().nullable().optional(),
  // Optional CRM-local Target Account & Contact Lifecycle Stage profile (ludy_crm.party_profile, #9551 Slice 2).
  profile: zPartyProfile.nullable().optional(),
  // Optional CRM-local Customer Loyalty Tier & repeat-buyer LTV summary (ludy_crm.party_loyalty, #12391 Wave F5).
  loyalty: zPartyLoyaltyCompact.nullable().optional(),
});
export type Contact = z.infer<typeof zContact>;

export const zContactPage = z.object({ items: z.array(zContact), next: z.string().nullable() });
export type ContactPage = z.infer<typeof zContactPage>;

export const zContactGet = z.strictObject({ partyId: zId });
export type ContactGet = z.infer<typeof zContactGet>;
