// SPDX-License-Identifier: AGPL-3.0-only
// Contact profile suggestions (#6494 Phase 1a, #6496 Phase 1c of #6362):
// - Tier-1 deterministic read-only extraction of missing email, phone, website, and (for organizations)
//   tax code from verified channel identities, confirmed bookings, and inbound conversation messages
//   already visible to the caller under RLS. Writes nothing, audits nothing, works with AI off. Only threads whose customer link a person made count as sources (#8221): a link a connected app made
//   (conversation.party_linked_by = 'grant') proves nothing about whose email, phone or words a stranger's message holds until a person confirms it in the Inbox.
// - Tier-2 source query (`crm.contact.profile_extract_source`) and counts-only audit command
//   (`crm.contact.profile_extract.audit`) for explicit on-demand Dy signature extraction.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROFILE_EXTRACT_BODY_CAP,
  PROFILE_EXTRACT_MESSAGES_MAX,
  PROFILE_SUGGESTION_EXCERPT_MAX,
  normalizePartyWebsite,
  phoneKey,
  phoneKeysIn,
  zContactProfileExtractAuditInput,
  zContactProfileExtractSourceInput,
  zContactProfileExtractSourceOutput,
  zContactProfileSuggestInput,
  type ContactProfileCurrentParty,
  type ContactProfileExtractSourceOutput,
  type ContactProfileSuggestionItem,
  type ContactProfileSuggestions,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { readableBooking } from './bookings.ts';
import { emailDomainOf, taxCodesIn } from './company-suggest.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const EMAIL_MAX_LENGTH = 254;
const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;
const EMAIL_STRICT = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PHONE_DIGITS_IN_TEXT = /(?<![\d+])(?<!\d[ .-])(?:(?:\+|00)?84|0)(?:[ .-]?\d){9}(?!\d)/g;
const VN_MOBILE_PREFIX = /^0(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9\d)/;
const TAX_CUE_BEFORE = /(?:mst|mã\s*số\s*thuế|ma\s*so\s*thue|tax\s*(?:code|id)|tin)\s*(?:[:#-]\s*)?$/i;
const PHONE_CUE_BEFORE = /(?:sđt|sdt|đt|tel|phone|hotline|zalo|mobile|fax|call|lh|liên\s*hệ)\s*(?:[:#-]\s*)?$/i;

export interface ProfileSuggestParty {
  id: string;
  kind: 'organization' | 'person';
  name: string;
  address: string | null;
  email: string | null;
  phone: string | null;
  taxCode: string | null;
  jobTitle?: string | null | undefined;
  website?: string | null | undefined;
  hasCompany?: boolean | undefined;
  version: number;
}

export interface ProfileSuggestChannelIdentity {
  conversationId: string;
  sourceKind: 'email_sender' | 'whatsapp_sender';
  value: string;
}

export interface ProfileSuggestBooking {
  id: string;
  title: string;
  email: string | null;
  phone: string | null;
  note: string | null;
}

export interface ProfileSuggestMessage {
  id: string;
  conversationId: string;
  head: string;
  tail: string;
}

export interface ExtractProfileCandidatesInput {
  party: ProfileSuggestParty;
  preferredConversationId?: string | undefined;
  channelIdentities?: readonly ProfileSuggestChannelIdentity[] | undefined;
  bookings?: readonly ProfileSuggestBooking[] | undefined;
  messages?: readonly ProfileSuggestMessage[] | undefined;
  excludedEmails?: readonly string[] | undefined;
  excludedDomains?: readonly string[] | undefined;
  excludedLocalTokens?: readonly string[] | undefined;
}

interface EmailFilter {
  emails: Set<string>;
  domains: Set<string>;
  localTokens: string[];
}

function isEmpty(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

function cleanText(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateExcerpt(cleaned: string): string {
  if (cleaned.length <= PROFILE_SUGGESTION_EXCERPT_MAX) return cleaned;
  return `${cleaned.slice(0, PROFILE_SUGGESTION_EXCERPT_MAX - 3).trimEnd()}...`;
}

function snippetAround(raw: string, matchIndex: number, matchLength: number): string {
  if (matchIndex < 0) return truncateExcerpt(cleanText(raw));
  const halfWindow = Math.floor((PROFILE_SUGGESTION_EXCERPT_MAX - Math.min(matchLength, 40)) / 2);
  const start = Math.max(0, matchIndex - halfWindow);
  const end = Math.min(raw.length, matchIndex + matchLength + halfWindow + 20);
  const slice = cleanText(raw.slice(start, end));
  const prefix = start > 0 && slice.length + 3 <= PROFILE_SUGGESTION_EXCERPT_MAX ? '...' : '';
  return truncateExcerpt(`${prefix}${slice}`);
}

function buildEmailFilter(input: ExtractProfileCandidatesInput): EmailFilter {
  return {
    emails: new Set((input.excludedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
    domains: new Set((input.excludedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean)),
    localTokens: (input.excludedLocalTokens ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  };
}

function validEmail(raw: string | null | undefined, filter: EmailFilter): string | null {
  if (!raw) return null;
  let trimmed = raw.trim().toLowerCase();
  while (trimmed.endsWith('.')) trimmed = trimmed.slice(0, -1);
  if (!trimmed || trimmed.startsWith('erased:') || trimmed.length > EMAIL_MAX_LENGTH || trimmed.includes('..')) return null;
  if (!EMAIL_STRICT.test(trimmed)) return null;
  const at = trimmed.lastIndexOf('@');
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!/\.[a-z]{2,}$/.test(domain)) return null;
  if (!z.email().safeParse(trimmed).success) return null;
  if (filter.emails.has(trimmed) || filter.domains.has(domain)) return null;
  if (filter.localTokens.some((token) => local === token || local.startsWith(`${token}+`))) return null;
  return trimmed;
}

function validPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact || /^erased:/i.test(compact) || !PHONE_PATTERN.test(compact)) return null;
  const key = phoneKey(compact);
  if (key === null || key.length < 7 || key.length > 30 || !PHONE_PATTERN.test(key)) return null;
  return key;
}

function isEmailLocalChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    "!#$%&'*+/=?^_`{|}~.-".includes(ch)
  );
}

function isEmailDomainChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '-' || ch === '.';
}

function emailsWithSnippets(text: string, filter: EmailFilter): Array<{ value: string; excerpt: string }> {
  const out: Array<{ value: string; excerpt: string }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor);
    if (at < 0) break;
    let start = at;
    while (start > 0 && isEmailLocalChar(text[start - 1]!)) start -= 1;
    let end = at + 1;
    while (end < text.length && isEmailDomainChar(text[end]!)) end += 1;
    cursor = Math.max(at + 1, end);
    if (start === at || end <= at + 1) continue;
    const normalized = validEmail(text.slice(start, end), filter);
    if (!normalized || out.some((item) => item.value === normalized)) continue;
    out.push({ value: normalized, excerpt: snippetAround(text, start, end - start) });
  }
  return out;
}

function phonesWithSnippets(text: string): Array<{ value: string; excerpt: string }> {
  const allowedKeys = new Set(phoneKeysIn(text, 10));
  if (allowedKeys.size === 0) return [];
  const taxBases = new Set(taxCodesWithSnippets(text).map((item) => item.value.slice(0, 10)));
  const out: Array<{ value: string; excerpt: string }> = [];
  for (const match of text.matchAll(PHONE_DIGITS_IN_TEXT)) {
    const raw = match[0];
    const index = match.index ?? -1;
    const end = index >= 0 ? index + raw.length : -1;
    // Skip 10-digit enterprise tax codes (with -NNN branch suffix or preceded by MST/tax cue without a phone cue).
    if (end >= 0 && /^-\d{3}(?!\d)/.test(text.slice(end, end + 5))) continue;
    const before = index >= 0 ? text.slice(Math.max(0, index - 32), index) : '';
    if (TAX_CUE_BEFORE.test(before) && !PHONE_CUE_BEFORE.test(before)) continue;
    const key = phoneKey(raw);
    if (key === null || !allowedKeys.has(key) || !PHONE_PATTERN.test(key)) continue;
    if (taxBases.has(key) && !PHONE_CUE_BEFORE.test(before)) continue;
    if (out.some((item) => item.value === key)) continue;
    out.push({ value: key, excerpt: snippetAround(text, index, raw.length) });
    if (out.length >= 5) break;
  }
  return out;
}

function taxCodesWithSnippets(text: string): Array<{ value: string; excerpt: string }> {
  const codes = taxCodesIn(text);
  if (codes.length === 0) return [];
  const out: Array<{ value: string; excerpt: string }> = [];
  for (const code of codes) {
    const pattern = new RegExp(`(?<![\\w.-])${code.replace('-', '-?')}(?!\\w|\\.\\d)`);
    const match = pattern.exec(text);
    const index = match?.index ?? -1;
    const before = index >= 0 ? text.slice(Math.max(0, index - 32), index) : '';
    const hasBranch = code.includes('-');
    const hasTaxCue = TAX_CUE_BEFORE.test(before);
    const hasPhoneCue = PHONE_CUE_BEFORE.test(before);
    if (!hasBranch && !hasTaxCue && (hasPhoneCue || VN_MOBILE_PREFIX.test(code))) continue;
    out.push({
      value: code,
      excerpt: snippetAround(text, index, match?.[0].length ?? code.length),
    });
  }
  return out;
}

function isUrlBoundaryChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    code <= 0x20 ||
    code === 0x7f ||
    ch === '<' ||
    ch === '>' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === '(' ||
    ch === '[' ||
    ch === '{'
  );
}

function isSchemePrefixChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === '+' ||
    ch === '-' ||
    ch === '.'
  );
}

const TRAILING_URL_PUNCT = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '"', "'"]);

function nextHttpStart(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length) {
    const low = text.indexOf('h', cursor);
    const up = text.indexOf('H', cursor);
    const idx = low < 0 ? up : up < 0 ? low : Math.min(low, up);
    if (idx < 0) return -1;
    const prefix8 = text.slice(idx, idx + 8).toLowerCase();
    if (prefix8 === 'https://' || prefix8.startsWith('http://')) {
      if (idx === 0 || !isSchemePrefixChar(text[idx - 1]!)) {
        return idx;
      }
    }
    cursor = idx + 1;
  }
  return -1;
}

function isExcludedWebsiteHost(url: string, excludedDomains: ReadonlySet<string>): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const bare = host.startsWith('www.') ? host.slice(4) : host;
    return excludedDomains.has(host) || excludedDomains.has(bare);
  } catch {
    return true;
  }
}

function websitesWithSnippets(text: string, excludedDomains: ReadonlySet<string>): Array<{ value: string; excerpt: string }> {
  const out: Array<{ value: string; excerpt: string }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = nextHttpStart(text, cursor);
    if (start < 0) break;
    let end = start;
    while (end < text.length && !isUrlBoundaryChar(text[end]!)) end += 1;
    cursor = Math.max(start + 7, end);
    while (end > start && TRAILING_URL_PUNCT.has(text[end - 1]!)) end -= 1;
    if (end <= start + 8) continue;
    const normalized = normalizePartyWebsite(text.slice(start, end));
    if (!normalized || isExcludedWebsiteHost(normalized, excludedDomains)) continue;
    if (out.some((item) => item.value === normalized)) continue;
    out.push({ value: normalized, excerpt: snippetAround(text, start, end - start) });
    if (out.length >= 5) break;
  }
  return out;
}

function prioritizeByConversation<T extends { conversationId: string }>(items: readonly T[], preferredConversationId?: string): T[] {
  if (!preferredConversationId) return [...items];
  const preferred: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (item.conversationId === preferredConversationId) preferred.push(item);
    else rest.push(item);
  }
  return [...preferred, ...rest];
}

export function extractDeterministicProfileCandidates(input: ExtractProfileCandidatesInput): ContactProfileSuggestions {
  const { party } = input;
  const currentParty: ContactProfileCurrentParty = {
    id: party.id,
    kind: party.kind,
    name: party.name,
    address: party.address,
    email: party.email,
    phone: party.phone,
    taxCode: party.taxCode,
    jobTitle: party.jobTitle ?? null,
    website: party.website ?? null,
    ...(party.hasCompany !== undefined ? { hasCompany: party.hasCompany } : {}),
    version: party.version,
  };
  const needEmail = isEmpty(currentParty.email);
  const needPhone = isEmpty(currentParty.phone);
  const needTaxCode = currentParty.kind === 'organization' && isEmpty(currentParty.taxCode);
  const needWebsite = isEmpty(currentParty.website);

  const filter = buildEmailFilter(input);
  const identities = prioritizeByConversation(input.channelIdentities ?? [], input.preferredConversationId);
  const bookings = input.bookings ?? [];
  const messages = prioritizeByConversation(input.messages ?? [], input.preferredConversationId);

  let emailCandidate: ContactProfileSuggestionItem | null = null;
  let phoneCandidate: ContactProfileSuggestionItem | null = null;
  let taxCodeCandidate: ContactProfileSuggestionItem | null = null;
  let websiteCandidate: ContactProfileSuggestionItem | null = null;

  // 1. Verified channel identities (highest priority).
  for (const identity of identities) {
    if (identity.sourceKind === 'email_sender') {
      const value = validEmail(identity.value, filter);
      if (value) {
        if (needEmail && !emailCandidate) {
          emailCandidate = {
            field: 'email',
            value,
            sourceKind: 'email_sender',
            sourceId: identity.conversationId,
            excerpt: truncateExcerpt(cleanText(value)),
            tainted: true,
          };
        }
        if (needWebsite && !websiteCandidate) {
          const domain = emailDomainOf(value);
          const site = domain && !filter.domains.has(domain) ? normalizePartyWebsite(`https://${domain}`) : null;
          if (site) {
            websiteCandidate = {
              field: 'website',
              value: site,
              sourceKind: 'email_sender',
              sourceId: identity.conversationId,
              excerpt: truncateExcerpt(cleanText(value)),
              tainted: true,
            };
          }
        }
      }
    }
    if (needPhone && !phoneCandidate && identity.sourceKind === 'whatsapp_sender') {
      const value = validPhone(identity.value);
      if (value) {
        phoneCandidate = {
          field: 'phone',
          value,
          sourceKind: 'whatsapp_sender',
          sourceId: identity.conversationId,
          excerpt: truncateExcerpt(cleanText(identity.value)),
          tainted: true,
        };
      }
    }
  }

  // 2. Confirmed bookings visible to the caller.
  for (const booking of bookings) {
    if (needEmail && !emailCandidate) {
      const direct = validEmail(booking.email, filter);
      if (direct) {
        emailCandidate = {
          field: 'email',
          value: direct,
          sourceKind: 'booking',
          sourceId: booking.id,
          excerpt: truncateExcerpt(cleanText(booking.title ? `${booking.title}: ${direct}` : direct)),
          tainted: true,
        };
      } else if (booking.note) {
        const fromNote = emailsWithSnippets(booking.note, filter)[0];
        if (fromNote) {
          emailCandidate = {
            field: 'email',
            value: fromNote.value,
            sourceKind: 'booking',
            sourceId: booking.id,
            excerpt: fromNote.excerpt,
            tainted: true,
          };
        }
      }
    }
    if (needPhone && !phoneCandidate) {
      const direct = validPhone(booking.phone);
      if (direct) {
        phoneCandidate = {
          field: 'phone',
          value: direct,
          sourceKind: 'booking',
          sourceId: booking.id,
          excerpt: truncateExcerpt(cleanText(booking.title ? `${booking.title}: ${booking.phone ?? direct}` : (booking.phone ?? direct))),
          tainted: true,
        };
      } else if (booking.note) {
        const fromNote = phonesWithSnippets(booking.note)[0];
        if (fromNote) {
          phoneCandidate = {
            field: 'phone',
            value: fromNote.value,
            sourceKind: 'booking',
            sourceId: booking.id,
            excerpt: fromNote.excerpt,
            tainted: true,
          };
        }
      }
    }
    if (needTaxCode && !taxCodeCandidate && booking.note) {
      const fromNote = taxCodesWithSnippets(booking.note)[0];
      if (fromNote) {
        taxCodeCandidate = {
          field: 'taxCode',
          value: fromNote.value,
          sourceKind: 'booking',
          sourceId: booking.id,
          excerpt: fromNote.excerpt,
          tainted: true,
        };
      }
    }
    if (needWebsite && !websiteCandidate && booking.note) {
      const fromNote = websitesWithSnippets(booking.note, filter.domains)[0];
      if (fromNote) {
        websiteCandidate = {
          field: 'website',
          value: fromNote.value,
          sourceKind: 'booking',
          sourceId: booking.id,
          excerpt: fromNote.excerpt,
          tainted: true,
        };
      }
    }
  }

  // 3. Newest inbound conversation messages (head + signature tail).
  for (const msg of messages) {
    if (
      (!needEmail || emailCandidate) &&
      (!needPhone || phoneCandidate) &&
      (!needTaxCode || taxCodeCandidate) &&
      (!needWebsite || websiteCandidate)
    ) {
      break;
    }
    const chunks = msg.tail ? [msg.head, msg.tail] : [msg.head];
    for (const chunk of chunks) {
      if (!chunk) continue;
      if (needEmail && !emailCandidate) {
        const found = emailsWithSnippets(chunk, filter)[0];
        if (found) {
          emailCandidate = {
            field: 'email',
            value: found.value,
            sourceKind: 'conversation_message',
            sourceId: msg.id,
            excerpt: found.excerpt,
            tainted: true,
          };
        }
      }
      if (needPhone && !phoneCandidate) {
        const found = phonesWithSnippets(chunk)[0];
        if (found) {
          phoneCandidate = {
            field: 'phone',
            value: found.value,
            sourceKind: 'conversation_message',
            sourceId: msg.id,
            excerpt: found.excerpt,
            tainted: true,
          };
        }
      }
      if (needTaxCode && !taxCodeCandidate) {
        const found = taxCodesWithSnippets(chunk)[0];
        if (found) {
          taxCodeCandidate = {
            field: 'taxCode',
            value: found.value,
            sourceKind: 'conversation_message',
            sourceId: msg.id,
            excerpt: found.excerpt,
            tainted: true,
          };
        }
      }
      if (needWebsite && !websiteCandidate) {
        const found = websitesWithSnippets(chunk, filter.domains)[0];
        if (found) {
          websiteCandidate = {
            field: 'website',
            value: found.value,
            sourceKind: 'conversation_message',
            sourceId: msg.id,
            excerpt: found.excerpt,
            tainted: true,
          };
        }
      }
    }
  }

  const fields = [emailCandidate, phoneCandidate, taxCodeCandidate, websiteCandidate].filter(
    (item): item is ContactProfileSuggestionItem => item !== null,
  );
  return {
    partyId: currentParty.id,
    ai: 'off',
    currentParty,
    fields,
  };
}

export const contactProfileSuggestions = defineQuery({
  name: 'crm.contact.profile_suggestions',
  input: zContactProfileSuggestInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ContactProfileSuggestions> => {
    const { rows: partyRows } = await sql<{
      id: string;
      kind: 'organization' | 'person';
      name: string;
      address: string | null;
      email: string | null;
      phone: string | null;
      tax_code: string | null;
      job_title: string | null;
      website: string | null;
      company_id: string | null;
      version: number;
    }>`
      SELECT p.id, p.kind, p.name, p.address, p.email, p.phone, p.tax_code, p.job_title, p.website, p.company_id, p.version
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ${input.partyId}::uuid
        AND p.duplicate_of IS NULL
    `.execute(ctx.trx);
    const row = partyRows[0];
    if (!row) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');

    const party: ContactProfileCurrentParty = {
      id: row.id,
      kind: row.kind,
      name: row.name,
      address: row.address,
      email: row.email,
      phone: row.phone,
      taxCode: row.tax_code,
      jobTitle: row.job_title,
      website: row.website,
      hasCompany: row.company_id !== null,
      version: row.version,
    };

    const nothingMissing =
      !isEmpty(party.email) &&
      !isEmpty(party.phone) &&
      !isEmpty(party.website) &&
      (party.kind !== 'organization' || !isEmpty(party.taxCode));
    if (nothingMissing) {
      return { partyId: party.id, ai: 'off', currentParty: party, fields: [] };
    }

    const { rows: tenantRows } = await sql<{
      contact_email: string | null;
      inbound_token: string | null;
      conversation_token: string | null;
    }>`
      SELECT t.contact_email, t.inbound_token, t.conversation_token
      FROM ludy_kernel.tenant t
      WHERE t.org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const tenant = tenantRows[0];
    const excludedEmails = tenant?.contact_email ? [tenant.contact_email] : [];
    const ownDomain = emailDomainOf(tenant?.contact_email ?? null);
    const excludedDomains = ownDomain ? [ownDomain] : [];
    const excludedLocalTokens = [tenant?.inbound_token, tenant?.conversation_token].filter((v): v is string => Boolean(v));

    const orderConversations = input.conversationId
      ? sql`CASE WHEN c.id = ${input.conversationId}::uuid THEN 0 ELSE 1 END, c.last_inbound_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC`
      : sql`c.last_inbound_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC`;

    const conversationRows = await sql<{
      id: string;
      kind: string;
      sender_unverified: boolean;
      provider: string;
      external_user_id: string | null;
      erased_at: Date | string | null;
    }>`
      SELECT c.id, c.kind, c.sender_unverified, ch.provider, i.external_user_id, i.erased_at
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ${party.id}::uuid
        AND c.party_linked_by = 'person'
      ORDER BY ${orderConversations}
      LIMIT 40
    `.execute(ctx.trx);

    // Only prioritize conversationId if it belongs to partyId and is readable under caller RLS.
    const verifiedConversationId = input.conversationId && conversationRows.rows.some((c) => c.id === input.conversationId) ? input.conversationId : undefined;

    const channelIdentities: ProfileSuggestChannelIdentity[] = [];
    for (const c of conversationRows.rows) {
      if (c.erased_at !== null || !c.external_user_id) continue;
      if (c.kind === 'email' && !c.sender_unverified) {
        channelIdentities.push({ conversationId: c.id, sourceKind: 'email_sender', value: c.external_user_id });
      } else if (c.provider === 'whatsapp') {
        channelIdentities.push({ conversationId: c.id, sourceKind: 'whatsapp_sender', value: c.external_user_id });
      }
    }

    const orderMessages = verifiedConversationId
      ? sql`CASE WHEN m.conversation_id = ${verifiedConversationId}::uuid THEN 0 ELSE 1 END, m.id DESC`
      : sql`m.id DESC`;

    const messageRows = await sql<{
      id: string;
      conversation_id: string;
      head: string;
      tail: string;
      body_len: number;
    }>`
      SELECT m.id,
             m.conversation_id,
             pg_catalog.left(COALESCE(m.body, ''), 2000) AS head,
             pg_catalog.right(COALESCE(m.body, ''), 1500) AS tail,
             pg_catalog.char_length(COALESCE(m.body, ''))::int AS body_len
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ${party.id}::uuid
        AND c.party_linked_by = 'person'
        AND m.direction = 'in'
        AND m.platform_removed_at IS NULL
      ORDER BY ${orderMessages}
      LIMIT 40
    `.execute(ctx.trx);

    const messages: ProfileSuggestMessage[] = messageRows.rows.map((m) => ({
      id: m.id,
      conversationId: m.conversation_id,
      head: m.head,
      tail: m.body_len > 2000 ? m.tail : '',
    }));

    const bookingRows = await sql<{ id: string }>`
      SELECT b.id
      FROM ludy_crm.booking b
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.party_id = ${party.id}::uuid
        AND b.party_unverified = false
        AND b.status = 'confirmed'
      ORDER BY b.starts_at DESC, b.id DESC
      LIMIT 10
    `.execute(ctx.trx);

    const bookings: ProfileSuggestBooking[] = [];
    for (const b of bookingRows.rows) {
      try {
        const readable = await readableBooking(ctx, b.id);
        if (readable.status !== 'confirmed') continue;
        bookings.push({
          id: readable.id,
          title: readable.eventType.title,
          email: readable.visitor.email,
          phone: readable.visitor.phone,
          note: readable.visitor.note,
        });
      } catch (err) {
        if (!(err instanceof DomainError && err.code === 'BOOKING_NOT_FOUND')) throw err;
      }
    }

    return extractDeterministicProfileCandidates({
      party,
      ...(verifiedConversationId ? { preferredConversationId: verifiedConversationId } : {}),
      channelIdentities,
      bookings,
      messages,
      excludedEmails,
      excludedDomains,
      excludedLocalTokens,
    });
  },
});

export const contactProfileExtractSource = defineQuery({
  name: 'crm.contact.profile_extract_source',
  input: zContactProfileExtractSourceInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ContactProfileExtractSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const { rows: partyRows } = await sql<{
      id: string;
      kind: 'organization' | 'person';
      name: string;
      address: string | null;
      email: string | null;
      phone: string | null;
      tax_code: string | null;
      job_title: string | null;
      website: string | null;
      version: number;
      company_id: string | null;
    }>`
      SELECT p.id, p.kind, p.name, p.address, p.email, p.phone, p.tax_code, p.job_title, p.website, p.version, p.company_id
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ${input.partyId}::uuid
        AND p.duplicate_of IS NULL
    `.execute(ctx.trx);
    const row = partyRows[0];
    if (!row) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');

    const currentParty: ContactProfileCurrentParty = {
      id: row.id,
      kind: row.kind,
      name: row.name,
      address: row.address,
      email: row.email,
      phone: row.phone,
      taxCode: row.tax_code,
      jobTitle: row.job_title,
      website: row.website,
      hasCompany: row.company_id !== null,
      version: row.version,
    };

    const missing = {
      phone: isEmpty(currentParty.phone),
      jobTitle: isEmpty(currentParty.jobTitle),
      website: isEmpty(currentParty.website),
      companyName: currentParty.kind === 'person' && row.company_id === null,
    };

    const aiGateRes = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
    `.execute(ctx.trx);
    const aiGate = aiGateRes.rows[0];

    const settingRes = await sql<{ auto_draft: boolean }>`
      SELECT auto_draft FROM ludy_kernel.conversation_setting WHERE org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const wordsAllowed = settingRes.rows[0]?.auto_draft ?? true;

    if (!wordsAllowed) {
      return zContactProfileExtractSourceOutput.parse({
        aiStopped: aiGate?.ai_stopped === true,
        aiBudgetSpent: aiGate?.budget_spent === true,
        wordsAllowed: false,
        currentParty,
        missing,
        verifiedDomains: [],
        excludedDomains: [],
        messages: [],
      });
    }

    const { rows: tenantRows } = await sql<{ contact_email: string | null }>`
      SELECT t.contact_email
      FROM ludy_kernel.tenant t
      WHERE t.org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const ownDomain = emailDomainOf(tenantRows[0]?.contact_email ?? null);

    const orderConversations = input.conversationId
      ? sql`CASE WHEN c.id = ${input.conversationId}::uuid THEN 0 ELSE 1 END, c.last_inbound_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC`
      : sql`c.last_inbound_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC`;

    const conversationRows = await sql<{
      id: string;
      kind: string;
      sender_unverified: boolean;
      external_user_id: string | null;
      erased_at: Date | string | null;
    }>`
      SELECT c.id, c.kind, c.sender_unverified, i.external_user_id, i.erased_at
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ${currentParty.id}::uuid
        AND c.party_linked_by = 'person'
      ORDER BY ${orderConversations}
      LIMIT 40
    `.execute(ctx.trx);

    const verifiedConversationId =
      input.conversationId && conversationRows.rows.some((c) => c.id === input.conversationId) ? input.conversationId : undefined;

    const verifiedDomains: string[] = [];
    for (const c of conversationRows.rows) {
      if (c.erased_at !== null || !c.external_user_id) continue;
      if (c.kind === 'email' && !c.sender_unverified) {
        const domain = emailDomainOf(c.external_user_id);
        if (domain && domain !== ownDomain && !verifiedDomains.includes(domain)) {
          verifiedDomains.push(domain);
          if (verifiedDomains.length >= 20) break;
        }
      }
    }

    const orderMessages = verifiedConversationId
      ? sql`CASE WHEN m.conversation_id = ${verifiedConversationId}::uuid THEN 0 ELSE 1 END, m.sent_at DESC, m.id DESC`
      : sql`m.sent_at DESC, m.id DESC`;

    const messageRows = await sql<{
      id: string;
      conversation_id: string;
      body: string;
    }>`
      SELECT m.id,
             m.conversation_id,
             pg_catalog.right(COALESCE(m.body, ''), ${PROFILE_EXTRACT_BODY_CAP}) AS body
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ${currentParty.id}::uuid
        AND c.party_linked_by = 'person'
        AND m.direction = 'in'
        AND m.platform_removed_at IS NULL
        AND m.hidden_at IS NULL
        AND COALESCE(m.body, '') <> ''
      ORDER BY ${orderMessages}
      LIMIT ${PROFILE_EXTRACT_MESSAGES_MAX}
    `.execute(ctx.trx);

    return zContactProfileExtractSourceOutput.parse({
      aiStopped: aiGate?.ai_stopped === true,
      aiBudgetSpent: aiGate?.budget_spent === true,
      wordsAllowed: true,
      currentParty,
      missing,
      verifiedDomains,
      excludedDomains: ownDomain ? [ownDomain] : [],
      messages: messageRows.rows.map((m) => ({
        id: m.id,
        conversationId: m.conversation_id,
        body: m.body,
      })),
    });
  },
});

export const contactProfileExtractAudit = defineCommand({
  name: 'crm.contact.profile_extract.audit',
  input: zContactProfileExtractAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: WRITERS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới ghi nhận lượt đọc chữ ký liên hệ');
    }
    ctx.audit({
      targetPartyId: input.targetPartyId,
      aiState: input.aiState,
      messagesCount: input.messagesCount,
      sourceChars: input.sourceChars,
      fieldsCount: input.fieldsCount,
      refusedCode: input.refusedCode,
    });
    return { ok: true };
  },
});

export const profileSuggestCommands = [contactProfileExtractAudit];
export const profileSuggestQueries = [contactProfileSuggestions, contactProfileExtractSource];
