// A party, a vendor or a customer (#887): its name and contact details corrected by hand. Owners, admins and members
// edit them (R1). The editor sends the version it read: when someone else saved in between, the edit is refused
// rather than silently overwriting theirs. The runtime audits every edit; the detail keeps the names of the fields that
// changed, and a marker naming the class in place of the old and the new name, tax code and address (a party may be a
// person, and its tax code that person's national id; auditValue, #1626).
// The tax code is how an e-invoice finds its party (finance's upsertParty), so it can be added to a party without one
// but never changed or removed: a party recorded under a wrong tax code is merged with "mark duplicate" (#887).
import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database } from '@ludy/db';
import {
  PARTY_JOB_TITLE_MAX_LENGTH,
  PARTY_WEBSITE_MAX_LENGTH,
  auditValue,
  normalizePartyJobTitle,
  normalizePartyWebsite,
  normalizeTaxCode,
  zDuplicateHintsInput,
  zId,
  zPartyCreate,
  zPartyFillContact,
  zPartyKind,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { kernelManifest } from './manifest.ts';
import { seesEveryEntity } from './file-status.ts';
import { normalizeAddress } from './org-address.ts';

const PARTY = kernelManifest.tables.ludy_kernel.party;
// Mirrors personal-data.ts without importing that frozen-importer module.
const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';

export const PARTY_NAME_MAX_LENGTH = 300;
const EMAIL_MAX_LENGTH = 254;
const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;

// Each field as stored: one line, no control characters, null when empty, undefined when it cannot be stored.
function oneLine(raw: string, max: number): string | null | undefined {
  const value = raw.replace(/\s+/g, ' ').trim();
  if (value === '') return null;
  return value.length > max || /\p{Cc}/u.test(value) ? undefined : value;
}

function normalizeEmail(raw: string | null): string | null | undefined {
  const value = raw === null ? null : oneLine(raw, EMAIL_MAX_LENGTH);
  if (!value) return value;
  return z.email().safeParse(value).success ? value : undefined;
}

function normalizePhone(raw: string | null): string | null | undefined {
  const value = raw === null ? null : oneLine(raw, 30);
  if (!value) return value;
  return PHONE_PATTERN.test(value) ? value : undefined;
}

const zText = (max: number) => z.string().max(max).nullable();

interface PartyFieldsInput {
  name: string;
  taxCode?: string | null | undefined;
  address?: string | null | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
  jobTitle?: string | null | undefined;
  website?: string | null | undefined;
}

// A party's fields as stored, or the 422 that says which cannot be: the same checks for an edit and for a new party.
function normalizedFields(input: PartyFieldsInput) {
  const name = oneLine(input.name, PARTY_NAME_MAX_LENGTH);
  if (!name) throw new DomainError('INVALID_PARTY_NAME', 422, `Tên không hợp lệ: một dòng, tối đa ${PARTY_NAME_MAX_LENGTH} ký tự`);
  const address = input.address == null ? null : normalizeAddress(input.address);
  if (address === undefined) throw new DomainError('INVALID_ADDRESS', 422, 'Địa chỉ không hợp lệ: một dòng, tối đa 500 ký tự');
  const email = normalizeEmail(input.email ?? null);
  if (email === undefined) throw new DomainError('INVALID_EMAIL', 422, 'Email không hợp lệ');
  const phone = normalizePhone(input.phone ?? null);
  if (phone === undefined) throw new DomainError('INVALID_PHONE', 422, 'Số điện thoại không hợp lệ: chữ số, dấu cách, dấu +, -, . và ngoặc, tối đa 30 ký tự');
  const jobTitle = normalizePartyJobTitle(input.jobTitle ?? null);
  if (jobTitle === undefined) {
    throw new DomainError('INVALID_JOB_TITLE', 422, `Chức danh không hợp lệ: một dòng, tối đa ${PARTY_JOB_TITLE_MAX_LENGTH} ký tự`);
  }
  const website = normalizePartyWebsite(input.website ?? null);
  if (website === undefined) {
    throw new DomainError('INVALID_WEBSITE', 422, `Website không hợp lệ: địa chỉ http:// hoặc https:// công khai, tối đa ${PARTY_WEBSITE_MAX_LENGTH} ký tự`);
  }
  const rawTaxCode = input.taxCode?.trim() || null;
  const taxCode = rawTaxCode ? normalizeTaxCode(rawTaxCode) : null;
  if (rawTaxCode && !taxCode) {
    throw new DomainError('INVALID_TAX_CODE', 422, 'Mã số thuế không hợp lệ: 10 chữ số, 10 chữ số kèm 3 chữ số đơn vị phụ thuộc, hoặc 12 chữ số');
  }
  return { name, address, email, phone, taxCode, jobTitle, website };
}

// The same checks without throwing, for the contact import (CRM plan 5, #2229): each row of a file either gives the fields as
// a party stores them or the fixed code of the first one that cannot be stored, so the preview can say so per row.
export type PartyFieldsCheck =
  | { ok: true; fields: ReturnType<typeof normalizedFields> }
  | { ok: false; reason: 'INVALID_NAME' | 'INVALID_ADDRESS' | 'INVALID_EMAIL' | 'INVALID_PHONE' | 'INVALID_TAX_CODE' };
const FIELD_REASONS: Record<string, Extract<PartyFieldsCheck, { ok: false }>['reason']> = {
  INVALID_PARTY_NAME: 'INVALID_NAME',
  INVALID_ADDRESS: 'INVALID_ADDRESS',
  INVALID_EMAIL: 'INVALID_EMAIL',
  INVALID_PHONE: 'INVALID_PHONE',
  INVALID_TAX_CODE: 'INVALID_TAX_CODE',
};
export function checkPartyFields(input: Omit<PartyFieldsInput, 'jobTitle' | 'website'>): PartyFieldsCheck {
  try {
    return { ok: true, fields: normalizedFields(input) };
  } catch (error) {
    const reason = error instanceof DomainError ? FIELD_REASONS[error.code] : undefined;
    if (!reason) throw error;
    return { ok: false, reason };
  }
}

// Whether anything points at a party: a document or a voucher or a ledger line of the books, a vendor or categorization rule, a deal, a booking, a person who works at
// it, a party merged into it, or a contact thread. A note linked to the party and a staged import match (of a duplicate or of a company) do not hold the kind: none reads it, and the commit reads the party again under a lock. The database test lists
// every foreign key to party, so a table added later has to be put on one side or the other.
// A party nothing points at may change its kind (#2438: a party made by an invoice is a company by default, and a person fixes it in one click); one that is pointed at
// keeps it, so no record changes meaning under the books. The other modules' tables are read, never written (as personal-data.ts reads them).
export const PARTY_KIND_HOLDERS = [
  ['ludy_finance.purchase_document', 'party_id'],
  ['ludy_finance.cash_voucher', 'party_id'],
  ['ludy_finance.journal_line', 'party_id'],
  ['ludy_finance.vendor_account_rule', 'party_id'],
  ['ludy_finance.categorization_rule', 'vendor_party_id'],
  ['ludy_finance.expense_categorization_rule', 'vendor_party_id'],
  ['ludy_finance.bank_party_rule', 'party_id'],
  ['ludy_crm.deal', 'party_id'],
  ['ludy_crm.booking', 'party_id'],
  // A quote names the buyer it was made for (#2693): a kind flip under it would change what the document means.
  ['ludy_crm.quote', 'party_id'],
  // A sales order names the buyer of the quote it froze (#2696): the same kind rule as the quote.
  ['ludy_crm.sales_order', 'party_id'],
  // Custom field values bind a party as either contact (person) or company (organization) (#12122): a kind flip would orphan them and skip PDPL erasure.
  ['ludy_crm.custom_field_value', 'party_id'],
  // Recurring retainers bind a customer party to its renewal schedule (#12304): the same kind rule as deals and sales orders.
  ['ludy_crm.retainer', 'party_id'],
  // A marketplace platform's party (#2516): the entries that name it as the counterparty of 131 must keep reading an organization.
  ['ludy_finance.marketplace_party', 'party_id'],
  ['ludy_kernel.conversation_identity', 'party_id'],
  ['ludy_kernel.conversation', 'party_id'],
  ['ludy_kernel.party', 'company_id'],
  ['ludy_kernel.party', 'duplicate_of'],
] as const;

async function partyPointedAt(ctx: CommandContext, partyId: string): Promise<boolean> {
  const holders = PARTY_KIND_HOLDERS.map(([table, column]) => sql`EXISTS (SELECT 1 FROM ${sql.table(table)} x WHERE x.org_id = ${ctx.orgId}::uuid AND x.${sql.id(column)} = ${partyId}::uuid)`);
  const { rows } = await sql<{ used: boolean }>`SELECT (${sql.join(holders, sql` OR `)}) AS used`.execute(ctx.trx);
  return rows[0]?.used === true;
}

export const updateParty = defineCommand({
  name: 'kernel.party.update',
  input: z.object({
    partyId: zId,
    version: z.number().int().min(1),
    name: z.string().max(1000),
    taxCode: zText(40),
    address: zText(2000),
    email: zText(1000),
    phone: zText(100),
    jobTitle: zText(500).optional(),
    website: zText(1000).optional(),
    // The kind, when the editor changes it (#2438): allowed only for a party nothing points at, and a person with a company clears the link first.
    kind: zPartyKind.optional(),
    // Explicit confirmation of an AI-filled unverified email or phone without changing its text (#8311).
    confirmEmail: z.boolean().optional(),
    confirmPhone: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    const { name, address, email, phone, taxCode, jobTitle: parsedJobTitle, website: parsedWebsite } = normalizedFields(input);

    // Locked: two edits of one party wait for each other, and the second sees the first one's version.
    const before = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select([
        'id',
        'kind',
        'name',
        'tax_code',
        'address',
        'email',
        'email_trust',
        'phone',
        'phone_trust',
        'job_title',
        'website',
        'version',
        'company_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    if (before.version !== input.version) {
      throw new DomainError('PARTY_CHANGED', 409, 'Thông tin này vừa được người khác sửa; hãy mở lại rồi sửa tiếp', { version: before.version });
    }
    if (before.tax_code !== null && taxCode !== before.tax_code) {
      throw new DomainError('PARTY_TAX_CODE_LOCKED', 422, 'Mã số thuế đã có thì không sửa hay xóa được; nếu ghi nhầm, hãy gộp với đối tác đúng');
    }
    if (before.tax_code === null && taxCode !== null) {
      const other = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'kind'])
        .where('org_id', '=', ctx.orgId)
        .where('tax_code', '=', taxCode)
        .executeTakeFirst();
      if (other) {
        throw new DomainError(
          'PARTY_TAX_CODE_TAKEN',
          409,
          `Mã số thuế ${taxCode} đã thuộc một đối tác khác; hãy gộp hai đối tác`,
          other.kind === 'person' ? undefined : { partyId: other.id },
        );
      }
    }

    const kind = input.kind ?? before.kind;
    if (kind !== before.kind) {
      if (before.company_id !== null) throw new DomainError('PARTY_HAS_COMPANY', 422, 'Hãy bỏ liên kết với công ty của người này trước khi đổi loại');
      // The check reads the books and the threads as the member. The restrictive entity policies of the books hide the rows of another entity from a member limited
      // to one, and a private message is read by owners and admins only (a member's channel limit hides more): only an owner or an admin who sees every entity can say
      // that nothing points at the party.
      const { rows: scope } = await sql<{ every: boolean }>`SELECT ${seesEveryEntity} AS every`.execute(ctx.trx);
      if ((ctx.role !== 'owner' && ctx.role !== 'admin') || scope[0]?.every !== true) {
        throw new DomainError('PARTY_KIND_SCOPE', 403, 'Chỉ chủ doanh nghiệp hoặc quản trị viên, những người xem được mọi sổ sách và hội thoại, mới đổi được loại đối tác');
      }
      if (await partyPointedAt(ctx, before.id)) {
        throw new DomainError('PARTY_KIND_LOCKED', 422, 'Đối tác này đã có chứng từ, quy tắc kế toán, cơ hội, lịch hẹn, hội thoại hay người liên hệ gắn vào nên không đổi loại được');
      }
    }
    const jobTitle = input.jobTitle === undefined ? before.job_title : parsedJobTitle;
    const website = input.website === undefined ? before.website : parsedWebsite;
    const next = { kind, name, tax_code: taxCode, address, email, phone, job_title: jobTitle, website };
    const changed = (Object.keys(next) as Array<keyof typeof next>).filter((key) => before[key] !== next[key]);
    const clearEmailTrust = before.email_trust !== null && (next.email !== before.email || next.email === null || input.confirmEmail === true);
    const clearPhoneTrust = before.phone_trust !== null && (next.phone !== before.phone || next.phone === null || input.confirmPhone === true);
    if (changed.length === 0 && !clearEmailTrust && !clearPhoneTrust) return { partyId: before.id, version: before.version };
    const updated = await ctx.trx
      .updateTable('ludy_kernel.party')
      .set({
        ...next,
        ...(clearEmailTrust ? { email_trust: null, email_source_conversation_id: null } : {}),
        ...(clearPhoneTrust ? { phone_trust: null, phone_source_conversation_id: null } : {}),
        source_trust: 'user',
        version: before.version + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .returning('version')
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        // Another party took the tax code after the check above (the unique index decides).
        if ((error as { code?: string }).code === '23505') {
          throw new DomainError('PARTY_TAX_CODE_TAKEN', 409, `Mã số thuế ${taxCode} đã thuộc một đối tác khác; hãy gộp hai đối tác`);
        }
        throw error;
      });
    if (next.email !== null && (next.email !== before.email || clearEmailTrust)) {
      await syncPartyEmailContactPoint(ctx, before.id, next.email);
    }
    const publicFields = { name: 'name', tax_code: 'taxCode', address: 'address' } as const;
    const auditFieldNames: Partial<Record<keyof typeof next, string>> = { tax_code: 'taxCode', job_title: 'jobTitle' };
    const previous: Record<string, unknown> = {};
    const values: Record<string, unknown> = {};
    for (const key of changed) {
      if (key in publicFields) {
        const field = publicFields[key as keyof typeof publicFields];
        previous[field] = auditValue(PARTY, key, before[key]);
        values[field] = auditValue(PARTY, key, next[key]);
      }
    }
    const auditChanged = [
      ...changed.map((key) => auditFieldNames[key] ?? key),
      ...(clearEmailTrust ? ['emailTrust'] : []),
      ...(clearPhoneTrust ? ['phoneTrust'] : []),
    ];
    ctx.audit({ partyId: before.id, changed: auditChanged, previous, next: values });
    await ctx.activity('kernel.party', before.id, 'party.updated', before.name === name ? 'Sửa thông tin' : 'Đổi tên');
    return { partyId: before.id, version: updated.version };
  },
});


// A person or a company by hand (CRM plan 5, step K4, #2228): the contacts of the CRM are the org's parties, and until now
// they came from invoices, extraction and bookings only. The fields are checked as kernel.party.update checks them; a tax
// code another organization already uses refuses with that company named, so the member opens it instead of making a second one,
// while a conflict with an existing person (national ID, #2255, following party_link_for_tax_code) returns a generic 409 without
// naming or identifying that person. The party starts as the member's own entry (source_trust 'user') and writes party.created on
// its timeline. Owners, admins and members add contacts; viewers read only, and no agent adds one.
export const createParty = defineCommand({
  name: 'kernel.party.create',
  input: zPartyCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  handler: (ctx, input): Promise<{ partyId: string; version: number }> => createPartyAs(ctx, input, 'user'),
});

// The create itself, for the person's own command ('user': their entry) and for the one an MCP grant runs (kernel.mcp.party_create, 'external' with per-field 'unverified' trust marks).
export async function createPartyAs(
  ctx: CommandContext,
  input: z.infer<typeof zPartyCreate>,
  trust: 'user' | 'external',
  fieldTrust: 'unverified' | null = null,
): Promise<{ partyId: string; version: number }> {
  const { name, address, email, phone, taxCode, jobTitle, website } = normalizedFields(input);
  if (taxCode) {
    const other = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'kind', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('tax_code', '=', taxCode)
      .executeTakeFirst();
    if (other) {
      if (other.kind === 'person') {
        throw new DomainError('PARTY_TAX_CODE_TAKEN', 409, `Mã số thuế ${taxCode} đã thuộc về một liên hệ khác`);
      }
      throw new DomainError('PARTY_TAX_CODE_TAKEN', 409, `Mã số thuế ${taxCode} đã thuộc về ${other.name}`, { partyId: other.id, name: other.name });
    }
  }
  // The id is given here and the row inserted without RETURNING: once party carries its legal-entity policy (#1538) a
  // RETURNING check could not see the link the party_link_new trigger adds in the same statement (#1280).
  const created = { id: randomUUID(), version: 1 };
  await ctx.trx
    .insertInto('ludy_kernel.party')
    .values({
      id: created.id,
      org_id: ctx.orgId,
      kind: input.kind,
      name,
      tax_code: taxCode,
      address,
      email,
      email_trust: email !== null ? fieldTrust : null,
      email_source_conversation_id: null,
      phone,
      phone_trust: phone !== null ? fieldTrust : null,
      phone_source_conversation_id: null,
      job_title: jobTitle,
      website,
      source_trust: trust,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .execute()
    .catch((error: unknown) => {
      // Another transaction took the tax code after the check above (the unique index decides).
      if ((error as { code?: string }).code === '23505' && taxCode) {
        throw new DomainError('PARTY_TAX_CODE_TAKEN', 409, `Mã số thuế ${taxCode} đã thuộc về một liên hệ khác`);
      }
      throw error;
    });
  // Keep contact_point synchronized for member-created parties without changing external MCP party_create write sets.
  if (trust === 'user' && email !== null) {
    await syncPartyEmailContactPoint(ctx, created.id, email);
  }
  // The names of the fields that were given, never their values (the markers below stand for the classified ones).
  const given = ['name'];
  if (taxCode !== null) given.push('taxCode');
  if (address !== null) given.push('address');
  if (email !== null) given.push('email');
  if (phone !== null) given.push('phone');
  if (jobTitle !== null) given.push('jobTitle');
  if (website !== null) given.push('website');
  ctx.audit({
    partyId: created.id,
    kind: input.kind,
    fields: given,
    name: auditValue(PARTY, 'name', name),
    taxCode: auditValue(PARTY, 'tax_code', taxCode),
    address: auditValue(PARTY, 'address', address),
  });
  await ctx.activity('kernel.party', created.id, 'party.created', 'Thêm liên hệ');
  return { partyId: created.id, version: created.version };
}

// Mirrors ludy_kernel.phone_key(text) in SQL so phone evidence matching handles Vietnam +84/84/0 and punctuation identically.
export function canonicalPhoneKey(raw: string): string | null {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits === '') return null;
  const intl = /^\s*\+/.test(raw) || digits.startsWith('00');
  const d = digits.startsWith('00') ? digits.slice(2) : digits;
  if (d === '') return null;
  if (d.startsWith('84') && (intl || d.length === 11 || d.length === 12)) {
    return `0${d.slice(2).replace(/^0/, '')}`;
  }
  return d;
}

const EVIDENCE_EMAIL_RE = /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,24}(?![a-zA-Z0-9-]|\.[a-zA-Z0-9])/g;
// Disjoint separator and digit classes guarantee linear-time matching without backtracking, bounded by digit boundaries so substrings of longer order/tracking numbers never match.
const EVIDENCE_PHONE_RE = /(?<![0-9])\+?[0-9](?:[ .()-]{0,3}[0-9]){2,20}(?![0-9])/g;
const EVIDENCE_MESSAGE_LIMIT = 200;

export interface ConversationContactEvidence {
  found: boolean;
  emailMatched: boolean;
  phoneMatched: boolean;
}

// Deterministic thread-evidence check (#8311): verifies that each requested email/phone actually appears in the thread's
// verified sender identity or an inbound, non-removed, non-hidden customer message in that conversation.
export async function conversationShowsContact(
  trx: Transaction<Database>,
  orgId: string,
  conversationId: string,
  wanted: { email?: string | undefined; phone?: string | undefined },
): Promise<ConversationContactEvidence> {
  const conv = await trx
    .selectFrom('ludy_kernel.conversation as c')
    .leftJoin('ludy_kernel.conversation_identity as i', (join) => join.onRef('i.org_id', '=', 'c.org_id').onRef('i.id', '=', 'c.identity_id'))
    .select(['c.id', 'c.kind', 'c.sender_unverified', 'c.identity_id', 'i.provider', 'i.external_user_id', 'i.erased_at'])
    .where('c.org_id', '=', orgId)
    .where('c.id', '=', conversationId)
    .limit(1)
    .executeTakeFirst();
  if (!conv) return { found: false, emailMatched: false, phoneMatched: false };

  const targetEmail = wanted.email !== undefined ? wanted.email.trim().toLowerCase() : null;
  const targetPhoneKey = wanted.phone !== undefined ? canonicalPhoneKey(wanted.phone) : null;
  const targetPhoneDigits = wanted.phone !== undefined ? wanted.phone.replace(/[^0-9]/g, '') : null;

  let emailMatched = wanted.email === undefined;
  let phoneMatched = wanted.phone === undefined;

  if (!emailMatched && targetEmail !== null && targetEmail !== '' && conv.kind === 'email' && !conv.sender_unverified && conv.erased_at === null && conv.provider === 'email' && (conv.external_user_id ?? '').trim().toLowerCase() === targetEmail) {
    emailMatched = true;
  }
  if (
    !phoneMatched &&
    targetPhoneKey !== null &&
    conv.erased_at === null &&
    (conv.provider === 'whatsapp' || conv.provider === 'sms') &&
    conv.external_user_id !== null &&
    /^[0-9+ ()-]{7,20}$/.test(conv.external_user_id.trim()) &&
    canonicalPhoneKey(conv.external_user_id) === targetPhoneKey
  ) {
    phoneMatched = true;
  }

  if (!emailMatched || !phoneMatched) {
    const msgs = await trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['body', 'kind', 'sender_verified', 'author_identity_id'])
      .where('org_id', '=', orgId)
      .where('conversation_id', '=', conversationId)
      .where('direction', '=', 'in')
      .where('author_kind', '=', 'contact')
      .where('platform_removed_at', 'is', null)
      .where('hidden_at', 'is', null)
      .where('body', '<>', '')
      .orderBy('seq', 'desc')
      .orderBy('id', 'desc')
      .limit(EVIDENCE_MESSAGE_LIMIT)
      .execute();

    for (const msg of msgs) {
      if (msg.kind === 'email' && (conv.sender_unverified || msg.sender_verified !== true)) continue;
      if (conv.kind === 'comment_thread' && (conv.identity_id === null || msg.author_identity_id !== conv.identity_id)) continue;
      if (conv.identity_id !== null && msg.author_identity_id !== null && msg.author_identity_id !== conv.identity_id) continue;

      if (!emailMatched && targetEmail !== null && targetEmail !== '') {
        for (const match of msg.body.matchAll(EVIDENCE_EMAIL_RE)) {
          if (match[0].toLowerCase() === targetEmail) {
            emailMatched = true;
            break;
          }
        }
      }
      if (!phoneMatched && targetPhoneKey !== null) {
        for (const match of msg.body.matchAll(EVIDENCE_PHONE_RE)) {
          const candidateKey = canonicalPhoneKey(match[0]);
          const candidateDigits = match[0].replace(/[^0-9]/g, '');
          if (candidateKey === targetPhoneKey || (targetPhoneDigits !== null && targetPhoneDigits.length >= 3 && candidateDigits === targetPhoneDigits)) {
            phoneMatched = true;
            break;
          }
        }
      }
      if (emailMatched && phoneMatched) break;
    }
  }

  return { found: true, emailMatched, phoneMatched };
}

// Fills a missing email and/or phone on an existing party from an Inbox conversation (#6626, #8221, #8311):
// - Validates format deterministically first (422).
// - Locks conversation (404) then party (404) before checking link state (keeping lock order and 404 precedence on foreign records).
// - In 'mcp_direct' mode (kernel.mcp.party_fill_contact): refuses unlinked threads (409 CONVERSATION_NOT_LINKED),
//   other-party threads (409 CONVERSATION_PARTY_MISMATCH), and app-linked threads (409 CONVERSATION_LINK_UNCONFIRMED);
//   stamps per-field `unverified` trust marks and `*_source_conversation_id`.
// - In 'human' mode (kernel.party.fill_contact / approved proposal kernel.party.fill_contact_approved): allows unlinked or
//   app-linked threads once a person confirms them (still refuses another party's thread), clears per-field trust marks,
//   and synchronizes `contact_point` for email.
// - In both modes: refuses merged duplicates, erased contacts, and overwriting existing values (409), and requires every
//   requested value to appear in the thread's verified sender or inbound customer messages (atomic 422 CONTACT_NOT_IN_CONVERSATION).
export async function fillPartyContactFromConversation(
  ctx: CommandContext,
  input: z.infer<typeof zPartyFillContact>,
  mode: 'mcp_direct' | 'human' = 'mcp_direct',
): Promise<{ partyId: string; version: number; filledFields: Array<'email' | 'phone'> }> {
  let email: string | undefined;
  if (input.email !== undefined) {
    const normalized = normalizeEmail(input.email);
    if (!normalized) throw new DomainError('INVALID_EMAIL', 422, 'Email không hợp lệ');
    email = normalized;
  }
  let phone: string | undefined;
  if (input.phone !== undefined) {
    const normalized = normalizePhone(input.phone);
    if (!normalized || !/(?:.*\d){3}/.test(normalized)) {
      throw new DomainError('INVALID_PHONE', 422, 'Số điện thoại không hợp lệ: chữ số, dấu cách, dấu +, -, . và ngoặc, tối đa 30 ký tự');
    }
    phone = normalized;
  }
  if (email === undefined && phone === undefined) {
    throw new DomainError('INVALID_CONTACT_INPUT', 422, 'Cần cung cấp ít nhất email hoặc số điện thoại');
  }

  const partyId = input.partyId.toLowerCase();
  const conversationId = input.conversationId.toLowerCase();

  const conversation = await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select(['id', 'party_id', 'party_linked_by'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!conversation) throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');

  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'email', 'phone', 'duplicate_of', 'erased_at', 'version'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .forUpdate()
    .executeTakeFirst();
  if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');

  if (conversation.party_id !== null && conversation.party_id.toLowerCase() !== partyId) {
    throw new DomainError('CONVERSATION_PARTY_MISMATCH', 409, 'Hội thoại này đang gắn với một liên hệ khác');
  }
  if (mode === 'mcp_direct') {
    if (conversation.party_id === null) {
      throw new DomainError(
        'CONVERSATION_NOT_LINKED',
        409,
        'Hội thoại này chưa được người gắn với liên hệ: hãy gắn liên hệ trong Hộp thư hoặc gửi đề xuất để người xác nhận',
      );
    }
    // A thread a connected app linked to this contact (#8188) proves nothing about whose email or phone a message holds: only a link a person made (or confirmed in the Inbox) lets a direct fill rest on it.
    if (conversation.party_linked_by !== 'person') {
      throw new DomainError(
        'CONVERSATION_LINK_UNCONFIRMED',
        409,
        'Hội thoại này do ứng dụng AI gắn với liên hệ, chưa có người xác nhận: hãy xác nhận liên kết trong Hộp thư rồi mới bổ sung thông tin liên hệ',
      );
    }
  }

  if (party.duplicate_of !== null) {
    throw new DomainError('PARTY_IS_DUPLICATE', 409, 'Liên hệ này đã được gộp vào một liên hệ khác; hãy cập nhật liên hệ được giữ lại', {
      keepId: party.duplicate_of,
    });
  }
  const erasedContactPoint = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', party.id)
    .where('erased_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  if (party.erased_at !== null || party.name === ERASED_PARTY_NAME || erasedContactPoint !== undefined) {
    throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã bị xóa dữ liệu cá nhân theo yêu cầu nên không thể bổ sung thông tin');
  }

  if ((email !== undefined && party.email !== null) || (phone !== undefined && party.phone !== null)) {
    throw new DomainError('PARTY_FIELD_EXISTS', 409, 'Liên hệ này đã có thông tin liên hệ; không thể ghi đè giá trị hiện có');
  }

  // Verify every requested field against the conversation before writing (atomic: partial match writes nothing).
  const evidence = await conversationShowsContact(ctx.trx, ctx.orgId, conversation.id, { email, phone });
  if (!evidence.emailMatched || !evidence.phoneMatched) {
    throw new DomainError(
      'CONTACT_NOT_IN_CONVERSATION',
      422,
      'Email hoặc số điện thoại này không xuất hiện trong hội thoại được dẫn nguồn',
    );
  }

  const patch: {
    email?: string;
    email_trust?: 'unverified' | null;
    email_source_conversation_id?: string | null;
    phone?: string;
    phone_trust?: 'unverified' | null;
    phone_source_conversation_id?: string | null;
  } = {};
  const filledFields: Array<'email' | 'phone'> = [];
  if (email !== undefined) {
    patch.email = email;
    patch.email_trust = mode === 'mcp_direct' ? 'unverified' : null;
    patch.email_source_conversation_id = mode === 'mcp_direct' ? conversation.id : null;
    filledFields.push('email');
  }
  if (phone !== undefined) {
    patch.phone = phone;
    patch.phone_trust = mode === 'mcp_direct' ? 'unverified' : null;
    patch.phone_source_conversation_id = mode === 'mcp_direct' ? conversation.id : null;
    filledFields.push('phone');
  }

  // contact_point is synced only when a person confirms the fill ('human' mode); direct MCP fills stay unverified until confirmed.
  const updated = await ctx.trx
    .updateTable('ludy_kernel.party')
    .set({ ...patch, version: party.version + 1, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', party.id)
    .returning('version')
    .executeTakeFirstOrThrow();

  if (mode === 'human' && email !== undefined) {
    await syncPartyEmailContactPoint(ctx, party.id, email);
  }

  await ctx.activity('kernel.party', party.id, 'party.updated', 'Bổ sung thông tin liên hệ');
  ctx.audit({ partyId: party.id, conversationId: conversation.id, filledFields });
  return { partyId: party.id, version: updated.version, filledFields };
}

// Human-confirmed contact fill from an Inbox conversation (#8311): wrapped by the proposal twin kernel.party.fill_contact_approved
// so Dy can propose contact details learned from any chat (including unlinked or AI-linked threads) for 1-click confirmation.
export const partyFillContact = defineCommand({
  name: 'kernel.party.fill_contact',
  input: zPartyFillContact,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: (ctx, input) => fillPartyContactFromConversation(ctx, input, 'human'),
});

async function syncPartyEmailContactPoint(ctx: CommandContext, partyId: string, rawEmail: string): Promise<void> {
  const valueNorm = rawEmail.trim().toLowerCase();
  if (!valueNorm) return;
  const existing = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', partyId)
    .where('kind', '=', 'email')
    .where('value_norm', '=', valueNorm)
    .where('erased_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  if (existing) return;
  await ctx.trx
    .insertInto('ludy_kernel.contact_point')
    .values({
      id: randomUUID(),
      org_id: ctx.orgId,
      party_id: partyId,
      kind: 'email',
      value_norm: valueNorm,
      source_trust: 'user',
      created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .execute();
}

// Marking a duplicate (#887; plan §6, "Deduplication is the R1 command 'mark duplicate'"). The duplicate points at the
// party kept; nothing is deleted or moved. Lists and search show only the kept party, and per-party ledger reports add
// the duplicate's lines into it. Unmarking clears the link and undoes that. Owners and admins only: it changes what
// the reports show. One level: the kept party is never a duplicate itself, and a party others point at cannot become
// one (the table's party_duplicate_guard trigger holds the same rule).
const MANAGERS = ['owner', 'admin'] as const;
const PARTY_CHANGING_MESSAGE = 'Đối tác này đang được gộp hoặc tách; hãy thử lại';

export const markDuplicate = defineCommand({
  name: 'kernel.party.mark_duplicate',
  input: z.object({ partyId: zId, keepId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, { partyId: rawPartyId, keepId: rawKeepId }) => {
    const partyId = rawPartyId.toLowerCase();
    const keepId = rawKeepId.toLowerCase();
    if (partyId === keepId) throw new DomainError('SAME_PARTY', 422, 'Hãy chọn hai đối tác khác nhau');
    // Both rows locked, in id order, so two marks of the same pair wait for each other instead of deadlocking.
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'kind', 'name', 'duplicate_of', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [partyId, keepId])
      .orderBy('id')
      .forUpdate()
      .execute();
    const party = rows.find((r) => r.id === partyId);
    const keep = rows.find((r) => r.id === keepId);
    if (!party || !keep) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    if (party.duplicate_of !== null) {
      if (party.duplicate_of === keepId) return { partyId, keepId };
      throw new DomainError('PARTY_ALREADY_DUPLICATE', 409, `${party.name} đã được gộp vào một đối tác khác; hãy tách ra trước`);
    }
    if (keep.duplicate_of !== null) {
      throw new DomainError('PARTY_IS_DUPLICATE', 422, `${keep.name} đã được gộp vào đối tác khác; hãy gộp vào đối tác được giữ lại`, { keepId: keep.duplicate_of });
    }
    const merged = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('duplicate_of', '=', partyId)
      .limit(1)
      .executeTakeFirst();
    if (merged) throw new DomainError('PARTY_HAS_DUPLICATES', 422, `Đã có đối tác gộp vào ${party.name}; hãy gộp ${keep.name} vào ${party.name} thay vì ngược lại`);
    // The people of a company read their company through duplicate_of (#2438), so a company they work at goes only into another company: into a person it would
    // leave "the company" a person, or the person their own company.
    if (party.kind === 'organization' && keep.kind === 'person') {
      const works = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('company_id', '=', partyId)
        .limit(1)
        .executeTakeFirst();
      if (works) throw new DomainError('PARTY_MERGE_KIND', 422, `${party.name} có người liên hệ làm việc; chỉ gộp được vào một công ty khác, không gộp vào một người`);
    }
    await ctx.trx
      .updateTable('ludy_kernel.party')
      .set({ duplicate_of: keepId, version: party.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', partyId)
      .execute();
    ctx.audit({ partyId, keepId, name: auditValue(PARTY, 'name', party.name), keepName: auditValue(PARTY, 'name', keep.name) });
    await ctx.activity('kernel.party', partyId, 'party.marked_duplicate', 'Gộp vào một đối tác trùng');
    return { partyId, keepId };
  },
});

export const unmarkDuplicate = defineCommand({
  name: 'kernel.party.unmark_duplicate',
  input: z.object({ partyId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, { partyId: rawPartyId }) => {
    const partyId = rawPartyId.toLowerCase();
    const peek = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('duplicate_of')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', partyId)
      .executeTakeFirst();
    if (!peek) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    if (peek.duplicate_of === null) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('duplicate_of')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', partyId)
        .forUpdate()
        .executeTakeFirst();
      if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
      if (party.duplicate_of !== null) throw new DomainError('PARTY_CHANGING', 409, PARTY_CHANGING_MESSAGE);
      return { partyId };
    }
    const keepGuess = peek.duplicate_of;
    // Both rows locked in ascending id order (matching markDuplicate) so concurrent merges, splits, and FOR SHARE readers never invert lock order.
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'duplicate_of', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [partyId, keepGuess])
      .orderBy('id')
      .forUpdate()
      .execute();
    const party = rows.find((r) => r.id === partyId);
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    if (party.duplicate_of !== keepGuess) throw new DomainError('PARTY_CHANGING', 409, PARTY_CHANGING_MESSAGE);
    const keep = rows.find((r) => r.id === keepGuess);
    if (!keep) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    // Revoke any active Unified Customer Self-Service Hub links on this merged cluster before splitting (#12389)
    // so a link previously issued to the split-out contact cannot continue exposing the keeper's hub data.
    const revokedByUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    await sql`
      WITH RECURSIVE up_chain(id, duplicate_of, depth) AS (
        SELECT p.id, p.duplicate_of, 1
          FROM ludy_kernel.party p
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id IN (${partyId}::uuid, ${keepGuess}::uuid)
        UNION
        SELECT p.id, p.duplicate_of, u.depth + 1
          FROM up_chain u
          JOIN ludy_kernel.party p
            ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.duplicate_of
         WHERE u.depth < 10
      ),
      cluster(id, depth) AS (
        SELECT id, 1 FROM up_chain
        UNION
        SELECT p.id, c.depth + 1
          FROM cluster c
          JOIN ludy_kernel.party p
            ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
         WHERE c.depth < 10
      )
      UPDATE ludy_crm.customer_portal_link cpl
         SET revoked_at = ${ctx.now},
             revoked_by = ${revokedByUserId}::uuid
       WHERE cpl.org_id = ${ctx.orgId}::uuid
         AND cpl.revoked_at IS NULL
         AND cpl.party_id IN (SELECT id FROM cluster)`.execute(ctx.trx);
    await ctx.trx
      .updateTable('ludy_kernel.party')
      .set({ duplicate_of: null, version: party.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', partyId)
      .execute();
    ctx.audit({ partyId, keepId: keepGuess, name: auditValue(PARTY, 'name', party.name), keepName: auditValue(PARTY, 'name', keep.name) });
    await ctx.activity('kernel.party', partyId, 'party.unmarked_duplicate', 'Tách khỏi đối tác đã gộp vào');
    return { partyId };
  },
});

// The company a person works at (#2438, CRM-Q5): the person's `company_id`, set, changed or cleared by one command, from the person's page or the company's. A
// person works at one company of the org; the company is an organization that is not merged into another (a merged one is replaced by the party kept). The table
// holds the same rules for every writer (party_company_person, party_company_guard); the command checks them first under row locks so each refusal says why.
// The editor sends the person's version, as kernel.party.update: a person saved by someone else meanwhile is refused. Owners, admins and members (R1); no agent.
// The audit row and the timeline sentences name no one: ids only.
export const setPartyCompany = defineCommand({
  name: 'kernel.party.set_company',
  input: z.object({ partyId: zId, companyId: zId.nullable(), version: z.number().int().min(1) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, { partyId: rawPartyId, companyId: rawCompanyId, version }) => {
    const partyId = rawPartyId.toLowerCase();
    const companyId = rawCompanyId === null ? null : rawCompanyId.toLowerCase();
    if (companyId === partyId) throw new DomainError('SAME_PARTY', 422, 'Một người liên hệ không thể thuộc về chính mình');
    // The person and the company, locked in id order, so two links of the same pair wait for each other instead of deadlocking. A company of another org is not
    // visible to this one (row-level security): it reads as not found.
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'kind', 'duplicate_of', 'company_id', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', companyId === null ? [partyId] : [partyId, companyId].sort())
      .orderBy('id')
      .forUpdate()
      .execute();
    const person = rows.find((r) => r.id.toLowerCase() === partyId);
    if (!person) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    if (person.version !== version) {
      throw new DomainError('PARTY_CHANGED', 409, 'Thông tin này vừa được người khác sửa; hãy mở lại rồi sửa tiếp', { version: person.version });
    }
    if (person.kind !== 'person') throw new DomainError('PARTY_NOT_PERSON', 422, 'Chỉ người liên hệ mới thuộc về một công ty');
    // A person merged into another is hidden from the lists and the counts: a new link would never show. (Clearing a link they already had stays allowed.)
    if (companyId !== null && person.duplicate_of !== null) {
      throw new DomainError('PARTY_IS_DUPLICATE', 422, 'Người liên hệ này đã được gộp vào liên hệ khác; hãy chọn liên hệ được giữ lại', { keepId: person.duplicate_of });
    }
    if (companyId !== null) {
      const company = rows.find((r) => r.id.toLowerCase() === companyId);
      if (!company) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy công ty');
      if (company.kind !== 'organization') throw new DomainError('PARTY_COMPANY_NOT_ORGANIZATION', 422, 'Công ty phải là một đối tác loại công ty, không phải một người');
      if (company.duplicate_of !== null) {
        throw new DomainError('PARTY_IS_DUPLICATE', 422, 'Công ty này đã được gộp vào công ty khác; hãy chọn công ty được giữ lại', { keepId: company.duplicate_of });
      }
    }
    const previousCompanyId = person.company_id?.toLowerCase() ?? null;
    if (previousCompanyId === companyId) return { partyId, version: person.version };
    const updated = await ctx.trx
      .updateTable('ludy_kernel.party')
      .set({ company_id: companyId, version: person.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', partyId)
      .returning('version')
      .executeTakeFirstOrThrow();
    ctx.audit({ partyId, companyId, previousCompanyId });
    await ctx.activity('kernel.party', partyId, companyId === null ? 'party.company_cleared' : 'party.company_set', companyId === null ? 'Bỏ liên kết với công ty' : 'Gắn với một công ty');
    if (companyId !== null) await ctx.activity('kernel.party', companyId, 'party.person_linked', 'Có thêm một người liên hệ làm việc tại đây');
    if (previousCompanyId !== null) {
      // The company the person worked at may have been merged since: the departure is on the company kept, where the counts and the lists put the person.
      const left = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'duplicate_of']).where('org_id', '=', ctx.orgId).where('id', '=', previousCompanyId).executeTakeFirst();
      await ctx.activity('kernel.party', left?.duplicate_of?.toLowerCase() ?? previousCompanyId, 'party.person_unlinked', 'Một người liên hệ không còn làm việc tại đây');
    }
    return { partyId, version: updated.version };
  },
});

// Duplicate hints (#887): pairs of parties that look like one, for a person to mark. Reasons: the tax codes of one
// enterprise (the same 10 digits, one of them a branch), the same phone, or names alike once folded (marks, case and
// punctuation away) and stripped of the legal form ("Công ty TNHH", "CP", ...), compared by character trigrams. Only
// parties not marked as duplicates count, the most recently changed HINT_PARTY_LIMIT of them; at most
// HINT_PAIR_LIMIT pairs, strongest first. In each pair `keep` is the one to keep: the one with a tax code, else the
// older one.
export const HINT_PARTY_LIMIT = 1000;
export const HINT_PAIR_LIMIT = 50;
export const NAME_SIMILARITY = 0.6;
export type DuplicateReason = 'tax_code' | 'phone' | 'name';

export interface HintParty {
  id: string;
  kind: 'organization' | 'person';
  name: string;
  folded: string;
  taxCode: string | null;
  phone: string | null;
  createdAt: string;
}

export interface DuplicateHint {
  keep: { id: string; kind: 'organization' | 'person'; name: string; taxCode: string | null };
  duplicate: { id: string; kind: 'organization' | 'person'; name: string; taxCode: string | null };
  reasons: DuplicateReason[];
}

export interface DuplicateHintsOptions {
  partyId?: string | undefined;
  sameKindOnly?: boolean | undefined;
  kind?: 'organization' | 'person' | undefined;
}

const LEGAL_FORMS = new Set(['cong', 'ty', 'cty', 'tnhh', 'co', 'phan', 'cp', 'mtv', 'hkd', 'jsc', 'ltd', 'llc', 'company', 'limited', 'corp', 'corporation', 'inc']);
const LEGAL_PHRASES = [/\bmot thanh vien\b/g, /\bho kinh doanh\b/g, /\bchi nhanh\b/g];

// The folded name without its legal form, or null when too little is left to compare.
export function nameCore(folded: string): string | null {
  let text = ` ${folded} `;
  for (const phrase of LEGAL_PHRASES) text = text.replace(phrase, ' ');
  const core = text
    .split(' ')
    .filter((word) => word !== '' && !LEGAL_FORMS.has(word))
    .join(' ');
  return core.replace(/ /g, '').length >= 3 ? core : null;
}

function trigrams(text: string): Set<string> {
  const padded = `  ${text} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i += 1) out.add(padded.slice(i, i + 3));
  return out;
}

// Jaccard similarity of the two sets of character trigrams (pg_trgm's measure), 0 to 1.
export function nameSimilarity(a: string, b: string): number {
  const x = trigrams(a);
  const y = trigrams(b);
  let shared = 0;
  for (const t of x) if (y.has(t)) shared += 1;
  return shared / (x.size + y.size - shared);
}

// The last 9 digits of a Vietnamese phone number (+84 or 0 in front), or null for fewer than 9 digits.
export function phoneKey(phone: string | null): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : null;
}

const enterprise = (taxCode: string | null) => (taxCode && /^\d{10}(-\d{3})?$/.test(taxCode) ? taxCode.slice(0, 10) : null);

export function duplicateHints(parties: readonly HintParty[], options?: DuplicateHintsOptions): DuplicateHint[] {
  const targetId = options?.partyId?.toLowerCase();
  const cores = parties.map((p) => nameCore(p.folded));
  const grams = cores.map((core) => (core ? trigrams(core) : null));
  const scored: Array<{ hint: DuplicateHint; score: number }> = [];
  for (let i = 0; i < parties.length; i += 1) {
    for (let j = i + 1; j < parties.length; j += 1) {
      const a = parties[i] as HintParty;
      const b = parties[j] as HintParty;
      if (targetId && a.id.toLowerCase() !== targetId && b.id.toLowerCase() !== targetId) continue;
      if (options?.sameKindOnly && a.kind !== b.kind) continue;
      if (options?.kind && (a.kind !== options.kind || b.kind !== options.kind)) continue;
      const reasons: DuplicateReason[] = [];
      let score = 0;
      const ea = enterprise(a.taxCode);
      if (ea && ea === enterprise(b.taxCode)) {
        reasons.push('tax_code');
        score += 3;
      }
      const pa = phoneKey(a.phone);
      if (pa && pa === phoneKey(b.phone)) {
        reasons.push('phone');
        score += 2;
      }
      const ga = grams[i];
      const gb = grams[j];
      if (ga && gb) {
        let shared = 0;
        for (const t of ga) if (gb.has(t)) shared += 1;
        const similarity = shared / (ga.size + gb.size - shared);
        if (similarity >= NAME_SIMILARITY) {
          reasons.push('name');
          score += similarity;
        }
      }
      // Two different tax codes of two enterprises are two parties, however alike the names.
      if (reasons.length === 0 || (a.taxCode && b.taxCode && !reasons.includes('tax_code'))) continue;
      const aFirst = a.taxCode !== null && b.taxCode === null ? true : b.taxCode !== null && a.taxCode === null ? false : a.createdAt <= b.createdAt;
      const [keep, duplicate] = aFirst ? [a, b] : [b, a];
      scored.push({
        hint: {
          keep: { id: keep.id, kind: keep.kind, name: keep.name, taxCode: keep.taxCode },
          duplicate: { id: duplicate.id, kind: duplicate.kind, name: duplicate.name, taxCode: duplicate.taxCode },
          reasons,
        },
        score,
      });
    }
  }
  return scored
    .sort((x, y) => y.score - x.score)
    .slice(0, HINT_PAIR_LIMIT)
    .map((s) => s.hint);
}

export const duplicateHintsQuery = defineQuery({
  name: 'kernel.party.duplicate_hints',
  input: zDuplicateHintsInput,
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    const targetId = input.partyId?.toLowerCase();
    let query = ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'kind', 'name', 'tax_code', 'phone', 'created_at'])
      .select(sql<string>`ludy_kernel.search_fold(name)`.as('folded'))
      .where('org_id', '=', ctx.orgId)
      .where('duplicate_of', 'is', null)
      .where('erased_at', 'is', null);
    if (input.kind) query = query.where('kind', '=', input.kind);
    const rows = await query.orderBy('updated_at', 'desc').limit(HINT_PARTY_LIMIT).execute();
    if (targetId && !rows.some((r) => r.id.toLowerCase() === targetId)) {
      let targetQuery = ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'kind', 'name', 'tax_code', 'phone', 'created_at'])
        .select(sql<string>`ludy_kernel.search_fold(name)`.as('folded'))
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', targetId)
        .where('duplicate_of', 'is', null)
        .where('erased_at', 'is', null);
      if (input.kind) targetQuery = targetQuery.where('kind', '=', input.kind);
      const targetRow = await targetQuery.executeTakeFirst();
      if (targetRow) rows.unshift(targetRow);
    }
    return duplicateHints(
      rows.map((r) => ({
        id: r.id,
        kind: r.kind === 'person' ? ('person' as const) : ('organization' as const),
        name: r.name,
        folded: r.folded ?? '',
        taxCode: r.tax_code,
        phone: r.phone,
        createdAt: new Date(r.created_at).toISOString(),
      })),
      { partyId: targetId, sameKindOnly: input.sameKindOnly, kind: input.kind },
    );
  },
});

// Links of a party to legal entities (#1280 part 3b, ludy_kernel.record_le): a member limited to some entities sees a
// party only when it is linked to one of them. Owners and admins link and unlink (they see every party and entity); the
// database lets only a writer with every entity in scope write links.
const zPartyEntity = z.strictObject({ partyId: zId, legalEntityId: zId });

async function partyAndEntity(ctx: CommandContext, input: z.infer<typeof zPartyEntity>) {
  const party = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name']).where('org_id', '=', ctx.orgId).where('id', '=', input.partyId).executeTakeFirst();
  if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.legalEntityId)
    .executeTakeFirst();
  if (!entity) throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 422, 'Không tìm thấy pháp nhân này trong tổ chức');
  return { party, entity };
}

export const linkPartyEntity = defineCommand({
  name: 'kernel.party.link_entity',
  input: zPartyEntity,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input) => {
    const { party, entity } = await partyAndEntity(ctx, input);
    const added = await ctx.trx
      .insertInto('ludy_kernel.record_le')
      .values({ org_id: ctx.orgId, record_type: 'kernel.party', record_id: party.id, legal_entity_id: entity.id, created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null })
      .onConflict((oc) => oc.constraint('record_le_once').doNothing())
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ partyId: party.id, legalEntityId: entity.id, already: added === undefined });
    // The row names the entity: it is read only where that entity is (#1725).
    if (added) await ctx.activity('kernel.party', party.id, 'party.entity_linked', 'Gắn cho một pháp nhân', { legalEntityId: entity.id });
    return { partyId: party.id, legalEntityId: entity.id, linked: true as const };
  },
});

export const unlinkPartyEntity = defineCommand({
  name: 'kernel.party.unlink_entity',
  input: zPartyEntity,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input) => {
    const { party, entity } = await partyAndEntity(ctx, input);
    const removed = await ctx.trx
      .deleteFrom('ludy_kernel.record_le')
      .where('org_id', '=', ctx.orgId)
      .where('record_type', '=', 'kernel.party')
      .where('record_id', '=', party.id)
      .where('legal_entity_id', '=', entity.id)
      .executeTakeFirst();
    const found = Number(removed.numDeletedRows) > 0;
    ctx.audit({ partyId: party.id, legalEntityId: entity.id, found });
    if (found) await ctx.activity('kernel.party', party.id, 'party.entity_unlinked', 'Bỏ gắn khỏi một pháp nhân', { legalEntityId: entity.id });
    return { partyId: party.id, legalEntityId: entity.id, linked: false as const };
  },
});

// Find or link by tax code (coordinator decision on #1280, option (b); 20261102230000): when a member limited to some
// entities records a document of a company the org already knows, that company's party is linked to the member's
// entities and used. Run only by the write path that records the document (finance's upsertParty), never from an RPC.
// A person's party is not linked this way: an owner or admin links it. Returns null when no party holds the tax code or
// the caller already sees every party.
export const linkPartyForTaxCode = defineCommand({
  name: 'kernel.party.link_for_tax_code',
  input: z.strictObject({ taxCode: z.string().min(1).max(40) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const taxCode = normalizeTaxCode(input.taxCode);
    if (!taxCode) throw new DomainError('INVALID_TAX_CODE', 422, 'Mã số thuế không hợp lệ');
    const found = await sql<{ party_id: string; linked: string[] }>`SELECT party_id, linked FROM ludy_kernel.party_link_for_tax_code(${taxCode})`
      .execute(ctx.trx)
      .catch((error: unknown) => {
        if (/PARTY_LINK_REQUIRED/.test((error as { message?: string } | null)?.message ?? '')) {
          throw new DomainError('PARTY_LINK_REQUIRED', 403, 'Chủ hoặc quản trị viên của tổ chức cần gắn đối tác này cho pháp nhân của bạn trước');
        }
        throw error;
      });
    const row = found.rows[0];
    ctx.audit({ taxCode: auditValue(PARTY, 'tax_code', taxCode), partyId: row?.party_id ?? null, linked: row?.linked ?? [] });
    return { partyId: row?.party_id ?? null };
  },
});

export const partyCommands = [createParty, updateParty, partyFillContact, markDuplicate, unmarkDuplicate, setPartyCompany, linkPartyEntity, unlinkPartyEntity, linkPartyForTaxCode];
export const partyQueries = [duplicateHintsQuery];
