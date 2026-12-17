// SPDX-License-Identifier: AGPL-3.0-only
// CRM BYO external enrichment connectors & staged external proposal hook (#9548):
// - Stores connector metadata in ludy_crm.enrichment_connector and sealed API keys in definer-only
//   ludy_crm.enrichment_connector_secret via SECURITY DEFINER helpers (never returning plaintext).
// - Stages tainted external candidates (from BYO connector HTTP lookups and MCP ludy_enrichment_propose_external)
//   into ludy_crm.enrichment_external_proposal for explicit human approval or dismissal.
// - Never auto-mutates ludy_kernel.party; human approval routes through applyPartyEnrichmentField /
//   commitPartyEnrichmentPatch with optimistic version checks and human-verified overwrite protection.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ENRICHMENT_CONNECTORS_ORG_MAX,
  ENRICHMENT_SOURCE_LABEL_MAX,
  PARTY_JOB_TITLE_MAX_LENGTH,
  PARTY_WEBSITE_MAX_LENGTH,
  normalizePartyJobTitle,
  normalizePartyWebsite,
  normalizeTaxCode,
  zCrmEnrichmentConnectorRecordTestCommand,
  zCrmEnrichmentConnectorRef,
  zCrmEnrichmentConnectorUpsertCommand,
  zCrmEnrichmentExternalProposalDecideCommand,
  zCrmEnrichmentExternalProposalListInput,
  zCrmEnrichmentExternalProposalStageInput,
  zId,
  zMcpEnrichmentProposeExternal,
  type CrmEnrichmentConnectorRemoveOutput,
  type CrmEnrichmentExternalProposalDecideOutput,
  type CrmEnrichmentExternalProposalListOutput,
  type CrmEnrichmentExternalProposalStageOutput,
  type EnrichmentConnectorAuthMode,
  type EnrichmentConnectorPreset,
  type EnrichmentConnectorSummary,
  type EnrichmentConnectorTestStatus,
  type EnrichmentExternalProposalField,
  type EnrichmentExternalProposalSource,
  type EnrichmentExternalProposalStatus,
  type EnrichmentExternalProposalView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  ERASED_PARTY_NAME,
  PARTY_NAME_MAX_LENGTH,
  applyPartyEnrichmentField,
  cleanOneLine,
  commitPartyEnrichmentPatch,
  loadActivePartyForEnrichment,
  normalizeAddressValue,
  normalizeEmailValue,
  normalizePhoneValue,
  type EnrichmentPartyPatch,
} from './enrichment.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ERASED_TEXT_MARK = '[đã xóa]';
const DESCRIPTION_MAX_LENGTH = 300;
const MCP_SOURCE_LABEL_DEFAULT = 'External AI Directory';

interface ConnectorRow {
  id: string;
  preset: string;
  name: string;
  endpoint_url: string;
  auth_mode: string;
  auth_header_name: string | null;
  masked_key_suffix: string | null;
  enabled: boolean;
  last_tested_at: Date | null;
  last_test_status: string;
  last_error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

interface ProposalJoinRow {
  id: string;
  party_id: string;
  party_kind: 'person' | 'organization';
  party_name: string;
  party_version: number;
  party_email: string | null;
  party_phone: string | null;
  party_company_id: string | null;
  party_job_title: string | null;
  party_tax_code: string | null;
  party_address: string | null;
  party_website: string | null;
  party_verified_at: Date | null;
  connector_id: string | null;
  source: string;
  source_label: string;
  field: string;
  proposed_value: string;
  tainted: boolean;
  actor_origin: string;
  status: string;
  created_by: string;
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConnectorExecutionContextOutput {
  connector: EnrichmentConnectorSummary;
  sealedCredential: {
    keyId: string;
    envelope: string;
  } | null;
  party: {
    id: string;
    kind: 'person' | 'organization';
    name: string;
    email: string | null;
    phone: string | null;
    website: string | null;
    taxCode: string | null;
    companyName: string | null;
  } | null;
}

function redactConnectorEndpointOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : 'https://redacted.invalid';
  } catch {
    return 'https://redacted.invalid';
  }
}

function connectorRowToSummary(row: ConnectorRow, redactEndpointUrl = false): EnrichmentConnectorSummary {
  const maskedKeySuffix = row.auth_mode === 'none' ? null : row.masked_key_suffix;
  return {
    id: row.id,
    preset: row.preset as EnrichmentConnectorPreset,
    name: row.name,
    endpointUrl: redactEndpointUrl ? redactConnectorEndpointOrigin(row.endpoint_url) : row.endpoint_url,
    authMode: row.auth_mode as EnrichmentConnectorAuthMode,
    authHeaderName: row.auth_mode === 'header' ? row.auth_header_name : null,
    maskedKeySuffix,
    hasSecret: row.auth_mode !== 'none' && maskedKeySuffix !== null,
    enabled: row.enabled,
    lastTestedAt: row.last_tested_at ? new Date(row.last_tested_at).toISOString() : null,
    lastTestStatus: row.last_test_status as EnrichmentConnectorTestStatus,
    lastErrorCode: row.last_error_code,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function currentPartyValueForProposalField(
  row: Pick<
    ProposalJoinRow,
    | 'field'
    | 'party_name'
    | 'party_email'
    | 'party_phone'
    | 'party_company_id'
    | 'party_job_title'
    | 'party_tax_code'
    | 'party_address'
    | 'party_website'
  >,
): string | null {
  switch (row.field as EnrichmentExternalProposalField) {
    case 'name':
      return row.party_name;
    case 'email':
      return row.party_email;
    case 'phone':
      return row.party_phone;
    case 'company':
      return row.party_company_id;
    case 'job_title':
      return row.party_job_title;
    case 'tax_code':
      return row.party_tax_code;
    case 'address':
      return row.party_address;
    case 'website':
      return row.party_website;
    case 'description':
    case 'logo_url':
      return null;
  }
}

function proposalRowToView(
  row: ProposalJoinRow,
  verifiedKindsByParty: ReadonlyMap<string, ReadonlySet<string>>,
  companyNamesById: ReadonlyMap<string, string>,
): EnrichmentExternalProposalView {
  const verifiedKinds = verifiedKindsByParty.get(row.party_id);
  const isHumanVerified =
    row.party_verified_at !== null ||
    (row.field === 'email' && Boolean(verifiedKinds?.has('email'))) ||
    (row.field === 'phone' && Boolean(verifiedKinds?.has('phone')));
  const currentValue = currentPartyValueForProposalField(row);
  const isCompanyField = row.field === 'company';
  const currentLabel = isCompanyField && currentValue ? (companyNamesById.get(currentValue) ?? null) : null;
  const proposedLabel = isCompanyField ? (companyNamesById.get(row.proposed_value) ?? null) : null;
  return {
    id: row.id,
    partyId: row.party_id,
    partyKind: row.party_kind,
    partyName: row.party_name,
    partyVersion: row.party_version,
    connectorId: row.connector_id,
    source: row.source as EnrichmentExternalProposalSource,
    sourceLabel: row.source_label,
    field: row.field as EnrichmentExternalProposalField,
    currentValue,
    ...(currentLabel !== null ? { currentLabel } : {}),
    proposedValue: row.proposed_value,
    ...(proposedLabel !== null ? { proposedLabel } : {}),
    isHumanVerified,
    tainted: row.tainted,
    actorOrigin: row.actor_origin as 'user' | 'mcp',
    status: row.status as EnrichmentExternalProposalStatus,
    createdBy: row.created_by,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function cleanSourceLabel(raw: string, fallback: string): string {
  const cleaned = cleanOneLine(raw, ENRICHMENT_SOURCE_LABEL_MAX) ?? fallback;
  if (cleaned === ERASED_TEXT_MARK || cleaned === ERASED_PARTY_NAME) {
    throw new DomainError('VALIDATION', 422, 'Nhãn nguồn đề xuất không hợp lệ');
  }
  return cleaned;
}

async function buildProposalViews(
  ctx: CommandContext | QueryContext,
  rows: readonly ProposalJoinRow[],
): Promise<EnrichmentExternalProposalView[]> {
  if (rows.length === 0) return [];
  const partyIds = [...new Set(rows.map((r) => r.party_id))];
  const companyIds = [
    ...new Set(
      rows
        .filter((r) => r.field === 'company')
        .flatMap((r) => [r.party_company_id, r.proposed_value])
        .filter((id): id is string => typeof id === 'string' && zId.safeParse(id).success)
        .map((id) => id.toLowerCase()),
    ),
  ];

  const [cpRows, companyRows] = await Promise.all([
    partyIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.contact_point')
          .select(['party_id', 'kind'])
          .where('org_id', '=', ctx.orgId)
          .where('party_id', 'in', partyIds)
          .where('verified_at', 'is not', null)
          .where('erased_at', 'is', null)
          .execute()
      : Promise.resolve([]),
    companyIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', companyIds)
          .execute()
      : Promise.resolve([]),
  ]);

  const verifiedKindsByParty = new Map<string, Set<string>>();
  for (const cp of cpRows) {
    let set = verifiedKindsByParty.get(cp.party_id);
    if (!set) {
      set = new Set();
      verifiedKindsByParty.set(cp.party_id, set);
    }
    set.add(cp.kind);
  }
  const companyNamesById = new Map<string, string>(companyRows.map((c) => [c.id, c.name]));
  return rows.map((row) => proposalRowToView(row, verifiedKindsByParty, companyNamesById));
}

/** Validates and normalizes an external enrichment proposal candidate value strictly (returns value or throws DomainError). */
export async function normalizeExternalProposalValue(
  ctx: CommandContext,
  partyKind: 'person' | 'organization',
  field: EnrichmentExternalProposalField,
  rawValue: string,
): Promise<string> {
  const trimmedSentinelCheck = rawValue.trim();
  if (trimmedSentinelCheck === ERASED_TEXT_MARK || trimmedSentinelCheck === ERASED_PARTY_NAME) {
    throw new DomainError('VALIDATION', 422, 'Giá trị đề xuất không hợp lệ');
  }
  if (field === 'name') {
    const name = cleanOneLine(rawValue, PARTY_NAME_MAX_LENGTH);
    if (!name || /\p{Cc}/u.test(rawValue) || name === ERASED_TEXT_MARK || name === ERASED_PARTY_NAME) {
      throw new DomainError('INVALID_PARTY_NAME', 422, `Tên không hợp lệ: một dòng, tối đa ${PARTY_NAME_MAX_LENGTH} ký tự`);
    }
    return name;
  }
  if (field === 'email') {
    const email = normalizeEmailValue(rawValue);
    if (!email) throw new DomainError('INVALID_EMAIL', 422, 'Email không hợp lệ');
    return email;
  }
  if (field === 'phone') {
    const phone = normalizePhoneValue(rawValue);
    if (!phone) throw new DomainError('INVALID_PHONE', 422, 'Số điện thoại không hợp lệ');
    return phone;
  }
  if (field === 'company') {
    if (partyKind !== 'person') {
      throw new DomainError('INVALID_COMPANY_TARGET', 422, 'Chỉ gán công ty cho hồ sơ người liên hệ');
    }
    const parsedCompanyId = zId.safeParse(rawValue);
    if (!parsedCompanyId.success) {
      throw new DomainError('INVALID_COMPANY_ID', 422, 'Mã công ty không hợp lệ');
    }
    const companyId = parsedCompanyId.data.toLowerCase();
    const company = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'kind', 'duplicate_of', 'erased_at', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', companyId)
      .executeTakeFirst();
    if (
      !company ||
      company.kind !== 'organization' ||
      company.duplicate_of !== null ||
      company.erased_at !== null ||
      company.name === ERASED_PARTY_NAME
    ) {
      throw new DomainError('COMPANY_NOT_FOUND', 404, 'Không tìm thấy công ty đích trong tổ chức');
    }
    return company.id;
  }
  if (field === 'job_title') {
    const jobTitle = normalizePartyJobTitle(rawValue);
    if (!jobTitle) {
      throw new DomainError('INVALID_JOB_TITLE', 422, `Chức danh không hợp lệ: tối đa ${PARTY_JOB_TITLE_MAX_LENGTH} ký tự`);
    }
    return jobTitle;
  }
  if (field === 'tax_code') {
    const taxCode = normalizeTaxCode(rawValue);
    if (!taxCode) throw new DomainError('INVALID_TAX_CODE', 422, 'Mã số thuế không hợp lệ');
    return taxCode;
  }
  if (field === 'address') {
    const address = normalizeAddressValue(rawValue);
    if (!address) throw new DomainError('INVALID_ADDRESS', 422, 'Địa chỉ không hợp lệ: tối đa 500 ký tự');
    return address;
  }
  if (field === 'website') {
    const website = normalizePartyWebsite(rawValue);
    if (!website) {
      throw new DomainError(
        'INVALID_WEBSITE',
        422,
        `Website không hợp lệ: địa chỉ http:// hoặc https:// công khai, tối đa ${PARTY_WEBSITE_MAX_LENGTH} ký tự`,
      );
    }
    return website;
  }
  if (field === 'logo_url') {
    const logoUrl = normalizePartyWebsite(rawValue);
    if (!logoUrl || !logoUrl.startsWith('https://')) {
      throw new DomainError(
        'INVALID_WEBSITE',
        422,
        `Đường dẫn logo không hợp lệ: địa chỉ https:// công khai, tối đa ${PARTY_WEBSITE_MAX_LENGTH} ký tự`,
      );
    }
    return logoUrl;
  }
  const description = cleanOneLine(rawValue, DESCRIPTION_MAX_LENGTH);
  if (
    !description ||
    /\p{Cc}/u.test(rawValue.replace(/[\r\n\t]/g, ' ')) ||
    description === ERASED_TEXT_MARK ||
    description === ERASED_PARTY_NAME
  ) {
    throw new DomainError('VALIDATION', 422, `Mô tả không hợp lệ: tối đa ${DESCRIPTION_MAX_LENGTH} ký tự`);
  }
  return description;
}

async function assertActivePartyForProposal(
  ctx: CommandContext | QueryContext,
  partyId: string,
  options?: { lock?: boolean },
): Promise<{ id: string; kind: 'person' | 'organization'; duplicate_of: string | null; erased_at: Date | null; name: string }> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'kind', 'duplicate_of', 'erased_at', 'name'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId);
  if (options?.lock) {
    query = query.forUpdate();
  }
  const party = await query.executeTakeFirst();
  if (!party) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác này');
  }
  if (party.duplicate_of !== null) {
    throw new DomainError('PARTY_IS_DUPLICATE', 409, 'Đối tác này đã được gộp vào bản ghi khác');
  }
  const erasedCp = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', party.id)
    .where('erased_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  if (party.erased_at !== null || party.name === ERASED_PARTY_NAME || erasedCp !== undefined) {
    throw new DomainError('PARTY_ERASED', 409, 'Đối tác này đã bị xóa dữ liệu cá nhân theo yêu cầu');
  }
  return party;
}

async function loadProposalViewsByIds(
  ctx: CommandContext | QueryContext,
  proposalIds: readonly string[],
): Promise<EnrichmentExternalProposalView[]> {
  if (proposalIds.length === 0) return [];
  const rows = await ctx.trx
    .selectFrom('ludy_crm.enrichment_external_proposal as ep')
    .innerJoin('ludy_kernel.party as p', (join) =>
      join.onRef('p.org_id', '=', 'ep.org_id').onRef('p.id', '=', 'ep.party_id'),
    )
    .select([
      'ep.id',
      'ep.party_id',
      'p.kind as party_kind',
      'p.name as party_name',
      'p.version as party_version',
      'p.email as party_email',
      'p.phone as party_phone',
      'p.company_id as party_company_id',
      'p.job_title as party_job_title',
      'p.tax_code as party_tax_code',
      'p.address as party_address',
      'p.website as party_website',
      'p.verified_at as party_verified_at',
      'ep.connector_id',
      'ep.source',
      'ep.source_label',
      'ep.field',
      'ep.proposed_value',
      'ep.tainted',
      'ep.actor_origin',
      'ep.status',
      'ep.created_by',
      'ep.decided_by',
      'ep.decided_at',
      'ep.created_at',
      'ep.updated_at',
    ])
    .where('ep.org_id', '=', ctx.orgId)
    .where('ep.id', 'in', [...proposalIds])
    .orderBy('ep.created_at', 'desc')
    .orderBy('ep.id', 'asc')
    .execute();

  return buildProposalViews(ctx, rows as ProposalJoinRow[]);
}

export const enrichmentConnectorsList = defineQuery({
  name: 'crm.enrichment.connectors.list',
  input: z.strictObject({}),
  access: WRITERS,
  handler: async (ctx): Promise<{ items: EnrichmentConnectorSummary[] }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới xem được danh sách trình kết nối');
    }
    const rows = await ctx.trx
      .selectFrom('ludy_crm.enrichment_connector')
      .select([
        'id',
        'preset',
        'name',
        'endpoint_url',
        'auth_mode',
        'auth_header_name',
        'masked_key_suffix',
        'enabled',
        'last_tested_at',
        'last_test_status',
        'last_error_code',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const canViewFullUrl = ctx.role === 'owner' || ctx.role === 'admin';
    return {
      items: rows.map((row) => connectorRowToSummary(row as ConnectorRow, !canViewFullUrl)),
    };
  },
});

export const enrichmentConnectorUpsert = defineCommand({
  name: 'crm.enrichment.connector.upsert',
  input: zCrmEnrichmentConnectorUpsertCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'crm.enrichment_connector', id: input.id }),
  handler: async (ctx, input): Promise<EnrichmentConnectorSummary> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình trình kết nối');
    }
    const connectorId = input.id.toLowerCase();
    const cleanName = cleanOneLine(input.name, 80);
    if (!cleanName || /\p{Cc}/u.test(input.name)) {
      throw new DomainError('VALIDATION', 422, 'Tên trình kết nối không hợp lệ');
    }
    const authHeaderName = input.authMode === 'header' ? (input.authHeaderName?.trim() ?? null) : null;
    if (input.authMode === 'header' && !authHeaderName) {
      throw new DomainError('VALIDATION', 422, 'Cần nhập tên HTTP header xác thực khi chọn chế độ header');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.enrichment_connector:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const existing = await ctx.trx
      .selectFrom('ludy_crm.enrichment_connector')
      .select([
        'id',
        'preset',
        'endpoint_url',
        'auth_mode',
        'auth_header_name',
        'masked_key_suffix',
        'last_tested_at',
        'last_test_status',
        'last_error_code',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connectorId)
      .forUpdate()
      .executeTakeFirst();

    let saved: ConnectorRow;
    if (existing) {
      if (input.authMode !== 'none' && !input.sealedCredential && existing.masked_key_suffix === null) {
        throw new DomainError('ENRICHMENT_CONNECTOR_SECRET_REQUIRED', 422, 'Cần nhập API key khi bật xác thực cho trình kết nối');
      }
      const prevNormalizedUrl = new URL(existing.endpoint_url).toString();
      const nextNormalizedUrl = new URL(input.endpointUrl).toString();
      const authHeaderChanged =
        input.authMode === 'header' &&
        (existing.auth_mode !== 'header' || (existing.auth_header_name ?? null) !== authHeaderName);
      // Require re-entering the API key on any destination URL or auth-delivery change so saved secrets cannot be redirected.
      if (input.authMode !== 'none' && !input.sealedCredential) {
        if (prevNormalizedUrl !== nextNormalizedUrl || existing.auth_mode !== input.authMode || authHeaderChanged) {
          throw new DomainError(
            'ENRICHMENT_CONNECTOR_SECRET_REQUIRED',
            422,
            'Phải nhập lại API key khi thay đổi địa chỉ đích hoặc chế độ xác thực của trình kết nối',
          );
        }
      }
      const executionConfigChanged =
        existing.preset !== input.preset ||
        prevNormalizedUrl !== nextNormalizedUrl ||
        existing.auth_mode !== input.authMode ||
        (existing.auth_header_name ?? null) !== authHeaderName ||
        Boolean(input.sealedCredential);
      const nextMaskedSuffix =
        input.authMode === 'none' ? null : (input.sealedCredential?.maskedKeySuffix ?? existing.masked_key_suffix);
      saved = (await ctx.trx
        .updateTable('ludy_crm.enrichment_connector')
        .set({
          preset: input.preset,
          name: cleanName,
          endpoint_url: input.endpointUrl,
          auth_mode: input.authMode,
          auth_header_name: authHeaderName,
          masked_key_suffix: nextMaskedSuffix,
          enabled: input.enabled,
          last_tested_at: executionConfigChanged ? null : existing.last_tested_at,
          last_test_status: executionConfigChanged ? 'untested' : existing.last_test_status,
          last_error_code: executionConfigChanged ? null : existing.last_error_code,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', connectorId)
        .returning([
          'id',
          'preset',
          'name',
          'endpoint_url',
          'auth_mode',
          'auth_header_name',
          'masked_key_suffix',
          'enabled',
          'last_tested_at',
          'last_test_status',
          'last_error_code',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as ConnectorRow;
    } else {
      const countRow = await ctx.trx
        .selectFrom('ludy_crm.enrichment_connector')
        .select(sql<number>`pg_catalog.count(*)::int`.as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      if ((countRow?.cnt ?? 0) >= ENRICHMENT_CONNECTORS_ORG_MAX) {
        throw new DomainError(
          'ENRICHMENT_CONNECTOR_LIMIT',
          422,
          `Tổ chức đã đạt giới hạn tối đa ${ENRICHMENT_CONNECTORS_ORG_MAX} trình kết nối làm giàu dữ liệu`,
        );
      }
      if (input.authMode !== 'none' && !input.sealedCredential) {
        throw new DomainError('ENRICHMENT_CONNECTOR_SECRET_REQUIRED', 422, 'Cần nhập API key khi tạo trình kết nối có xác thực');
      }
      saved = (await ctx.trx
        .insertInto('ludy_crm.enrichment_connector')
        .values({
          org_id: ctx.orgId,
          id: connectorId,
          preset: input.preset,
          name: cleanName,
          endpoint_url: input.endpointUrl,
          auth_mode: input.authMode,
          auth_header_name: authHeaderName,
          masked_key_suffix: input.authMode === 'none' ? null : (input.sealedCredential?.maskedKeySuffix ?? null),
          enabled: input.enabled,
          created_by: ctx.actor.userId,
          updated_by: ctx.actor.userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning([
          'id',
          'preset',
          'name',
          'endpoint_url',
          'auth_mode',
          'auth_header_name',
          'masked_key_suffix',
          'enabled',
          'last_tested_at',
          'last_test_status',
          'last_error_code',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as ConnectorRow;
    }

    if (input.authMode === 'none') {
      await sql`SELECT ludy_crm.enrichment_connector_secret_drop(${connectorId}::uuid)`.execute(ctx.trx);
    } else if (input.sealedCredential) {
      await sql`
        SELECT ludy_crm.enrichment_connector_secret_put(
          ${connectorId}::uuid,
          ${input.sealedCredential.keyId},
          pg_catalog.decode(${input.sealedCredential.envelope}, 'base64')
        )
      `.execute(ctx.trx);
    }

    // Metadata-only audit: zero plaintext keys, zero sealed envelopes.
    ctx.audit({
      connectorId,
      preset: input.preset,
      authMode: input.authMode,
      enabled: input.enabled,
      created: !existing,
      rotatedSecret: Boolean(input.sealedCredential),
    });

    return connectorRowToSummary(saved);
  },
});

export const enrichmentConnectorRemove = defineCommand({
  name: 'crm.enrichment.connector.remove',
  input: zCrmEnrichmentConnectorRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'crm.enrichment_connector', id: input.connectorId }),
  handler: async (ctx, input): Promise<CrmEnrichmentConnectorRemoveOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xóa được trình kết nối');
    }
    const connectorId = input.connectorId.toLowerCase();
    const deleted = await ctx.trx
      .deleteFrom('ludy_crm.enrichment_connector')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connectorId)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('ENRICHMENT_CONNECTOR_NOT_FOUND', 404, 'Không tìm thấy trình kết nối này');
    }
    ctx.audit({ connectorId });
    return { connectorId, removed: true };
  },
});

export const enrichmentConnectorRecordTest = defineCommand({
  name: 'crm.enrichment.connector.record_test',
  input: zCrmEnrichmentConnectorRecordTestCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'crm.enrichment_connector', id: input.connectorId }),
  handler: async (
    ctx,
    input,
  ): Promise<{ connectorId: string; status: EnrichmentConnectorTestStatus; testedAt: string }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới ghi nhận kết quả kiểm tra');
    }
    const connectorId = input.connectorId.toLowerCase();
    const updated = await ctx.trx
      .updateTable('ludy_crm.enrichment_connector')
      .set({
        last_tested_at: ctx.now,
        last_test_status: input.status,
        last_error_code: input.errorCode,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connectorId)
      .$if(input.expectedUpdatedAt !== undefined, (qb) =>
        qb.where('updated_at', '=', new Date(input.expectedUpdatedAt!)),
      )
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      const current = await ctx.trx
        .selectFrom('ludy_crm.enrichment_connector')
        .select(['id', 'last_test_status', 'last_tested_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', connectorId)
        .executeTakeFirst();
      if (!current) {
        throw new DomainError('ENRICHMENT_CONNECTOR_NOT_FOUND', 404, 'Không tìm thấy trình kết nối này');
      }
      ctx.audit({ connectorId, status: input.status, errorCode: input.errorCode, stale: true });
      return {
        connectorId,
        status: current.last_test_status as EnrichmentConnectorTestStatus,
        testedAt: (current.last_tested_at ? new Date(current.last_tested_at) : ctx.now).toISOString(),
      };
    }
    ctx.audit({ connectorId, status: input.status, errorCode: input.errorCode });
    return { connectorId, status: input.status, testedAt: ctx.now.toISOString() };
  },
});

export const enrichmentConnectorExecutionContext = defineQuery({
  name: 'crm.enrichment.connector.execution_context',
  input: z.strictObject({
    connectorId: zId,
    mode: z.enum(['test', 'lookup']),
    partyId: zId.optional(),
  }),
  access: WRITERS,
  handler: async (ctx, input): Promise<ConnectorExecutionContextOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới được sử dụng trình kết nối làm giàu dữ liệu');
    }
    if (input.mode === 'test' && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được trình kết nối');
    }
    if (input.mode === 'lookup' && !input.partyId) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn hồ sơ cần tra cứu làm giàu dữ liệu');
    }

    const connectorId = input.connectorId.toLowerCase();
    // Single SQL snapshot reads connector config and sealed secret together under READ COMMITTED.
    const execRows = await sql<ConnectorRow & { secret_key_id: string | null; secret_envelope: Buffer | null }>`
      SELECT
        c.id,
        c.preset,
        c.name,
        c.endpoint_url,
        c.auth_mode,
        c.auth_header_name,
        c.masked_key_suffix,
        c.enabled,
        c.last_tested_at,
        c.last_test_status,
        c.last_error_code,
        c.created_at,
        c.updated_at,
        s.key_id AS secret_key_id,
        s.envelope AS secret_envelope
      FROM ludy_crm.enrichment_connector c
      LEFT JOIN LATERAL (
        SELECT g.key_id, g.envelope
        FROM ludy_crm.enrichment_connector_secret_get(c.id) g
        WHERE c.auth_mode <> 'none'
      ) s ON true
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.id = ${connectorId}::uuid
    `.execute(ctx.trx);
    const connectorRow = execRows.rows[0];
    if (!connectorRow) {
      throw new DomainError('ENRICHMENT_CONNECTOR_NOT_FOUND', 404, 'Không tìm thấy trình kết nối này');
    }
    if (input.mode === 'lookup' && !connectorRow.enabled) {
      throw new DomainError('ENRICHMENT_CONNECTOR_DISABLED', 409, 'Trình kết nối này đang tạm tắt');
    }

    let party: ConnectorExecutionContextOutput['party'] = null;
    if (input.mode === 'lookup' && input.partyId) {
      const partyId = input.partyId.toLowerCase();
      await assertActivePartyForProposal(ctx, partyId);
      const partyRow = await ctx.trx
        .selectFrom('ludy_kernel.party as p')
        .leftJoin('ludy_kernel.party as c', (join) =>
          join
            .onRef('c.org_id', '=', 'p.org_id')
            .onRef('c.id', '=', 'p.company_id')
            .on('c.duplicate_of', 'is', null)
            .on('c.erased_at', 'is', null),
        )
        .select([
          'p.id',
          'p.kind',
          'p.name',
          'p.email',
          'p.phone',
          'p.website',
          'p.tax_code',
          'c.name as company_name',
        ])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.id', '=', partyId)
        .executeTakeFirstOrThrow();
      party = {
        id: partyRow.id,
        kind: partyRow.kind,
        name: partyRow.name,
        email: partyRow.email,
        phone: partyRow.phone,
        website: partyRow.website,
        taxCode: partyRow.tax_code,
        companyName: partyRow.company_name ?? null,
      };
    }

    const sealedCredential: ConnectorExecutionContextOutput['sealedCredential'] =
      connectorRow.auth_mode !== 'none' && connectorRow.secret_key_id && connectorRow.secret_envelope
        ? {
            keyId: connectorRow.secret_key_id,
            envelope: Buffer.from(connectorRow.secret_envelope).toString('base64'),
          }
        : null;

    return {
      connector: connectorRowToSummary(connectorRow as ConnectorRow),
      sealedCredential,
      party,
    };
  },
});

export const enrichmentExternalProposalsList = defineQuery({
  name: 'crm.enrichment.external_proposal.list',
  input: zCrmEnrichmentExternalProposalListInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<CrmEnrichmentExternalProposalListOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới xem được danh sách đề xuất từ nguồn ngoài');
    }
    let query = ctx.trx
      .selectFrom('ludy_crm.enrichment_external_proposal as ep')
      .innerJoin('ludy_kernel.party as p', (join) =>
        join.onRef('p.org_id', '=', 'ep.org_id').onRef('p.id', '=', 'ep.party_id'),
      )
      .select([
        'ep.id',
        'ep.party_id',
        'p.kind as party_kind',
        'p.name as party_name',
        'p.version as party_version',
        'p.email as party_email',
        'p.phone as party_phone',
        'p.company_id as party_company_id',
        'p.job_title as party_job_title',
        'p.tax_code as party_tax_code',
        'p.address as party_address',
        'p.website as party_website',
        'p.verified_at as party_verified_at',
        'ep.connector_id',
        'ep.source',
        'ep.source_label',
        'ep.field',
        'ep.proposed_value',
        'ep.tainted',
        'ep.actor_origin',
        'ep.status',
        'ep.created_by',
        'ep.decided_by',
        'ep.decided_at',
        'ep.created_at',
        'ep.updated_at',
      ])
      .where('ep.org_id', '=', ctx.orgId)
      .where('ep.status', '=', input.status)
      .where('ep.proposed_value', '<>', ERASED_TEXT_MARK)
      .where('ep.proposed_value', '<>', ERASED_PARTY_NAME)
      .where('p.duplicate_of', 'is', null)
      .where('p.erased_at', 'is', null)
      .where('p.name', '<>', ERASED_PARTY_NAME);

    if (input.partyId) {
      query = query.where('ep.party_id', '=', input.partyId.toLowerCase());
    }

    const rows = await query
      .orderBy('ep.created_at', 'desc')
      .orderBy('ep.id', 'asc')
      .limit(input.limit)
      .execute();

    return {
      items: await buildProposalViews(ctx, rows as ProposalJoinRow[]),
    };
  },
});

export const enrichmentExternalProposalStage = defineCommand({
  name: 'crm.enrichment.external_proposal.stage',
  input: zCrmEnrichmentExternalProposalStageInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<CrmEnrichmentExternalProposalStageOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới lưu được đề xuất từ trình kết nối');
    }
    const partyId = input.partyId.toLowerCase();
    // Lock party first so proposal staging serializes behind/ahead of personalDataErase in consistent order (party -> proposal).
    const party = await assertActivePartyForProposal(ctx, partyId, { lock: true });

    const connectorId = input.connectorId ? input.connectorId.toLowerCase() : null;
    if (connectorId) {
      const connector = await ctx.trx
        .selectFrom('ludy_crm.enrichment_connector')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', connectorId)
        .executeTakeFirst();
      if (!connector) {
        throw new DomainError('ENRICHMENT_CONNECTOR_NOT_FOUND', 404, 'Không tìm thấy trình kết nối này');
      }
    }

    const sourceLabel = cleanSourceLabel(input.sourceLabel, 'BYO Connector');
    const seen = new Set<string>();
    const insertedIds: string[] = [];
    let deduplicatedCount = 0;

    for (const candidate of input.candidates) {
      const normalized = await normalizeExternalProposalValue(ctx, party.kind, candidate.field, candidate.proposedValue);
      const batchKey = `${candidate.field}:${normalized.toLowerCase()}`;
      if (seen.has(batchKey)) {
        deduplicatedCount += 1;
        continue;
      }
      seen.add(batchKey);

      const proposalId = randomUUID();
      const inserted = await ctx.trx
        .insertInto('ludy_crm.enrichment_external_proposal')
        .values({
          org_id: ctx.orgId,
          id: proposalId,
          party_id: party.id,
          connector_id: connectorId,
          source: 'byo_connector',
          source_label: sourceLabel,
          field: candidate.field,
          proposed_value: normalized,
          tainted: true,
          actor_origin: 'user',
          ai_grant_id: null,
          status: 'pending',
          created_by: ctx.actor.userId,
          decided_by: null,
          decided_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();

      if (inserted) {
        insertedIds.push(inserted.id);
      } else {
        deduplicatedCount += 1;
      }
    }

    const items = await loadProposalViewsByIds(ctx, insertedIds);
    ctx.audit({
      partyId: party.id,
      connectorId,
      stagedCount: insertedIds.length,
      deduplicatedCount,
      fields: input.candidates.map((c) => c.field),
    });

    return {
      stagedCount: insertedIds.length,
      deduplicatedCount,
      items,
    };
  },
});

function assertPendingProposalState<T extends { proposed_value: string; status: string }>(
  proposal: T | undefined,
): asserts proposal is T {
  if (!proposal) {
    throw new DomainError('ENRICHMENT_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất làm giàu dữ liệu');
  }
  if (proposal.proposed_value === ERASED_TEXT_MARK || proposal.proposed_value === ERASED_PARTY_NAME) {
    throw new DomainError('ENRICHMENT_PROPOSAL_ERASED', 409, 'Đề xuất này đã bị xóa theo yêu cầu bảo vệ dữ liệu cá nhân');
  }
  if (proposal.status !== 'pending') {
    throw new DomainError('ENRICHMENT_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất này đã được xử lý trước đó');
  }
}

export const enrichmentExternalProposalDecide = defineCommand({
  name: 'crm.enrichment.external_proposal.decide',
  input: zCrmEnrichmentExternalProposalDecideCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'crm.enrichment_external_proposal', id: input.proposalId }),
  handler: async (ctx, input): Promise<CrmEnrichmentExternalProposalDecideOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới được duyệt hoặc bỏ qua đề xuất từ nguồn ngoài');
    }
    const proposalId = input.proposalId.toLowerCase();
    const initialProposal = await ctx.trx
      .selectFrom('ludy_crm.enrichment_external_proposal')
      .select(['id', 'party_id', 'proposed_value', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposalId)
      .executeTakeFirst();
    assertPendingProposalState(initialProposal);

    // Lock party before locking the proposal row on apply so lock order matches personalDataErase (party -> proposal).
    const loadedParty =
      input.decision === 'apply' ? await loadActivePartyForEnrichment(ctx, initialProposal.party_id) : null;

    const proposal = await ctx.trx
      .selectFrom('ludy_crm.enrichment_external_proposal')
      .select([
        'id',
        'party_id',
        'connector_id',
        'source',
        'field',
        'proposed_value',
        'actor_origin',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposalId)
      .forUpdate()
      .executeTakeFirst();
    assertPendingProposalState(proposal);

    if (input.decision === 'dismiss') {
      const partyRow = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('version')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', proposal.party_id)
        .executeTakeFirst();
      await ctx.trx
        .updateTable('ludy_crm.enrichment_external_proposal')
        .set({
          status: 'dismissed',
          decided_by: ctx.actor.userId,
          decided_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', proposal.id)
        .execute();

      ctx.audit({
        proposalId: proposal.id,
        partyId: proposal.party_id,
        field: proposal.field,
        source: proposal.source,
        actorOrigin: proposal.actor_origin,
        decision: 'dismiss',
        appliedToParty: false,
      });

      return {
        proposalId: proposal.id,
        status: 'dismissed',
        partyId: proposal.party_id,
        partyVersion: partyRow?.version ?? 1,
        appliedToParty: false,
      };
    }

    if (!loadedParty) {
      throw new DomainError('ENRICHMENT_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất làm giàu dữ liệu');
    }
    const { party, verifiedKinds } = loadedParty;
    if (input.expectedPartyVersion !== undefined && party.version !== input.expectedPartyVersion) {
      throw new DomainError(
        'PARTY_CHANGED',
        409,
        'Thông tin đối tác vừa được người khác cập nhật; hãy tải lại danh sách đề xuất',
        { partyId: party.id, version: party.version },
      );
    }
    let nextVersion = party.version;
    let appliedToParty = false;

    if (proposal.field === 'description' || proposal.field === 'logo_url') {
      await normalizeExternalProposalValue(ctx, party.kind, proposal.field, proposal.proposed_value);
      // Keep approved free-text values strictly in ludy_crm.enrichment_external_proposal so PDPL erasure redacts them
      // by party linkage without copying derived text onto append-only ludy_kernel.activity.summary.
      const summary =
        proposal.field === 'description'
          ? 'Duyệt ghi nhận mô tả doanh nghiệp từ nguồn ngoài'
          : 'Duyệt ghi nhận đường dẫn logo doanh nghiệp từ nguồn ngoài';
      await ctx.activity('kernel.party', party.id, 'party.updated', summary);
      // Timeline-only fields do not mutate ludy_kernel.party columns or increment party.version.
      appliedToParty = false;
    } else {
      const patch: EnrichmentPartyPatch = {};
      const outcome = await applyPartyEnrichmentField(
        ctx,
        party,
        verifiedKinds,
        {
          field: proposal.field as Exclude<EnrichmentExternalProposalField, 'description' | 'logo_url'>,
          value: proposal.proposed_value,
          confirmOverwriteVerified: input.confirmOverwriteVerified,
        },
        patch,
      );
      if (outcome === 'applied') {
        nextVersion = await commitPartyEnrichmentPatch(ctx, party, patch, 'Duyệt đề xuất làm giàu dữ liệu từ nguồn ngoài');
        appliedToParty = true;
      }
    }

    await ctx.trx
      .updateTable('ludy_crm.enrichment_external_proposal')
      .set({
        status: 'applied',
        decided_by: ctx.actor.userId,
        decided_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposal.id)
      .execute();

    // Metadata-only audit: zero raw proposed PII values.
    ctx.audit({
      proposalId: proposal.id,
      partyId: party.id,
      field: proposal.field,
      source: proposal.source,
      actorOrigin: proposal.actor_origin,
      decision: 'apply',
      appliedToParty,
    });

    return {
      proposalId: proposal.id,
      status: 'applied',
      partyId: party.id,
      partyVersion: nextVersion,
      appliedToParty,
    };
  },
});

export const mcpEnrichmentProposeExternal = defineCommand({
  name: 'crm.mcp.enrichment_propose_external',
  input: zMcpEnrichmentProposeExternal,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: 'ludy.engage.write' },
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (
    ctx,
    input,
  ): Promise<{
    proposalId: string | null;
    deduplicated: boolean;
    partyId: string;
    field: EnrichmentExternalProposalField;
    status: 'pending';
  }> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp?.grantId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ ứng dụng AI kết nối qua MCP mới gọi được lệnh đề xuất từ nguồn ngoài');
    }
    const partyId = input.partyId.toLowerCase();
    // Lock party first so proposal staging serializes behind/ahead of personalDataErase in consistent order (party -> proposal).
    const party = await assertActivePartyForProposal(ctx, partyId, { lock: true });
    const normalizedValue = await normalizeExternalProposalValue(ctx, party.kind, input.field, input.proposedValue);
    const sourceLabel = cleanSourceLabel(input.sourceLabel, MCP_SOURCE_LABEL_DEFAULT);

    const candidateId = randomUUID();
    // No .returning() here: mcp_engage_write has INSERT-only access and SELECT is refused by RLS.
    const insertRes = await ctx.trx
      .insertInto('ludy_crm.enrichment_external_proposal')
      .values({
        org_id: ctx.orgId,
        id: candidateId,
        party_id: party.id,
        connector_id: null,
        source: 'mcp_external',
        source_label: sourceLabel,
        field: input.field,
        proposed_value: normalizedValue,
        tainted: true,
        actor_origin: 'mcp',
        ai_grant_id: ctx.actor.mcp.grantId,
        status: 'pending',
        created_by: ctx.actor.userId,
        decided_by: null,
        decided_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst();

    const inserted = (insertRes?.numInsertedOrUpdatedRows ?? 0n) > 0n;
    ctx.audit({
      proposalId: inserted ? candidateId : null,
      partyId: party.id,
      field: input.field,
      source: 'mcp_external',
      deduplicated: !inserted,
    });

    return {
      proposalId: inserted ? candidateId : null,
      deduplicated: !inserted,
      partyId: party.id,
      field: input.field,
      status: 'pending',
    };
  },
});

export const enrichmentConnectorCommands = [
  enrichmentConnectorUpsert,
  enrichmentConnectorRemove,
  enrichmentConnectorRecordTest,
  enrichmentExternalProposalStage,
  enrichmentExternalProposalDecide,
];

export const enrichmentConnectorQueries = [
  enrichmentConnectorsList,
  enrichmentConnectorExecutionContext,
  enrichmentExternalProposalsList,
];
