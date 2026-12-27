// SPDX-License-Identifier: AGPL-3.0-only
// Batch Deals CSV import (#10560): imports up to 200 deals in a single transaction with bounded bulk preloads
// (zero N+1 read queries) and batched party/deal/history inserts (activity entries recorded via ctx.activity).
// Human browser users (owner, admin, member) only; viewers, MCP, extension, bot, agent, and system actors are refused.
// Audit payload holds counts only (zero PII: never deal titles, amounts, customer names, emails, or phones).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  DEAL_TITLE_MAX,
  REBALANCE_AT,
  isCalendarDate,
  keyBetween,
  phoneKey,
  spreadKeys,
  zDealAmount,
  zDealImportCsvInput,
  type CrmCustomFieldRejectedCell,
  type DealImportCsvResult,
  type DealImportErrorCode,
  type DealImportRowInput,
  type DealImportRowResult,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { checkPartyFields, memberProfiles } from '@ludy/kernel';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { snapshotDealAttribution } from './attribution.ts';
import { applyCsvCustomFieldValues, type CsvCustomFieldRowAssignment } from './custom-fields.ts';
import { ensureStages } from './deals.ts';
import { loadOrgBaseCurrency } from './org-currency.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

// Exact match for SQL `ludy_kernel.search_fold(text)`: NFC normalize, map Vietnamese letters + d-stroke to ASCII,
// lowercase, collapse non-alphanumerics to single spaces, trim.
const VN_FROM = 'àáạảãâầấậẩẫăằắặẳẵÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴèéẹẻẽêềếệểễÈÉẸẺẼÊỀẾỆỂỄìíịỉĩÌÍỊỈĨòóọỏõôồốộổỗơờớợởỡÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠùúụủũưừứựửữÙÚỤỦŨƯỪỨỰỬỮỳýỵỷỹỲÝỴỶỸđĐ';
const VN_TO = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyydd';
const VN_MAP = new Map<string, string>(Array.from(VN_FROM, (ch, i) => [ch, VN_TO[i] as string]));

export function foldDealText(raw: string): string {
  const nfc = raw.normalize('NFC');
  let mapped = '';
  for (const ch of nfc) mapped += VN_MAP.get(ch) ?? ch;
  return mapped.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Mirrors SQL `COALESCE(NULLIF(ludy_kernel.search_fold(text), ''), pg_catalog.lower(text))`:
// Latin/Vietnamese text uses diacritic-folded ASCII; non-Latin text (e.g. CJK) falls back to lowercase so matching and dedup still work.
function matchKey(raw: string): string {
  return foldDealText(raw) || raw.toLowerCase();
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function hasControlChars(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

// Strict human browser actor guard: refuses non-user actors, MCP grants, extension tokens, meeting bots,
// org-chart agents, member Vy background runs, and member briefings.
function requireHumanBrowserUser(ctx: CommandContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp !== undefined ||
    ctx.actor.extension !== undefined ||
    ctx.actor.bot !== undefined ||
    ctx.agent !== null ||
    ctx.memberVy !== null ||
    Boolean(ctx.memberBriefing)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên trình duyệt mới nhập CSV cơ hội được');
  }
  return ctx.actor.userId;
}

interface StageResolver {
  resolve(raw: string | null | undefined): { stage: PipelineStage; stageFallback: boolean };
}

// Per #10560 migration spec (unlike interactive crm.deal.create which requires an open stage),
// CSV pipeline imports intentionally accept existing won/lost stages and aliases ('won', 'closed won',
// 'lost', 'closed lost'), recording closed_at = ctx.now so SMEs migrating from Excel/HubSpot/Clarify/Apollo
// preserve historical deal outcomes. Unknown non-blank stage names fall back to the first open stage.
function buildStageResolver(stages: readonly PipelineStage[]): StageResolver {
  const defaultOpen = stages.find((s) => s.kind === 'open') ?? stages[0];
  if (!defaultOpen) throw new DomainError('STAGE_NOT_FOUND', 404, 'Chưa có giai đoạn bán hàng nào');
  const firstWon = stages.find((s) => s.kind === 'won') ?? null;
  const firstLost = stages.find((s) => s.kind === 'lost') ?? null;

  const byFolded = new Map<string, PipelineStage>();
  for (const s of stages) {
    const key = foldDealText(s.name);
    if (key && !byFolded.has(key)) byFolded.set(key, s);
  }
  const addAlias = (alias: string, stage: PipelineStage | null) => {
    if (stage && !byFolded.has(alias)) byFolded.set(alias, stage);
  };
  addAlias('new', defaultOpen);
  addAlias('lead', defaultOpen);
  addAlias('won', firstWon);
  addAlias('closed won', firstWon);
  addAlias('lost', firstLost);
  addAlias('closed lost', firstLost);

  return {
    resolve(raw) {
      const trimmed = oneLine(raw ?? '');
      if (!trimmed) return { stage: defaultOpen, stageFallback: false };
      const key = foldDealText(trimmed);
      const matched = key ? byFolded.get(key) : undefined;
      if (matched) return { stage: matched, stageFallback: false };
      return { stage: defaultOpen, stageFallback: true };
    },
  };
}

interface ValidatedRow {
  index: number;
  rowNo: number;
  title: string;
  foldedTitle: string;
  stage: PipelineStage;
  stageFallback: boolean;
  amount: string;
  expectedClose: string | null;
  companyName: string | null;
  companyFolded: string | null;
  contactName: string | null;
  contactFolded: string | null;
  contactEmail: string | null;
  contactEmailLower: string | null;
  contactPhone: string | null;
  contactPhoneKey: string | null;
  ownerRaw: string | null;
  customFields: Record<string, string> | null;
}

type RowPrecheck =
  | { ok: true; row: ValidatedRow }
  | { ok: false; rowNo: number; errorCode: DealImportErrorCode };

function precheckRow(index: number, raw: DealImportRowInput, stages: StageResolver): RowPrecheck {
  const title = oneLine(raw.title);
  if (!title || title.length > DEAL_TITLE_MAX || hasControlChars(title)) {
    return { ok: false, rowNo: raw.rowNo, errorCode: 'INVALID_TITLE' };
  }

  const rawAmount = oneLine(raw.amount ?? '');
  let amount = '0';
  if (rawAmount !== '') {
    if (!zDealAmount.safeParse(rawAmount).success) {
      return { ok: false, rowNo: raw.rowNo, errorCode: 'INVALID_AMOUNT' };
    }
    amount = rawAmount;
  }

  const rawClose = oneLine(raw.expectedClose ?? '');
  let expectedClose: string | null = null;
  if (rawClose !== '') {
    if (!isCalendarDate(rawClose)) {
      return { ok: false, rowNo: raw.rowNo, errorCode: 'INVALID_CLOSE_DATE' };
    }
    expectedClose = rawClose;
  }

  const rawCompany = oneLine(raw.companyName ?? '') || null;
  const rawContactName = oneLine(raw.contactName ?? '') || null;
  const rawContactEmail = oneLine(raw.contactEmail ?? '') || null;
  const rawContactPhone = oneLine(raw.contactPhone ?? '') || null;

  if (rawCompany === null && rawContactName === null && rawContactEmail === null && rawContactPhone === null) {
    return { ok: false, rowNo: raw.rowNo, errorCode: 'MISSING_CUSTOMER' };
  }

  let companyName: string | null = null;
  let companyFolded: string | null = null;
  if (rawCompany !== null) {
    const check = checkPartyFields({ name: rawCompany });
    if (!check.ok) return { ok: false, rowNo: raw.rowNo, errorCode: 'INVALID_COMPANY' };
    companyName = check.fields.name;
    companyFolded = matchKey(companyName);
  }

  let contactName: string | null = null;
  let contactFolded: string | null = null;
  let contactEmail: string | null = null;
  let contactEmailLower: string | null = null;
  let contactPhone: string | null = null;
  let contactPhoneKey: string | null = null;

  const hasContactInfo = rawContactName !== null || rawContactEmail !== null || rawContactPhone !== null;
  if (hasContactInfo) {
    const fallbackName = rawContactName ?? rawContactEmail ?? rawContactPhone ?? '';
    const check = checkPartyFields({ name: fallbackName, email: rawContactEmail, phone: rawContactPhone });
    if (!check.ok) return { ok: false, rowNo: raw.rowNo, errorCode: 'INVALID_CONTACT' };
    contactName = rawContactName !== null ? check.fields.name : null;
    contactFolded = contactName !== null ? matchKey(contactName) : null;
    contactEmail = check.fields.email;
    contactEmailLower = contactEmail !== null ? contactEmail.toLowerCase() : null;
    contactPhone = check.fields.phone;
    contactPhoneKey = contactPhone !== null ? phoneKey(contactPhone) : null;
  }

  const { stage, stageFallback } = stages.resolve(raw.stageName);
  const ownerRaw = oneLine(raw.ownerName ?? '') || null;

  return {
    ok: true,
    row: {
      index,
      rowNo: raw.rowNo,
      title,
      foldedTitle: matchKey(title),
      stage,
      stageFallback,
      amount,
      expectedClose,
      companyName,
      companyFolded,
      contactName,
      contactFolded,
      contactEmail,
      contactEmailLower,
      contactPhone,
      contactPhoneKey,
      ownerRaw,
      customFields: raw.customFields && Object.keys(raw.customFields).length > 0 ? raw.customFields : null,
    },
  };
}

function addToIndex(map: Map<string, Set<string>>, key: string | null, id: string): void {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(id);
}

type MatchOutcome =
  | { kind: 'matched'; id: string }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

function matchSingle(map: Map<string, Set<string>>, key: string | null): MatchOutcome {
  if (!key) return { kind: 'none' };
  const set = map.get(key);
  if (!set || set.size === 0) return { kind: 'none' };
  if (set.size > 1) return { kind: 'ambiguous' };
  return { kind: 'matched', id: [...set][0] as string };
}

function resolveExistingPerson(
  row: ValidatedRow,
  byEmail: Map<string, Set<string>>,
  byPhone: Map<string, Set<string>>,
  byName: Map<string, Set<string>>,
): MatchOutcome {
  const emailMatch = matchSingle(byEmail, row.contactEmailLower);
  const phoneMatch = matchSingle(byPhone, row.contactPhoneKey);

  if (emailMatch.kind === 'ambiguous' || phoneMatch.kind === 'ambiguous') return { kind: 'ambiguous' };
  if (emailMatch.kind === 'matched' && phoneMatch.kind === 'matched') {
    return emailMatch.id === phoneMatch.id ? emailMatch : { kind: 'ambiguous' };
  }
  if (emailMatch.kind === 'matched') return emailMatch;
  if (phoneMatch.kind === 'matched') return phoneMatch;
  // Only fall back to name matching when the row carries neither email nor phone,
  // avoiding attaching a distinct person who shares a common name to an existing contact.
  if (row.contactEmailLower !== null || row.contactPhoneKey !== null) return { kind: 'none' };
  return matchSingle(byName, row.contactFolded);
}

interface OwnerResolver {
  resolve(raw: string | null, fallbackUserId: string): string;
}

async function loadOwnerResolver(ctx: CommandContext, rows: readonly ValidatedRow[]): Promise<OwnerResolver> {
  const needsLookup = rows.some((r) => r.ownerRaw !== null);
  if (!needsLookup) {
    return { resolve: (_raw, fallback) => fallback };
  }
  const memberRows = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .execute();
  const profiles = await memberProfiles(
    ctx.trx,
    memberRows.map((m) => m.user_id),
  );

  const byEmail = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  for (const m of memberRows) {
    const profile = profiles.get(m.user_id);
    if (!profile) continue;
    if (profile.email) addToIndex(byEmail, profile.email.trim().toLowerCase(), m.user_id);
    if (profile.displayName) addToIndex(byName, foldDealText(profile.displayName) || null, m.user_id);
  }

  return {
    resolve(raw, fallback) {
      if (!raw) return fallback;
      const emailHit = matchSingle(byEmail, raw.toLowerCase());
      if (emailHit.kind === 'matched') return emailHit.id;
      const nameHit = matchSingle(byName, foldDealText(raw) || null);
      if (nameHit.kind === 'matched') return nameHit.id;
      return fallback;
    },
  };
}

interface PlannedCompany {
  id: string;
  name: string;
  folded: string;
}

interface PlannedContact {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  companyId: string | null;
  companyIsExisting: boolean;
}

interface PlannedDeal {
  rowNo: number;
  id: string;
  partyId: string;
  title: string;
  amount: string;
  stage: PipelineStage;
  stageFallback: boolean;
  expectedClose: string | null;
  ownerUserId: string;
  customFields: Record<string, string> | null;
}

async function rebalanceStageDeals(ctx: CommandContext, stageId: string): Promise<string | null> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.deal')
    .select(['id', 'sort_key'])
    .where('org_id', '=', ctx.orgId)
    .where('stage_id', '=', stageId)
    .orderBy('sort_key')
    .orderBy('id')
    .execute();
  if (rows.length === 0) return null;
  const keys = spreadKeys(rows.length);
  const ids = rows.map((r) => r.id);
  await sql`
    UPDATE ludy_crm.deal AS d
    SET sort_key = v.sort_key
    FROM pg_catalog.unnest(${ids}::uuid[], ${keys}::text[]) AS v(id, sort_key)
    WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = v.id
  `.execute(ctx.trx);
  return keys.at(-1) ?? null;
}

export const dealImportCsv = defineCommand({
  name: 'crm.deal.import_csv',
  input: zDealImportCsvInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<DealImportCsvResult> => {
    const userId = requireHumanBrowserUser(ctx);
    const stages = await ensureStages(ctx, input.pipelineId ?? null);
    const stageResolver = buildStageResolver(stages);

    const resultsByIndex: (DealImportRowResult | undefined)[] = Array.from({ length: input.rows.length });
    const validRows: ValidatedRow[] = [];

    for (let i = 0; i < input.rows.length; i++) {
      const raw = input.rows[i]!;
      const check = precheckRow(i, raw, stageResolver);
      if (!check.ok) {
        resultsByIndex[i] = {
          rowNo: check.rowNo,
          status: 'error',
          dealId: null,
          partyId: null,
          stageId: null,
          stageFallback: false,
          errorCode: check.errorCode,
        };
      } else {
        validRows.push(check.row);
      }
    }

    if (validRows.length === 0) {
      const rows = resultsByIndex as DealImportRowResult[];
      const summary = {
        totalRows: input.rows.length,
        createdDeals: 0,
        createdCompanies: 0,
        createdContacts: 0,
        linkedContacts: 0,
        skippedRows: rows.length,
        duplicateRows: 0,
        errorRows: rows.length,
      };
      ctx.audit(summary);
      return { ...summary, rows };
    }

    // Preload 1: org members (only if any row specifies an owner).
    const ownerResolver = await loadOwnerResolver(ctx, validRows);

    // Preload 2: existing org companies matching folded/lowered names in this batch (canonical, non-erased).
    const companyFoldedKeys = [...new Set(validRows.flatMap((r) => (r.companyFolded ? [r.companyFolded] : [])))];
    const existingCompanyByFolded = new Map<string, Set<string>>();
    if (companyFoldedKeys.length > 0) {
      const { rows } = await sql<{ canonical_id: string; folded_name: string }>`
        SELECT
          COALESCE(k.id, p.id) AS canonical_id,
          COALESCE(NULLIF(ludy_kernel.search_fold(p.name), ''), pg_catalog.lower(p.name)) AS folded_name
        FROM ludy_kernel.party p
        LEFT JOIN ludy_kernel.party k
          ON k.org_id = p.org_id AND k.id = p.duplicate_of
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.erased_at IS NULL
          AND (k.id IS NULL OR k.erased_at IS NULL)
          AND p.kind = 'organization'
          AND COALESCE(k.kind, p.kind) = 'organization'
          AND COALESCE(NULLIF(ludy_kernel.search_fold(p.name), ''), pg_catalog.lower(p.name)) = ANY(${sql.val(companyFoldedKeys)}::text[])
      `.execute(ctx.trx);
      for (const r of rows) addToIndex(existingCompanyByFolded, r.folded_name, r.canonical_id);
    }

    // Preload 3: existing org persons matching email, phoneKey, or folded/lowered name (name-only rows) in this batch.
    const contactEmails = [...new Set(validRows.flatMap((r) => (r.contactEmailLower ? [r.contactEmailLower] : [])))];
    const contactPhones = [...new Set(validRows.flatMap((r) => (r.contactPhoneKey ? [r.contactPhoneKey] : [])))];
    const contactNames = [
      ...new Set(
        validRows.flatMap((r) => (r.contactEmailLower === null && r.contactPhoneKey === null && r.contactFolded ? [r.contactFolded] : [])),
      ),
    ];
    const existingPersonByEmail = new Map<string, Set<string>>();
    const existingPersonByPhone = new Map<string, Set<string>>();
    const existingPersonByName = new Map<string, Set<string>>();
    if (contactEmails.length > 0 || contactPhones.length > 0 || contactNames.length > 0) {
      const { rows } = await sql<{ canonical_id: string; email_lower: string | null; phone_key: string | null; folded_name: string }>`
        SELECT
          COALESCE(k.id, p.id) AS canonical_id,
          CASE WHEN p.email IS NOT NULL THEN pg_catalog.lower(pg_catalog.btrim(p.email)) ELSE NULL END AS email_lower,
          CASE WHEN p.phone IS NOT NULL THEN ludy_kernel.phone_key(p.phone) ELSE NULL END AS phone_key,
          COALESCE(NULLIF(ludy_kernel.search_fold(p.name), ''), pg_catalog.lower(p.name)) AS folded_name
        FROM ludy_kernel.party p
        LEFT JOIN ludy_kernel.party k
          ON k.org_id = p.org_id AND k.id = p.duplicate_of
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.erased_at IS NULL
          AND (k.id IS NULL OR k.erased_at IS NULL)
          AND p.kind = 'person'
          AND COALESCE(k.kind, p.kind) = 'person'
          AND (
            (pg_catalog.cardinality(${sql.val(contactEmails)}::text[]) > 0 AND p.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(p.email)) = ANY(${sql.val(contactEmails)}::text[]))
            OR (pg_catalog.cardinality(${sql.val(contactPhones)}::text[]) > 0 AND p.phone IS NOT NULL AND ludy_kernel.phone_key(p.phone) = ANY(${sql.val(contactPhones)}::text[]))
            OR (pg_catalog.cardinality(${sql.val(contactNames)}::text[]) > 0 AND COALESCE(NULLIF(ludy_kernel.search_fold(p.name), ''), pg_catalog.lower(p.name)) = ANY(${sql.val(contactNames)}::text[]))
          )
      `.execute(ctx.trx);
      for (const r of rows) {
        addToIndex(existingPersonByEmail, r.email_lower, r.canonical_id);
        addToIndex(existingPersonByPhone, r.phone_key, r.canonical_id);
        addToIndex(existingPersonByName, r.folded_name, r.canonical_id);
      }
    }

    // Duplicate check preload (1 bounded query across all matched existing parties when skipDuplicates is true).
    const existingDealKeys = new Set<string>();
    if (input.skipDuplicates) {
      const matchedPartyIds = new Set<string>();
      for (const s of existingCompanyByFolded.values()) {
        if (s.size === 1) matchedPartyIds.add([...s][0] as string);
      }
      for (const s of existingPersonByEmail.values()) {
        if (s.size === 1) matchedPartyIds.add([...s][0] as string);
      }
      for (const s of existingPersonByPhone.values()) {
        if (s.size === 1) matchedPartyIds.add([...s][0] as string);
      }
      for (const s of existingPersonByName.values()) {
        if (s.size === 1) matchedPartyIds.add([...s][0] as string);
      }
      const partyIdList = [...matchedPartyIds];
      const foldedTitles = [...new Set(validRows.map((r) => r.foldedTitle).filter((t) => t !== ''))];
      if (partyIdList.length > 0 && foldedTitles.length > 0) {
        // Canonicalize existing deal party_ids through duplicate_of so deals attached to a merged alias party
        // are still detected as duplicates when importing against the canonical survivor or any alias (#10606).
        const { rows } = await sql<{ party_id: string; folded_title: string }>`
          WITH target_parties AS (
            SELECT p.id, COALESCE(p.duplicate_of, p.id) AS canonical_id
            FROM ludy_kernel.party p
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND (
                p.id = ANY(${sql.val(partyIdList)}::uuid[])
                OR p.duplicate_of = ANY(${sql.val(partyIdList)}::uuid[])
              )
          )
          SELECT
            tp.canonical_id AS party_id,
            COALESCE(NULLIF(ludy_kernel.search_fold(d.title), ''), pg_catalog.lower(d.title)) AS folded_title
          FROM target_parties tp
          JOIN ludy_crm.deal d
            ON d.org_id = ${ctx.orgId}::uuid
           AND d.party_id = tp.id
          WHERE COALESCE(NULLIF(ludy_kernel.search_fold(d.title), ''), pg_catalog.lower(d.title)) = ANY(${sql.val(foldedTitles)}::text[])
        `.execute(ctx.trx);
        for (const r of rows) existingDealKeys.add(`${r.party_id}\u0001${r.folded_title}`);
      }
    }

    // In-memory resolution pass: plan party creations and deals without writing orphan parties for error/duplicate rows.
    const plannedCompanyByFolded = new Map<string, string>();
    const plannedPersonByEmail = new Map<string, Set<string>>();
    const plannedPersonByPhone = new Map<string, Set<string>>();
    const plannedPersonByName = new Map<string, Set<string>>();
    const companiesToCreate: PlannedCompany[] = [];
    const contactsToCreate: PlannedContact[] = [];
    const dealsToCreate: PlannedDeal[] = [];
    const batchDealKeys = new Set<string>();

    let duplicateRows = 0;
    let errorRows = input.rows.length - validRows.length;

    for (const row of validRows) {
      // 1. Resolve Company.
      let companyId: string | null = null;
      let companyIsExisting = false;
      let pendingNewCompany: PlannedCompany | null = null;

      if (row.companyName !== null) {
        const existingHit = matchSingle(existingCompanyByFolded, row.companyFolded);
        if (existingHit.kind === 'ambiguous') {
          resultsByIndex[row.index] = { rowNo: row.rowNo, status: 'error', dealId: null, partyId: null, stageId: null, stageFallback: false, errorCode: 'AMBIGUOUS_PARTY' };
          errorRows++;
          continue;
        }
        const batchCompanyKey = row.companyFolded ?? `raw:${row.companyName.toLowerCase()}`;
        if (existingHit.kind === 'matched') {
          companyId = existingHit.id;
          companyIsExisting = true;
        } else if (plannedCompanyByFolded.has(batchCompanyKey)) {
          companyId = plannedCompanyByFolded.get(batchCompanyKey)!;
        } else if (input.createMissingParties) {
          const newId = randomUUID();
          companyId = newId;
          pendingNewCompany = { id: newId, name: row.companyName, folded: batchCompanyKey };
        }
      }

      // 2. Resolve Contact.
      let contactId: string | null = null;
      let pendingNewContact: PlannedContact | null = null;
      const hasContact = row.contactName !== null || row.contactEmail !== null || row.contactPhone !== null;

      if (hasContact) {
        const existingHit = resolveExistingPerson(row, existingPersonByEmail, existingPersonByPhone, existingPersonByName);
        const plannedHit = resolveExistingPerson(row, plannedPersonByEmail, plannedPersonByPhone, plannedPersonByName);
        if (
          existingHit.kind === 'ambiguous' ||
          plannedHit.kind === 'ambiguous' ||
          (existingHit.kind === 'matched' && plannedHit.kind === 'matched')
        ) {
          resultsByIndex[row.index] = { rowNo: row.rowNo, status: 'error', dealId: null, partyId: null, stageId: null, stageFallback: false, errorCode: 'AMBIGUOUS_PARTY' };
          errorRows++;
          continue;
        }
        if (existingHit.kind === 'matched') {
          contactId = existingHit.id;
        } else if (plannedHit.kind === 'matched') {
          contactId = plannedHit.id;
        } else if (input.createMissingParties) {
          const newId = randomUUID();
          contactId = newId;
          pendingNewContact = {
            id: newId,
            name: row.contactName ?? row.contactEmail ?? row.contactPhone ?? '',
            email: row.contactEmail,
            phone: row.contactPhone,
            companyId,
            companyIsExisting,
          };
        }
      }

      // 3. Target party for the deal: Company takes precedence over Contact.
      const partyId = companyId ?? contactId;
      if (partyId === null) {
        resultsByIndex[row.index] = { rowNo: row.rowNo, status: 'error', dealId: null, partyId: null, stageId: null, stageFallback: false, errorCode: 'PARTY_NOT_FOUND' };
        errorRows++;
        continue;
      }

      // 4. Duplicate deal check (existing DB deals + intra-batch deals).
      const dealKey = `${partyId}\u0001${row.foldedTitle}`;
      if (input.skipDuplicates && (existingDealKeys.has(dealKey) || batchDealKeys.has(dealKey))) {
        resultsByIndex[row.index] = {
          rowNo: row.rowNo,
          status: 'skipped_duplicate',
          dealId: null,
          partyId,
          stageId: null,
          stageFallback: false,
          errorCode: 'DUPLICATE_DEAL',
        };
        duplicateRows++;
        continue;
      }

      // 5. Commit planned entities and deal for this row.
      if (pendingNewCompany) {
        companiesToCreate.push(pendingNewCompany);
        if (pendingNewCompany.folded) plannedCompanyByFolded.set(pendingNewCompany.folded, pendingNewCompany.id);
      }
      if (pendingNewContact) {
        contactsToCreate.push(pendingNewContact);
        addToIndex(plannedPersonByEmail, row.contactEmailLower, pendingNewContact.id);
        addToIndex(plannedPersonByPhone, row.contactPhoneKey, pendingNewContact.id);
        addToIndex(plannedPersonByName, row.contactFolded, pendingNewContact.id);
      }

      const dealId = randomUUID();
      batchDealKeys.add(dealKey);
      dealsToCreate.push({
        rowNo: row.rowNo,
        id: dealId,
        partyId,
        title: row.title,
        amount: row.amount,
        stage: row.stage,
        stageFallback: row.stageFallback,
        expectedClose: row.expectedClose,
        ownerUserId: ownerResolver.resolve(row.ownerRaw, userId),
        customFields: row.customFields,
      });
      resultsByIndex[row.index] = {
        rowNo: row.rowNo,
        status: 'created',
        dealId,
        partyId,
        stageId: row.stage.id,
        stageFallback: row.stageFallback,
        errorCode: null,
      };
    }

    // Batch write 1: new Companies (without .returning() per #1280 entity-link trigger).
    if (companiesToCreate.length > 0) {
      await ctx.trx
        .insertInto('ludy_kernel.party')
        .values(
          companiesToCreate.map((c) => ({
            id: c.id,
            org_id: ctx.orgId,
            kind: 'organization',
            name: c.name,
            tax_code: null,
            address: null,
            email: null,
            phone: null,
            company_id: null,
            source_trust: 'external',
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
      for (const c of companiesToCreate) {
        await ctx.activity('kernel.party', c.id, 'party.imported', 'Nhập từ tệp');
      }
    }

    // Batch write 2: new Contacts, locking matched existing companies in sorted id order (FOR SHARE) before linking company_id.
    let linkedContacts = 0;
    if (contactsToCreate.length > 0) {
      const existingCompanyIdsToLock = [
        ...new Set(contactsToCreate.flatMap((c) => (c.companyIsExisting && c.companyId ? [c.companyId] : []))),
      ].sort();
      const lockedExistingCompanies = new Set<string>(
        existingCompanyIdsToLock.length === 0
          ? []
          : (
              await ctx.trx
                .selectFrom('ludy_kernel.party')
                .select('id')
                .where('org_id', '=', ctx.orgId)
                .where('id', 'in', existingCompanyIdsToLock)
                .where('kind', '=', 'organization')
                .where('duplicate_of', 'is', null)
                .where('erased_at', 'is', null)
                .orderBy('id')
                .forShare()
                .execute()
            ).map((r) => r.id),
      );

      const resolvedContacts = contactsToCreate.map((c) => {
        const effectiveCompanyId =
          c.companyId === null
            ? null
            : c.companyIsExisting
              ? lockedExistingCompanies.has(c.companyId)
                ? c.companyId
                : null
              : c.companyId;
        return { ...c, effectiveCompanyId };
      });

      await ctx.trx
        .insertInto('ludy_kernel.party')
        .values(
          resolvedContacts.map((c) => ({
            id: c.id,
            org_id: ctx.orgId,
            kind: 'person',
            name: c.name,
            tax_code: null,
            address: null,
            email: c.email,
            phone: c.phone,
            company_id: c.effectiveCompanyId,
            source_trust: 'external',
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();

      for (const c of resolvedContacts) {
        await ctx.activity('kernel.party', c.id, 'party.imported', 'Nhập từ tệp');
        if (c.effectiveCompanyId !== null) {
          linkedContacts++;
          await ctx.activity('kernel.party', c.effectiveCompanyId, 'party.person_linked', 'Có thêm một người liên hệ làm việc tại đây');
        }
      }
    }

    let dealCustomFieldRejects: CrmCustomFieldRejectedCell[] = [];

    // Batch write 3: Deals + stage history, generating sort keys once per touched stage under the pipeline lock.
    if (dealsToCreate.length > 0) {
      const dealsByStage = new Map<string, PlannedDeal[]>();
      for (const d of dealsToCreate) {
        let list = dealsByStage.get(d.stage.id);
        if (!list) {
          list = [];
          dealsByStage.set(d.stage.id, list);
        }
        list.push(d);
      }

      const sortKeyByDealId = new Map<string, string>();
      for (const [stageId, stageDeals] of dealsByStage) {
        const tail = await ctx.trx
          .selectFrom('ludy_crm.deal')
          .select('sort_key')
          .where('org_id', '=', ctx.orgId)
          .where('stage_id', '=', stageId)
          .orderBy('sort_key', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst();

        let prevKey: string | null = tail?.sort_key ?? null;
        if (prevKey === null) {
          const keys = spreadKeys(stageDeals.length);
          for (let i = 0; i < stageDeals.length; i++) {
            sortKeyByDealId.set(stageDeals[i]!.id, keys[i] as string);
          }
        } else {
          if (prevKey.length > REBALANCE_AT) {
            prevKey = await rebalanceStageDeals(ctx, stageId);
          }
          for (const d of stageDeals) {
            prevKey = keyBetween(prevKey, null);
            sortKeyByDealId.set(d.id, prevKey);
          }
        }
      }

      const baseCurrency = await loadOrgBaseCurrency(ctx);

      await ctx.trx
        .insertInto('ludy_crm.deal')
        .values(
          dealsToCreate.map((d) => ({
            org_id: ctx.orgId,
            id: d.id,
            party_id: d.partyId,
            title: d.title,
            amount: d.amount,
            currency: baseCurrency,
            stage_id: d.stage.id,
            sort_key: sortKeyByDealId.get(d.id) as string,
            expected_close: d.expectedClose,
            owner_user_id: d.ownerUserId,
            // Historical CSV migration (#10560) allows won/lost stages and records closed_at when closed.
            closed_at: d.stage.kind === 'open' ? null : ctx.now,
            created_by: userId,
            created_at: ctx.now,
            updated_by: userId,
            updated_at: ctx.now,
            actor_origin: 'ui',
            tainted: false,
          })),
        )
        .execute();

      await ctx.trx
        .insertInto('ludy_crm.deal_stage_history')
        .values(
          dealsToCreate.map((d) => ({
            org_id: ctx.orgId,
            deal_id: d.id,
            from_stage_id: null,
            to_stage_id: d.stage.id,
            changed_by: userId,
            changed_at: ctx.now,
          })),
        )
        .execute();

      for (const d of dealsToCreate) {
        await snapshotDealAttribution(ctx, { dealId: d.id, partyId: d.partyId });
      }

      for (const d of dealsToCreate) {
        await ctx.activity('kernel.party', d.partyId, 'deal.created', 'Nhập cơ hội từ CSV');
      }

      let customFieldRejects: Array<{ rowNo: number; fieldId: string; code: string }> = [];
      const customFieldAssignments: CsvCustomFieldRowAssignment[] = [];
      for (const d of dealsToCreate) {
        if (d.customFields) {
          customFieldAssignments.push({
            rowNo: d.rowNo,
            entityType: 'deal',
            entityId: d.id,
            cells: d.customFields,
            fillEmptyOnly: false,
          });
        }
      }
      if (customFieldAssignments.length > 0) {
        const cfResult = await applyCsvCustomFieldValues(ctx, userId, customFieldAssignments);
        customFieldRejects = cfResult.rejected;
      }
      if (customFieldRejects.length > 0) {
        dealCustomFieldRejects = customFieldRejects;
      }
    }

    const rows = resultsByIndex as DealImportRowResult[];
    const importCounts = {
      totalRows: input.rows.length,
      createdDeals: dealsToCreate.length,
      createdCompanies: companiesToCreate.length,
      createdContacts: contactsToCreate.length,
      linkedContacts,
      skippedRows: duplicateRows + errorRows,
      duplicateRows,
      errorRows,
    };
    ctx.audit({ ...importCounts, customFieldRejectedCells: dealCustomFieldRejects.length });
    return {
      ...importCounts,
      rows,
      ...(dealCustomFieldRejects.length > 0 ? { customFieldRejects: dealCustomFieldRejects } : {}),
    };
  },
});

export const dealImportCommands = [dealImportCsv] as const;
