// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 1 (#12912): Project Equipment, Machinery & Shared Tool
// Check-Out / Return Log commands and queries.
// Every state write runs through Runtime.execute() with canonical lock ordering
// (project -> project_equipment_assets -> project_equipment_checkouts -> project_expense),
// strict RBAC, decimal.js rental math, optimistic concurrency, single-active-checkout
// enforcement, and optional human-approved project_expense handoff.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_EQUIPMENT_ASSET_AMOUNT_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX,
  PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT,
  auditValue,
  tableWrite,
  zProjectEquipmentAssetCreateInput,
  zProjectEquipmentAssetDeleteInput,
  zProjectEquipmentAssetGetInput,
  zProjectEquipmentAssetListInput,
  zProjectEquipmentAssetUpdateInput,
  zProjectEquipmentCheckoutCancelInput,
  zProjectEquipmentCheckoutCreateInput,
  zProjectEquipmentCheckoutGetInput,
  zProjectEquipmentCheckoutListInput,
  zProjectEquipmentCheckoutReturnInput,
  zProjectEquipmentCheckoutSummaryInput,
  zProjectEquipmentCheckoutUpdateInput,
  zProjectEquipmentPhotoAttachInput,
  zProjectEquipmentPhotoDeleteInput,
  zProjectEquipmentPhotoDownloadMetaInput,
  type ProjectEquipmentActiveCheckoutBrief,
  type ProjectEquipmentAssetCategoryContract,
  type ProjectEquipmentAssetDeleteResult,
  type ProjectEquipmentAssetDetail,
  type ProjectEquipmentAssetListResult,
  type ProjectEquipmentAssetMutateResult,
  type ProjectEquipmentAssetOwnershipKindContract,
  type ProjectEquipmentAssetStatusContract,
  type ProjectEquipmentAssetView,
  type ProjectEquipmentCheckoutDetail,
  type ProjectEquipmentCheckoutListResult,
  type ProjectEquipmentCheckoutMutateResult,
  type ProjectEquipmentCheckoutStatusContract,
  type ProjectEquipmentCheckoutSummary,
  type ProjectEquipmentCheckoutSummaryResult,
  type ProjectEquipmentCheckoutView,
  type ProjectEquipmentConditionContract,
  type ProjectEquipmentCurrencyTotal,
  type ProjectEquipmentPhotoAllowedMime,
  type ProjectEquipmentPhotoDeleteResult,
  type ProjectEquipmentPhotoItem,
  type ProjectEquipmentPhotoKindContract,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
} from '@ludy/kernel-runtime';
import { toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  MANAGERS,
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  memberProfilesMap,
  ownerDisplayName,
  syncProjectCostAlertState,
  userOf,
  type MemberProfile,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const ASSET_COLS = TABLES.ludy_projects.project_equipment_assets;
const CHECKOUT_COLS = TABLES.ludy_projects.project_equipment_checkouts;
const PHOTO_COLS = TABLES.ludy_projects.project_equipment_photos;

const ZERO = new Decimal(0);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_EQUIPMENT_ASSET_AMOUNT_MAX);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

const assetTarget = (input: { assetId: string }) => ({
  type: 'projects.project_equipment_assets',
  id: input.assetId,
});

const assetNotFound = () =>
  new DomainError('PROJECT_EQUIPMENT_ASSET_NOT_FOUND', 404, 'Không tìm thấy thiết bị này trong danh mục công ty');

const checkoutNotFound = () =>
  new DomainError('PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND', 404, 'Không tìm thấy phiếu mượn thiết bị này trong dự án');

const photoNotFound = () =>
  new DomainError('PROJECT_EQUIPMENT_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh tình trạng thiết bị này');

const assetStale = () =>
  new DomainError(
    'PROJECT_EQUIPMENT_ASSET_STALE',
    409,
    'Dữ liệu thiết bị vừa được cập nhật bởi thao tác khác, vui lòng tải lại trước khi lưu',
  );

const checkoutStale = () =>
  new DomainError(
    'PROJECT_EQUIPMENT_CHECKOUT_STALE',
    409,
    'Phiếu mượn thiết bị vừa được cập nhật bởi thao tác khác, vui lòng tải lại trước khi lưu',
  );

function canManageCatalogRole(role: MemberRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

function assertCanManageCatalog(ctx: CommandContext): void {
  if (!canManageCatalogRole(ctx.role)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên công ty mới có thể quản lý danh mục thiết bị',
    );
  }
}

function isPgErrorCode(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === code) return true;
  const cause = (err as { cause?: unknown }).cause;
  return Boolean(cause && typeof cause === 'object' && (cause as { code?: unknown }).code === code);
}

function pgConstraintName(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const direct = (err as { constraint?: unknown }).constraint;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const nested = (cause as { constraint?: unknown }).constraint;
    if (typeof nested === 'string') return nested;
  }
  return '';
}

function nextMonotonicTimestamp(now: Date, previous: Date | string): Date {
  const prevMs = new Date(toIso(previous)).getTime();
  return new Date(Math.max(now.getTime(), prevMs + 1));
}

function assertExpectedUpdatedAt(
  actual: Date | string,
  expected: string | undefined,
  makeError: () => DomainError,
): void {
  if (expected === undefined) return;
  if (toIso(actual) !== expected) {
    throw makeError();
  }
}

function escapeIlike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function todayVietnamDate(now: Date): string {
  const vnMs = now.getTime() + 7 * 60 * 60 * 1000;
  return new Date(vnMs).toISOString().slice(0, 10);
}

function currencyScale(currency: string): number {
  return currency === 'VND' ? 0 : 2;
}

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function parseDailyRate(raw: string, currency: string): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError('INVALID', 422, 'Đơn giá thuê ngày không hợp lệ');
  }
  if (!parsed.isFinite()) {
    throw new DomainError('INVALID', 422, 'Đơn giá thuê ngày vượt quá giới hạn cho phép');
  }
  const rounded = parsed.toDecimalPlaces(currencyScale(currency), Decimal.ROUND_HALF_UP);
  if (rounded.isNegative() || rounded.greaterThan(AMOUNT_MAX_DEC)) {
    throw new DomainError(
      'INVALID',
      422,
      'Đơn giá thuê ngày không được âm và phải nằm trong giới hạn cho phép',
    );
  }
  return formatMoney2(rounded);
}

function assertRateProvidedOnCurrencyChange(
  sourceCurrency: string,
  sourceRate: string,
  nextCurrency: string,
  inputDailyRate: string | undefined,
): void {
  if (
    nextCurrency !== sourceCurrency &&
    inputDailyRate === undefined &&
    money(sourceRate).greaterThan(ZERO)
  ) {
    throw new DomainError(
      'INVALID',
      422,
      'Khi thay đổi đơn vị tiền tệ trên thiết bị có đơn giá khác 0, vui lòng nhập đơn giá thuê ngày mới tương ứng',
    );
  }
}

export function computeEquipmentRentalTotal(params: {
  dailyRentalRate: string;
  rentalDays: number;
  currency: string;
}): {
  rentalTotalDec: InstanceType<typeof Decimal>;
  rentalTotal: string;
} {
  const scale = currencyScale(params.currency);
  const rateDec = money(params.dailyRentalRate).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  const rentalTotalDec = rateDec.mul(params.rentalDays).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (!rentalTotalDec.isFinite() || rentalTotalDec.isNegative() || rentalTotalDec.greaterThan(AMOUNT_MAX_DEC)) {
    throw new DomainError('INVALID', 422, 'Tổng chi phí thuê thiết bị vượt quá giới hạn cho phép');
  }
  return {
    rentalTotalDec,
    rentalTotal: formatMoney2(rentalTotalDec),
  };
}

function computeElapsedRentalDays(checkedOutAt: Date | string, returnedAt: Date): number {
  const diffMs = returnedAt.getTime() - new Date(toIso(checkedOutAt)).getTime();
  if (diffMs <= 0) return 0;
  return Math.min(PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX, Math.ceil(diffMs / MS_PER_DAY));
}

function isCheckoutOverdue(
  status: ProjectEquipmentCheckoutStatusContract,
  expectedReturnDate: Date | string | null,
  todayVn: string,
): boolean {
  if (status !== 'checked_out' || expectedReturnDate === null) return false;
  return toDateString(expectedReturnDate) < todayVn;
}

function assertExpectedReturnNotBeforeCheckout(
  checkedOutAt: Date | string,
  expectedReturnDate: string | null,
): void {
  if (expectedReturnDate === null) return;
  const checkoutDateVn = todayVietnamDate(new Date(toIso(checkedOutAt)));
  if (expectedReturnDate < checkoutDateVn) {
    throw new DomainError(
      'INVALID',
      422,
      'Ngày dự kiến trả thiết bị không được sớm hơn ngày xuất mượn',
    );
  }
}

async function loadEquipmentProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  lock: boolean | 'share',
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, lock);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError(
          'PROJECT_TEMPLATE_FORBIDDEN',
          409,
          'Không thể xuất thiết bị hoặc ghi nhận phiếu mượn trên mẫu dự án',
        );
      }
    }
    throw err;
  }
}

async function assertCustodianMemberInOrg(
  trx: Trx,
  orgId: string,
  custodianMemberId: string | null | undefined,
): Promise<void> {
  if (!custodianMemberId) return;
  const member = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('user_id', '=', custodianMemberId)
    .limit(1)
    .executeTakeFirst();
  if (!member) {
    throw new DomainError(
      'PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NOT_FOUND',
      422,
      'Người giữ thiết bị không thuộc công ty này',
    );
  }
}

async function nextAssetCode(trx: Trx, orgId: string): Promise<string> {
  // Advisory transaction lock serializes concurrent auto-code allocation per org.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`eq-asset:${orgId}`}, 0))`.execute(
    trx,
  );
  const { rows } = await sql<{ max_no: string | null }>`
    SELECT MAX(substring(code FROM '^EQ-([0-9]{1,9})$')::integer)::text AS max_no
    FROM ludy_projects.project_equipment_assets
    WHERE org_id = ${orgId}::uuid
      AND code ~ '^EQ-[0-9]{1,9}$'`.execute(trx);
  const next = Number(rows[0]?.max_no ?? 0) + 1;
  return `EQ-${String(next).padStart(3, '0')}`;
}

// Callers must hold a FOR UPDATE lock on the parent ludy_projects.project row
// (acquired via loadEquipmentProject(trx, orgId, projectId, true)) to serialize
// concurrent EQC-NNN allocation per project without deadlocking.
async function nextCheckoutNumber(trx: Trx, orgId: string, projectId: string): Promise<string> {
  const { rows } = await sql<{ max_no: string | null }>`
    SELECT MAX(substring(checkout_number FROM '^EQC-([0-9]{1,9})$')::integer)::text AS max_no
    FROM ludy_projects.project_equipment_checkouts
    WHERE org_id = ${orgId}::uuid
      AND project_id = ${projectId}::uuid
      AND checkout_number ~ '^EQC-[0-9]{1,9}$'`.execute(trx);
  const next = Number(rows[0]?.max_no ?? 0) + 1;
  return `EQC-${String(next).padStart(3, '0')}`;
}

// ---------------------------------------------------------------------------
// Raw rows & hydrators
// ---------------------------------------------------------------------------

interface RawAssetRow {
  id: string;
  code: string;
  name: string;
  category: ProjectEquipmentAssetCategoryContract;
  ownership_kind: ProjectEquipmentAssetOwnershipKindContract;
  serial_number: string;
  vendor_name: string;
  daily_rental_rate: string;
  currency: string;
  status: ProjectEquipmentAssetStatusContract;
  notes: string;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  maintenance_started_at: Date | string | null;
}

interface RawCheckoutRow {
  id: string;
  project_id: string;
  asset_id: string;
  checkout_number: string;
  status: ProjectEquipmentCheckoutStatusContract;
  custodian_member_id: string | null;
  custodian_name: string;
  checked_out_at: Date | string;
  expected_return_date: Date | string | null;
  returned_at: Date | string | null;
  checkout_condition: ProjectEquipmentConditionContract;
  return_condition: ProjectEquipmentConditionContract | null;
  daily_rental_rate: string;
  currency: string;
  rental_days: number;
  rental_total: string;
  expense_id: string | null;
  checkout_note: string;
  return_note: string;
  tainted: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawPhotoRow {
  id: string;
  project_id: string;
  checkout_id: string;
  kind: ProjectEquipmentPhotoKindContract;
  storage_key: string;
  filename: string;
  mime_type: ProjectEquipmentPhotoAllowedMime;
  byte_size: number;
  sha256: string;
  caption: string;
  created_by: string;
  created_at: Date | string;
}

const ASSET_SELECT_COLS = [
  'id',
  'code',
  'name',
  'category',
  'ownership_kind',
  'serial_number',
  'vendor_name',
  'daily_rental_rate',
  'currency',
  'status',
  'notes',
  'created_by',
  'created_at',
  'updated_at',
  'maintenance_started_at',
] as const;

const CHECKOUT_SELECT_COLS = [
  'id',
  'project_id',
  'asset_id',
  'checkout_number',
  'status',
  'custodian_member_id',
  'custodian_name',
  'checked_out_at',
  'expected_return_date',
  'returned_at',
  'checkout_condition',
  'return_condition',
  'daily_rental_rate',
  'currency',
  'rental_days',
  'rental_total',
  'expense_id',
  'checkout_note',
  'return_note',
  'tainted',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const PHOTO_SELECT_COLS = [
  'id',
  'project_id',
  'checkout_id',
  'kind',
  'storage_key',
  'filename',
  'mime_type',
  'byte_size',
  'sha256',
  'caption',
  'created_by',
  'created_at',
] as const;

interface AssetBrief {
  code: string;
  name: string;
  category: ProjectEquipmentAssetCategoryContract;
  ownership_kind: ProjectEquipmentAssetOwnershipKindContract;
  status: ProjectEquipmentAssetStatusContract;
}

interface ProjectBriefMeta {
  name: string;
  ownerUserId: string | null;
}

interface ViewerCostScope {
  role: MemberRole | null;
  userId: string;
}

async function loadProjectMetaByIds(
  trx: Trx,
  orgId: string,
  projectIds: readonly string[],
): Promise<Map<string, ProjectBriefMeta>> {
  const map = new Map<string, ProjectBriefMeta>();
  const unique = [...new Set(projectIds)];
  if (unique.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_projects.project')
    .select(['id', 'name', 'owner_user_id'])
    .where('org_id', '=', orgId)
    .where('id', 'in', unique)
    .execute();
  for (const r of rows) {
    map.set(r.id, { name: r.name, ownerUserId: r.owner_user_id });
  }
  return map;
}

async function loadAssetBriefsByIds(
  trx: Trx,
  orgId: string,
  assetIds: readonly string[],
): Promise<Map<string, AssetBrief>> {
  const map = new Map<string, AssetBrief>();
  const unique = [...new Set(assetIds)];
  if (unique.length === 0) return map;
  const rows = (await trx
    .selectFrom('ludy_projects.project_equipment_assets')
    .select(['id', 'code', 'name', 'category', 'ownership_kind', 'status'])
    .where('org_id', '=', orgId)
    .where('id', 'in', unique)
    .execute()) as Array<AssetBrief & { id: string }>;
  for (const r of rows) {
    map.set(r.id, {
      code: r.code,
      name: r.name,
      category: r.category,
      ownership_kind: r.ownership_kind,
      status: r.status,
    });
  }
  return map;
}

async function loadPhotoCountsByCheckoutIds(
  trx: Trx,
  orgId: string,
  checkoutIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const unique = [...new Set(checkoutIds)];
  if (unique.length === 0) return counts;
  const rows = await trx
    .selectFrom('ludy_projects.project_equipment_photos')
    .select(['checkout_id', ({ fn }) => fn.countAll<string>().as('n')])
    .where('org_id', '=', orgId)
    .where('checkout_id', 'in', unique)
    .groupBy('checkout_id')
    .execute();
  for (const r of rows) {
    counts.set(r.checkout_id, Number(r.n));
  }
  return counts;
}

async function loadActiveCheckoutsByAssetIds(
  trx: Trx,
  orgId: string,
  assetIds: readonly string[],
  now: Date,
): Promise<Map<string, ProjectEquipmentActiveCheckoutBrief>> {
  const map = new Map<string, ProjectEquipmentActiveCheckoutBrief>();
  const unique = [...new Set(assetIds)];
  if (unique.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_projects.project_equipment_checkouts')
    .select([
      'id',
      'asset_id',
      'project_id',
      'checkout_number',
      'custodian_member_id',
      'custodian_name',
      'checked_out_at',
      'expected_return_date',
    ])
    .where('org_id', '=', orgId)
    .where('asset_id', 'in', unique)
    .where('status', '=', 'checked_out')
    .execute();
  if (rows.length === 0) return map;
  const todayVn = todayVietnamDate(now);
  const projectMeta = await loadProjectMetaByIds(
    trx,
    orgId,
    rows.map((r) => r.project_id),
  );
  for (const r of rows) {
    map.set(r.asset_id, {
      checkoutId: r.id,
      projectId: r.project_id,
      projectName: projectMeta.get(r.project_id)?.name ?? null,
      checkoutNumber: r.checkout_number,
      custodianMemberId: r.custodian_member_id,
      custodianName: r.custodian_name,
      checkedOutAt: toIso(r.checked_out_at),
      expectedReturnDate: r.expected_return_date ? toDateString(r.expected_return_date) : null,
      overdue: isCheckoutOverdue('checked_out', r.expected_return_date, todayVn),
    });
  }
  return map;
}

function hydrateAsset(
  row: RawAssetRow,
  activeCheckout: ProjectEquipmentActiveCheckoutBrief | null,
  profiles: ReadonlyMap<string, MemberProfile>,
  includeRates: boolean,
): ProjectEquipmentAssetView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    category: row.category,
    ownershipKind: row.ownership_kind,
    serialNumber: row.serial_number,
    vendorName: row.vendor_name,
    dailyRentalRate: includeRates ? formatMoney2(money(row.daily_rental_rate)) : null,
    currency: row.currency,
    status: row.status,
    notes: row.notes,
    activeCheckout,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function hydrateAssetsBatch(
  trx: Trx,
  orgId: string,
  rows: readonly RawAssetRow[],
  now: Date,
  includeRates: boolean,
): Promise<ProjectEquipmentAssetView[]> {
  if (rows.length === 0) return [];
  const assetIds = rows.map((r) => r.id);
  const userIds = rows.map((r) => r.created_by);
  const [activeByAsset, profiles] = await Promise.all([
    loadActiveCheckoutsByAssetIds(trx, orgId, assetIds, now),
    memberProfilesMap(trx, userIds),
  ]);
  return rows.map((r) => hydrateAsset(r, activeByAsset.get(r.id) ?? null, profiles, includeRates));
}

function hydratePhoto(
  row: RawPhotoRow,
  profiles: ReadonlyMap<string, MemberProfile>,
): ProjectEquipmentPhotoItem {
  return {
    id: row.id,
    projectId: row.project_id,
    checkoutId: row.checkout_id,
    kind: row.kind,
    storageKey: row.storage_key,
    filename: row.filename,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    caption: row.caption,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
  };
}

function hydrateCheckout(
  row: RawCheckoutRow,
  asset: AssetBrief | undefined,
  projectName: string | null,
  photoCount: number,
  profiles: ReadonlyMap<string, MemberProfile>,
  todayVn: string,
  includeCosts: boolean,
): ProjectEquipmentCheckoutView {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName,
    assetId: row.asset_id,
    assetCode: asset?.code ?? '',
    assetName: asset?.name ?? '',
    assetCategory: asset?.category ?? 'other',
    assetOwnershipKind: asset?.ownership_kind ?? 'owned',
    assetStatus: asset?.status ?? 'available',
    checkoutNumber: row.checkout_number,
    status: row.status,
    custodianMemberId: row.custodian_member_id,
    custodianMemberName: ownerDisplayName(profiles, row.custodian_member_id),
    custodianName: row.custodian_name,
    checkedOutAt: toIso(row.checked_out_at),
    expectedReturnDate: row.expected_return_date ? toDateString(row.expected_return_date) : null,
    returnedAt: row.returned_at ? toIso(row.returned_at) : null,
    overdue: isCheckoutOverdue(row.status, row.expected_return_date, todayVn),
    checkoutCondition: row.checkout_condition,
    returnCondition: row.return_condition,
    dailyRentalRate: includeCosts ? formatMoney2(money(row.daily_rental_rate)) : null,
    currency: row.currency,
    rentalDays: Number(row.rental_days),
    rentalTotal: includeCosts ? formatMoney2(money(row.rental_total)) : null,
    expenseId: includeCosts ? row.expense_id : null,
    checkoutNote: row.checkout_note,
    returnNote: row.return_note,
    tainted: Boolean(row.tainted),
    photoCount,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function hydrateCheckoutsBatch(
  trx: Trx,
  orgId: string,
  rows: readonly RawCheckoutRow[],
  now: Date,
  viewer: ViewerCostScope,
): Promise<ProjectEquipmentCheckoutView[]> {
  if (rows.length === 0) return [];
  const todayVn = todayVietnamDate(now);
  const checkoutIds = rows.map((r) => r.id);
  const assetIds = rows.map((r) => r.asset_id);
  const projectIds = rows.map((r) => r.project_id);
  const userIds: string[] = [];
  for (const r of rows) {
    userIds.push(r.created_by);
    if (r.custodian_member_id) userIds.push(r.custodian_member_id);
  }
  const [assets, projectMeta, photoCounts, profiles] = await Promise.all([
    loadAssetBriefsByIds(trx, orgId, assetIds),
    loadProjectMetaByIds(trx, orgId, projectIds),
    loadPhotoCountsByCheckoutIds(trx, orgId, checkoutIds),
    memberProfilesMap(trx, userIds),
  ]);
  return rows.map((r) => {
    const meta = projectMeta.get(r.project_id);
    const includeCosts = canManageProject(
      viewer.role as 'owner' | 'admin' | 'member' | 'viewer',
      viewer.userId,
      meta?.ownerUserId ?? null,
    );
    return hydrateCheckout(
      r,
      assets.get(r.asset_id),
      meta?.name ?? null,
      photoCounts.get(r.id) ?? 0,
      profiles,
      todayVn,
      includeCosts,
    );
  });
}

export async function loadProjectEquipmentSummary(
  trx: Trx,
  orgId: string,
  projectId: string | null,
  now: Date = new Date(),
  includeFinancialTotals = true,
): Promise<ProjectEquipmentCheckoutSummary> {
  const todayVn = todayVietnamDate(now);
  const [assetStatsRes, checkoutStatsRes, currencyTotalsRes] = await Promise.all([
    sql<{
      total_assets: string;
      available_assets: string;
      checked_out_assets: string;
      maintenance_assets: string;
      retired_assets: string;
    }>`
      SELECT
        pg_catalog.count(*)::text AS total_assets,
        pg_catalog.count(*) FILTER (WHERE status = 'available')::text AS available_assets,
        pg_catalog.count(*) FILTER (WHERE status = 'checked_out')::text AS checked_out_assets,
        pg_catalog.count(*) FILTER (WHERE status = 'maintenance')::text AS maintenance_assets,
        pg_catalog.count(*) FILTER (WHERE status = 'retired')::text AS retired_assets
      FROM ludy_projects.project_equipment_assets
      WHERE org_id = ${orgId}::uuid`.execute(trx),
    projectId !== null
      ? sql<{
          active_checkouts: string;
          overdue_checkouts: string;
          returned_count: string;
          lost_damaged_count: string;
          cancelled_count: string;
        }>`
          SELECT
            pg_catalog.count(*) FILTER (WHERE status = 'checked_out')::text AS active_checkouts,
            pg_catalog.count(*) FILTER (
              WHERE status = 'checked_out'
                AND expected_return_date IS NOT NULL
                AND expected_return_date < ${todayVn}::date
            )::text AS overdue_checkouts,
            pg_catalog.count(*) FILTER (WHERE status = 'returned')::text AS returned_count,
            pg_catalog.count(*) FILTER (WHERE status = 'lost_damaged')::text AS lost_damaged_count,
            pg_catalog.count(*) FILTER (WHERE status = 'cancelled')::text AS cancelled_count
          FROM ludy_projects.project_equipment_checkouts
          WHERE org_id = ${orgId}::uuid
            AND project_id = ${projectId}::uuid`.execute(trx)
      : sql<{
          active_checkouts: string;
          overdue_checkouts: string;
          returned_count: string;
          lost_damaged_count: string;
          cancelled_count: string;
        }>`
          SELECT
            pg_catalog.count(*) FILTER (WHERE status = 'checked_out')::text AS active_checkouts,
            pg_catalog.count(*) FILTER (
              WHERE status = 'checked_out'
                AND expected_return_date IS NOT NULL
                AND expected_return_date < ${todayVn}::date
            )::text AS overdue_checkouts,
            pg_catalog.count(*) FILTER (WHERE status = 'returned')::text AS returned_count,
            pg_catalog.count(*) FILTER (WHERE status = 'lost_damaged')::text AS lost_damaged_count,
            pg_catalog.count(*) FILTER (WHERE status = 'cancelled')::text AS cancelled_count
          FROM ludy_projects.project_equipment_checkouts
          WHERE org_id = ${orgId}::uuid`.execute(trx),
    !includeFinancialTotals
      ? Promise.resolve({ rows: [] as Array<{ currency: string; total_rental: string; checkout_count: string }> })
      : projectId !== null
        ? sql<{
            currency: string;
            total_rental: string;
            checkout_count: string;
          }>`
            SELECT
              currency,
              COALESCE(pg_catalog.sum(rental_total), 0)::text AS total_rental,
              pg_catalog.count(*)::text AS checkout_count
            FROM ludy_projects.project_equipment_checkouts
            WHERE org_id = ${orgId}::uuid
              AND project_id = ${projectId}::uuid
              AND status IN ('returned', 'lost_damaged')
            GROUP BY currency
            ORDER BY currency ASC`.execute(trx)
        : sql<{
            currency: string;
            total_rental: string;
            checkout_count: string;
          }>`
            SELECT
              currency,
              COALESCE(pg_catalog.sum(rental_total), 0)::text AS total_rental,
              pg_catalog.count(*)::text AS checkout_count
            FROM ludy_projects.project_equipment_checkouts
            WHERE org_id = ${orgId}::uuid
              AND status IN ('returned', 'lost_damaged')
            GROUP BY currency
            ORDER BY currency ASC`.execute(trx),
  ]);

  const a = assetStatsRes.rows[0];
  const c = checkoutStatsRes.rows[0];
  const rentalTotalsByCurrency: ProjectEquipmentCurrencyTotal[] = currencyTotalsRes.rows.map(
    (row) => ({
      currency: row.currency,
      totalRental: formatMoney2(money(row.total_rental)),
      checkoutCount: Number(row.checkout_count ?? 0),
    }),
  );

  return {
    projectId,
    totalAssets: Number(a?.total_assets ?? 0),
    availableAssets: Number(a?.available_assets ?? 0),
    checkedOutAssets: Number(a?.checked_out_assets ?? 0),
    maintenanceAssets: Number(a?.maintenance_assets ?? 0),
    retiredAssets: Number(a?.retired_assets ?? 0),
    activeCheckouts: Number(c?.active_checkouts ?? 0),
    overdueCheckouts: Number(c?.overdue_checkouts ?? 0),
    returnedCount: Number(c?.returned_count ?? 0),
    lostDamagedCount: Number(c?.lost_damaged_count ?? 0),
    cancelledCount: Number(c?.cancelled_count ?? 0),
    rentalTotalsByCurrency,
  };
}

// ---------------------------------------------------------------------------
// Equipment Asset Queries
// ---------------------------------------------------------------------------

export const projectEquipmentAssetList = defineQuery({
  name: 'projects.equipment_asset.list',
  input: zProjectEquipmentAssetListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEquipmentAssetListResult> => {
    userOf(ctx.actor);
    let q = ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId);

    if (input.status) q = q.where('status', '=', input.status);
    if (input.category) q = q.where('category', '=', input.category);
    if (input.ownershipKind) q = q.where('ownership_kind', '=', input.ownershipKind);
    if (input.search && input.search.length > 0) {
      const pattern = `%${escapeIlike(input.search)}%`;
      q = q.where((eb) =>
        eb.or([
          eb('code', 'ilike', pattern),
          eb('name', 'ilike', pattern),
          eb('serial_number', 'ilike', pattern),
          eb('vendor_name', 'ilike', pattern),
        ]),
      );
    }

    const rows = (await q
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .execute()) as RawAssetRow[];

    const includeRates = canManageCatalogRole(ctx.role);
    const items = await hydrateAssetsBatch(ctx.trx, ctx.orgId, rows, new Date(), includeRates);
    return {
      items,
      canManageCatalog: includeRates,
    };
  },
});

export const projectEquipmentAssetGet = defineQuery({
  name: 'projects.equipment_asset.get',
  input: zProjectEquipmentAssetGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEquipmentAssetDetail> => {
    const userId = userOf(ctx.actor);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assetId)
      .executeTakeFirst()) as RawAssetRow | undefined;
    if (!row) throw assetNotFound();

    const now = new Date();
    const recentRows = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(CHECKOUT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('asset_id', '=', row.id)
      .orderBy('checked_out_at', 'desc')
      .orderBy('id', 'desc')
      .limit(20)
      .execute()) as RawCheckoutRow[];

    const includeRates = canManageCatalogRole(ctx.role);
    const [assets, recentCheckouts] = await Promise.all([
      hydrateAssetsBatch(ctx.trx, ctx.orgId, [row], now, includeRates),
      hydrateCheckoutsBatch(ctx.trx, ctx.orgId, recentRows, now, { role: ctx.role, userId }),
    ]);

    return {
      asset: assets[0]!,
      recentCheckouts,
      canManageCatalog: includeRates,
    };
  },
});

// ---------------------------------------------------------------------------
// Equipment Asset Commands
// ---------------------------------------------------------------------------

export const projectEquipmentAssetCreate = defineCommand({
  name: 'projects.equipment_asset.create',
  input: zProjectEquipmentAssetCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_assets', [
      'org_id',
      'code',
      'name',
      'category',
      'ownership_kind',
      'serial_number',
      'vendor_name',
      'daily_rental_rate',
      'currency',
      'status',
      'notes',
      'created_by',
      'created_at',
      'updated_at',
      'maintenance_started_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectEquipmentAssetMutateResult> => {
    const userId = userOf(ctx.actor);
    assertCanManageCatalog(ctx);

    const code = input.code ?? (await nextAssetCode(ctx.trx, ctx.orgId));
    const dailyRentalRate = parseDailyRate(input.dailyRentalRate, input.currency);

    let inserted: RawAssetRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_projects.project_equipment_assets')
        .values({
          org_id: ctx.orgId,
          code,
          name: input.name,
          category: input.category,
          ownership_kind: input.ownershipKind,
          serial_number: input.serialNumber,
          vendor_name: input.vendorName,
          daily_rental_rate: dailyRentalRate,
          currency: input.currency,
          status: input.status,
          notes: input.notes,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
          maintenance_started_at: input.status === 'maintenance' ? ctx.now : null,
        })
        .returning(ASSET_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawAssetRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS',
          409,
          'Mã thiết bị này đã tồn tại trong danh mục công ty',
        );
      }
      throw error;
    }

    const [asset] = await hydrateAssetsBatch(ctx.trx, ctx.orgId, [inserted], ctx.now, true);

    ctx.audit({
      assetId: asset!.id,
      code: asset!.code,
      name: auditValue(ASSET_COLS, 'name', asset!.name),
      category: asset!.category,
      ownershipKind: asset!.ownershipKind,
      serialNumber: auditValue(ASSET_COLS, 'serial_number', asset!.serialNumber),
      vendorName: auditValue(ASSET_COLS, 'vendor_name', asset!.vendorName),
      dailyRentalRate: asset!.dailyRentalRate,
      currency: asset!.currency,
      status: asset!.status,
      notes: auditValue(ASSET_COLS, 'notes', asset!.notes),
    });
    await ctx.emit('projects.equipment_asset.created', {
      assetId: asset!.id,
      code: asset!.code,
      category: asset!.category,
      status: asset!.status,
    });

    return { asset: asset! };
  },
});

export const projectEquipmentAssetUpdate = defineCommand({
  name: 'projects.equipment_asset.update',
  input: zProjectEquipmentAssetUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_assets', [
      'code',
      'name',
      'category',
      'ownership_kind',
      'serial_number',
      'vendor_name',
      'daily_rental_rate',
      'currency',
      'status',
      'notes',
      'maintenance_started_at',
      'updated_at',
    ]),
  ],
  target: assetTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentAssetMutateResult> => {
    userOf(ctx.actor);
    assertCanManageCatalog(ctx);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assetId)
      .forUpdate()
      .executeTakeFirst()) as RawAssetRow | undefined;
    if (!existing) throw assetNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, assetStale);

    if (input.status !== undefined && existing.status === 'checked_out') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
        409,
        'Thiết bị đang được mượn nên không thể đổi trạng thái trực tiếp; hãy ghi nhận trả hoặc hủy phiếu mượn trước',
      );
    }

    const nextCurrency = input.currency ?? existing.currency;
    assertRateProvidedOnCurrencyChange(
      existing.currency,
      existing.daily_rental_rate,
      nextCurrency,
      input.dailyRentalRate,
    );
    const nextDailyRate =
      input.dailyRentalRate !== undefined || input.currency !== undefined
        ? parseDailyRate(input.dailyRentalRate ?? existing.daily_rental_rate, nextCurrency)
        : formatMoney2(money(existing.daily_rental_rate));

    const nextStatus = input.status ?? existing.status;
    const nextUpdatedAt = nextMonotonicTimestamp(ctx.now, existing.updated_at);
    const nextMaintenanceStartedAt =
      nextStatus === 'maintenance'
        ? existing.status === 'maintenance'
          ? (existing.maintenance_started_at ?? existing.updated_at)
          : nextUpdatedAt
        : null;

    let updated: RawAssetRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_equipment_assets')
        .set({
          code: input.code ?? existing.code,
          name: input.name ?? existing.name,
          category: input.category ?? existing.category,
          ownership_kind: input.ownershipKind ?? existing.ownership_kind,
          serial_number: input.serialNumber ?? existing.serial_number,
          vendor_name: input.vendorName ?? existing.vendor_name,
          daily_rental_rate: nextDailyRate,
          currency: nextCurrency,
          status: nextStatus,
          notes: input.notes ?? existing.notes,
          maintenance_started_at: nextMaintenanceStartedAt,
          updated_at: nextUpdatedAt,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(ASSET_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawAssetRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS',
          409,
          'Mã thiết bị này đã tồn tại trong danh mục công ty',
        );
      }
      throw error;
    }

    const [asset] = await hydrateAssetsBatch(ctx.trx, ctx.orgId, [updated], ctx.now, true);

    ctx.audit({
      assetId: asset!.id,
      code: asset!.code,
      name: auditValue(ASSET_COLS, 'name', asset!.name),
      category: asset!.category,
      ownershipKind: asset!.ownershipKind,
      serialNumber: auditValue(ASSET_COLS, 'serial_number', asset!.serialNumber),
      vendorName: auditValue(ASSET_COLS, 'vendor_name', asset!.vendorName),
      dailyRentalRate: asset!.dailyRentalRate,
      currency: asset!.currency,
      status: asset!.status,
      notes: auditValue(ASSET_COLS, 'notes', asset!.notes),
    });
    await ctx.emit('projects.equipment_asset.updated', {
      assetId: asset!.id,
      code: asset!.code,
      status: asset!.status,
    });

    return { asset: asset! };
  },
});

export const projectEquipmentAssetDelete = defineCommand({
  name: 'projects.equipment_asset.delete',
  input: zProjectEquipmentAssetDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_equipment_assets', ['org_id', 'id'])],
  target: assetTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentAssetDeleteResult> => {
    userOf(ctx.actor);
    assertCanManageCatalog(ctx);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(['id', 'code', 'name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assetId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; code: string; name: string; status: ProjectEquipmentAssetStatusContract }
      | undefined;
    if (!existing) throw assetNotFound();

    if (existing.status === 'checked_out') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
        409,
        'Không thể xóa thiết bị đang được mượn',
      );
    }

    const anyCheckout = await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('asset_id', '=', existing.id)
      .limit(1)
      .executeTakeFirst();
    if (anyCheckout) {
      throw new DomainError(
        'PROJECT_EQUIPMENT_ASSET_HAS_CHECKOUTS',
        409,
        'Thiết bị đã có lịch sử mượn trả nên không thể xóa; hãy chuyển trạng thái sang ngừng sử dụng',
      );
    }

    try {
      await ctx.trx
        .deleteFrom('ludy_projects.project_equipment_assets')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      if (isPgErrorCode(error, '23503')) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ASSET_HAS_CHECKOUTS',
          409,
          'Thiết bị đã có lịch sử mượn trả nên không thể xóa; hãy chuyển trạng thái sang ngừng sử dụng',
        );
      }
      throw error;
    }

    ctx.audit({
      assetId: existing.id,
      code: existing.code,
      name: auditValue(ASSET_COLS, 'name', existing.name),
      deleted: true,
    });
    await ctx.emit('projects.equipment_asset.deleted', {
      assetId: existing.id,
      code: existing.code,
    });

    return {
      assetId: existing.id,
      deleted: true,
    };
  },
});

// ---------------------------------------------------------------------------
// Equipment Checkout Queries
// ---------------------------------------------------------------------------

export const projectEquipmentCheckoutList = defineQuery({
  name: 'projects.equipment_checkout.list',
  input: zProjectEquipmentCheckoutListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutListResult> => {
    const userId = userOf(ctx.actor);
    let project: ProjectRow | null = null;
    if (input.projectId) {
      project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }

    const now = new Date();
    const todayVn = todayVietnamDate(now);

    let q = ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(CHECKOUT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId);

    if (project) q = q.where('project_id', '=', project.id);
    if (input.assetId) q = q.where('asset_id', '=', input.assetId);
    if (input.status) q = q.where('status', '=', input.status);
    if (input.overdueOnly) {
      q = q
        .where('status', '=', 'checked_out')
        .where('expected_return_date', 'is not', null)
        .where('expected_return_date', '<', todayVn);
    }
    if (input.search && input.search.length > 0) {
      const pattern = `%${escapeIlike(input.search)}%`;
      q = q.where((eb) =>
        eb.or([
          eb('checkout_number', 'ilike', pattern),
          eb('custodian_name', 'ilike', pattern),
          eb('checkout_note', 'ilike', pattern),
        ]),
      );
    }

    const canSeeSummaryCosts = project
      ? canManageProject(ctx.role, userId, project.owner_user_id)
      : canManageCatalogRole(ctx.role);
    const [rows, summary] = await Promise.all([
      q
        .orderBy('checked_out_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .execute() as Promise<RawCheckoutRow[]>,
      loadProjectEquipmentSummary(ctx.trx, ctx.orgId, project?.id ?? null, now, canSeeSummaryCosts),
    ]);

    const items = await hydrateCheckoutsBatch(ctx.trx, ctx.orgId, rows, now, {
      role: ctx.role,
      userId,
    });
    const canManage = project
      ? canSeeSummaryCosts && project.status !== 'archived'
      : canSeeSummaryCosts;

    return {
      projectId: project?.id ?? null,
      items,
      summary,
      canManage,
    };
  },
});

export const projectEquipmentCheckoutGet = defineQuery({
  name: 'projects.equipment_checkout.get',
  input: zProjectEquipmentCheckoutGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(CHECKOUT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .executeTakeFirst()) as RawCheckoutRow | undefined;
    if (!row) throw checkoutNotFound();

    const now = new Date();
    const photoRows = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_photos')
      .select(PHOTO_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('checkout_id', '=', row.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT)
      .execute()) as RawPhotoRow[];

    const [checkouts, photoProfiles] = await Promise.all([
      hydrateCheckoutsBatch(ctx.trx, ctx.orgId, [row], now, { role: ctx.role, userId }),
      memberProfilesMap(
        ctx.trx,
        photoRows.map((p) => p.created_by),
      ),
    ]);

    return {
      checkout: checkouts[0]!,
      photos: photoRows.map((p) => hydratePhoto(p, photoProfiles)),
      canManage:
        canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectEquipmentCheckoutSummary = defineQuery({
  name: 'projects.equipment_checkout.summary',
  input: zProjectEquipmentCheckoutSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutSummaryResult> => {
    const userId = userOf(ctx.actor);
    let project: ProjectRow | null = null;
    if (input.projectId) {
      project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }
    const canSeeSummaryCosts = project
      ? canManageProject(ctx.role, userId, project.owner_user_id)
      : canManageCatalogRole(ctx.role);
    const summary = await loadProjectEquipmentSummary(
      ctx.trx,
      ctx.orgId,
      project?.id ?? null,
      new Date(),
      canSeeSummaryCosts,
    );
    const canManage = project
      ? canSeeSummaryCosts && project.status !== 'archived'
      : canSeeSummaryCosts;
    return { summary, canManage };
  },
});

export interface ProjectEquipmentPhotoDownloadMeta {
  photoId: string;
  projectId: string;
  checkoutId: string;
  filename: string;
  mimeType: ProjectEquipmentPhotoAllowedMime;
  byteSize: number;
  sha256: string;
  storageKey: string;
}

export const projectEquipmentPhotoDownloadMeta = defineQuery({
  name: 'projects.equipment_photo.download_meta',
  input: zProjectEquipmentPhotoDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEquipmentPhotoDownloadMeta> => {
    userOf(ctx.actor);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_photos')
      .select([
        'id',
        'project_id',
        'checkout_id',
        'filename',
        'mime_type',
        'byte_size',
        'sha256',
        'storage_key',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.photoId)
      .executeTakeFirst()) as
      | {
          id: string;
          project_id: string;
          checkout_id: string;
          filename: string;
          mime_type: ProjectEquipmentPhotoAllowedMime;
          byte_size: number;
          sha256: string;
          storage_key: string;
        }
      | undefined;
    if (!row) throw photoNotFound();

    return {
      photoId: row.id,
      projectId: row.project_id,
      checkoutId: row.checkout_id,
      filename: row.filename,
      mimeType: row.mime_type,
      byteSize: Number(row.byte_size),
      sha256: row.sha256,
      storageKey: row.storage_key,
    };
  },
});

// ---------------------------------------------------------------------------
// Equipment Checkout Commands
// ---------------------------------------------------------------------------

export const projectEquipmentCheckoutCreate = defineCommand({
  name: 'projects.equipment_checkout.create',
  input: zProjectEquipmentCheckoutCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_assets', [
      'status',
      'maintenance_started_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_checkouts', [
      'org_id',
      'project_id',
      'asset_id',
      'checkout_number',
      'status',
      'custodian_member_id',
      'custodian_name',
      'checked_out_at',
      'expected_return_date',
      'returned_at',
      'checkout_condition',
      'return_condition',
      'daily_rental_rate',
      'currency',
      'rental_days',
      'rental_total',
      'expense_id',
      'checkout_note',
      'return_note',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadEquipmentProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const asset = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assetId)
      .forUpdate()
      .executeTakeFirst()) as RawAssetRow | undefined;
    if (!asset) throw assetNotFound();

    if (asset.status === 'checked_out') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
        409,
        'Thiết bị này đang được mượn ở một phiếu khác nên không thể xuất trùng',
      );
    }
    if (asset.status !== 'available') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_ASSET_NOT_AVAILABLE',
        409,
        'Thiết bị hiện đang bảo trì hoặc đã ngừng sử dụng nên không thể xuất mượn',
      );
    }

    const custodianMemberId = input.custodianMemberId ?? null;
    await assertCustodianMemberInOrg(ctx.trx, ctx.orgId, custodianMemberId);

    let custodianName = input.custodianName;
    if (!custodianName && custodianMemberId) {
      const profiles = await memberProfilesMap(ctx.trx, [custodianMemberId]);
      custodianName = sliceUtf16Safe(ownerDisplayName(profiles, custodianMemberId) ?? '', 200);
    }

    const checkoutNumber =
      input.checkoutNumber ?? (await nextCheckoutNumber(ctx.trx, ctx.orgId, project.id));
    const currency = input.currency ?? asset.currency;
    assertRateProvidedOnCurrencyChange(
      asset.currency,
      asset.daily_rental_rate,
      currency,
      input.dailyRentalRate,
    );
    const dailyRentalRate = parseDailyRate(input.dailyRentalRate ?? asset.daily_rental_rate, currency);
    const checkedOutAt = input.checkedOutAt ? new Date(input.checkedOutAt) : ctx.now;
    const maxAllowedCheckoutMs = ctx.now.getTime() + 5 * 60 * 1000;
    if (checkedOutAt.getTime() > maxAllowedCheckoutMs) {
      throw new DomainError(
        'INVALID',
        422,
        'Thời điểm xuất mượn thiết bị không được nằm trong tương lai',
      );
    }
    assertExpectedReturnNotBeforeCheckout(checkedOutAt, input.expectedReturnDate ?? null);

    let insertedCheckout: RawCheckoutRow;
    try {
      insertedCheckout = (await ctx.trx
        .insertInto('ludy_projects.project_equipment_checkouts')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          asset_id: asset.id,
          checkout_number: checkoutNumber,
          status: 'checked_out',
          custodian_member_id: custodianMemberId,
          custodian_name: custodianName,
          checked_out_at: checkedOutAt,
          expected_return_date: input.expectedReturnDate ?? null,
          returned_at: null,
          checkout_condition: input.checkoutCondition,
          return_condition: null,
          daily_rental_rate: dailyRentalRate,
          currency,
          rental_days: 0,
          rental_total: '0.00',
          expense_id: null,
          checkout_note: input.checkoutNote,
          return_note: '',
          tainted: false,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(CHECKOUT_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawCheckoutRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        const constraint = pgConstraintName(error);
        if (constraint.includes('active_asset')) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
            409,
            'Thiết bị này đang được mượn ở một phiếu khác nên không thể xuất trùng',
          );
        }
        throw new DomainError(
          'PROJECT_EQUIPMENT_CHECKOUT_NUMBER_EXISTS',
          409,
          'Số phiếu mượn thiết bị này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    const updatedAsset = (await ctx.trx
      .updateTable('ludy_projects.project_equipment_assets')
      .set({
        status: 'checked_out',
        maintenance_started_at: null,
        updated_at: nextMonotonicTimestamp(ctx.now, asset.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', asset.id)
      .returning(ASSET_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawAssetRow;

    const [checkouts, assets, summary] = await Promise.all([
      hydrateCheckoutsBatch(ctx.trx, ctx.orgId, [insertedCheckout], ctx.now, {
        role: ctx.role,
        userId,
      }),
      hydrateAssetsBatch(ctx.trx, ctx.orgId, [updatedAsset], ctx.now, canManageCatalogRole(ctx.role)),
      loadProjectEquipmentSummary(ctx.trx, ctx.orgId, project.id, ctx.now, true),
    ]);
    const checkout = checkouts[0]!;
    const hydratedAsset = assets[0]!;

    ctx.audit({
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: asset.id,
      checkoutNumber: checkout.checkoutNumber,
      custodianMemberId: checkout.custodianMemberId,
      custodianName: auditValue(CHECKOUT_COLS, 'custodian_name', checkout.custodianName),
      checkoutCondition: checkout.checkoutCondition,
      dailyRentalRate: checkout.dailyRentalRate,
      currency: checkout.currency,
      checkoutNote: auditValue(CHECKOUT_COLS, 'checkout_note', checkout.checkoutNote),
    });
    await ctx.emit('projects.equipment_checkout.created', {
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: asset.id,
      checkoutNumber: checkout.checkoutNumber,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.equipment_checkout.created',
      'Tạo phiếu xuất mượn thiết bị dự án',
    );

    return {
      checkout,
      asset: hydratedAsset,
      summary,
      expenseId: null,
    };
  },
});

export const projectEquipmentCheckoutUpdate = defineCommand({
  name: 'projects.equipment_checkout.update',
  input: zProjectEquipmentCheckoutUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_checkouts', [
      'custodian_member_id',
      'custodian_name',
      'expected_return_date',
      'checkout_condition',
      'daily_rental_rate',
      'currency',
      'checkout_note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadEquipmentProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(CHECKOUT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .forUpdate()
      .executeTakeFirst()) as RawCheckoutRow | undefined;
    if (!existing) throw checkoutNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, checkoutStale);

    if (existing.status !== 'checked_out') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
        409,
        'Chỉ có thể chỉnh sửa phiếu mượn thiết bị đang ở trạng thái đang mượn',
      );
    }

    const nextCustodianMemberId =
      input.custodianMemberId !== undefined
        ? input.custodianMemberId
        : existing.custodian_member_id;
    if (
      input.custodianMemberId !== undefined &&
      input.custodianMemberId !== null &&
      input.custodianMemberId !== existing.custodian_member_id
    ) {
      await assertCustodianMemberInOrg(ctx.trx, ctx.orgId, input.custodianMemberId);
    }

    let nextCustodianName =
      input.custodianName !== undefined ? input.custodianName : existing.custodian_name;
    if (
      input.custodianMemberId !== undefined &&
      input.custodianMemberId !== existing.custodian_member_id &&
      input.custodianName === undefined
    ) {
      if (input.custodianMemberId !== null) {
        const profiles = await memberProfilesMap(ctx.trx, [input.custodianMemberId]);
        nextCustodianName = sliceUtf16Safe(ownerDisplayName(profiles, input.custodianMemberId) ?? '', 200);
      } else {
        nextCustodianName = '';
      }
    }

    const nextCurrency = input.currency ?? existing.currency;
    assertRateProvidedOnCurrencyChange(
      existing.currency,
      existing.daily_rental_rate,
      nextCurrency,
      input.dailyRentalRate,
    );
    const nextDailyRate =
      input.dailyRentalRate !== undefined || input.currency !== undefined
        ? parseDailyRate(input.dailyRentalRate ?? existing.daily_rental_rate, nextCurrency)
        : formatMoney2(money(existing.daily_rental_rate));

    const nextExpectedReturnDate =
      input.expectedReturnDate !== undefined
        ? input.expectedReturnDate
        : existing.expected_return_date
          ? toDateString(existing.expected_return_date)
          : null;
    assertExpectedReturnNotBeforeCheckout(existing.checked_out_at, nextExpectedReturnDate);

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_equipment_checkouts')
      .set({
        custodian_member_id: nextCustodianMemberId,
        custodian_name: nextCustodianName,
        expected_return_date: nextExpectedReturnDate,
        checkout_condition: input.checkoutCondition ?? existing.checkout_condition,
        daily_rental_rate: nextDailyRate,
        currency: nextCurrency,
        checkout_note: input.checkoutNote ?? existing.checkout_note,
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHECKOUT_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawCheckoutRow;

    const assetRow = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', updated.asset_id)
      .executeTakeFirstOrThrow()) as RawAssetRow;

    const [checkouts, assets, summary] = await Promise.all([
      hydrateCheckoutsBatch(ctx.trx, ctx.orgId, [updated], ctx.now, {
        role: ctx.role,
        userId,
      }),
      hydrateAssetsBatch(ctx.trx, ctx.orgId, [assetRow], ctx.now, canManageCatalogRole(ctx.role)),
      loadProjectEquipmentSummary(ctx.trx, ctx.orgId, project.id, ctx.now, true),
    ]);
    const checkout = checkouts[0]!;

    ctx.audit({
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: checkout.assetId,
      custodianMemberId: checkout.custodianMemberId,
      custodianName: auditValue(CHECKOUT_COLS, 'custodian_name', checkout.custodianName),
      checkoutCondition: checkout.checkoutCondition,
      dailyRentalRate: checkout.dailyRentalRate,
      currency: checkout.currency,
      checkoutNote: auditValue(CHECKOUT_COLS, 'checkout_note', checkout.checkoutNote),
    });
    await ctx.emit('projects.equipment_checkout.updated', {
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: checkout.assetId,
    });

    return {
      checkout,
      asset: assets[0]!,
      summary,
      expenseId: checkout.expenseId,
    };
  },
});

export const projectEquipmentCheckoutReturn = defineCommand({
  name: 'projects.equipment_checkout.return',
  input: zProjectEquipmentCheckoutReturnInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_assets', [
      'status',
      'maintenance_started_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_checkouts', [
      'status',
      'returned_at',
      'return_condition',
      'rental_days',
      'rental_total',
      'expense_id',
      'return_note',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'org_id',
      'project_id',
      'budget_line_id',
      'category',
      'title',
      'vendor_name',
      'incurred_on',
      'amount',
      'currency',
      'billable',
      'billed_at',
      'invoice_ref',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutMutateResult> => {
    // Human-only gate for return and optional expense handoff: userOf() rejects non-user actors.
    // Returning an already checked-out shared asset stays allowed on archived projects so tools are
    // never stranded, while posting a new project_expense still requires an active project.
    const userId = userOf(ctx.actor);
    const project = await loadEquipmentProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    if (input.recordExpense) {
      assertNotArchived(project);
    }

    // Resolve asset_id first so locks always follow canonical order: project -> asset -> checkout -> expense.
    const checkoutRef = await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select('asset_id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .executeTakeFirst();
    if (!checkoutRef) throw checkoutNotFound();

    const asset = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', checkoutRef.asset_id)
      .forUpdate()
      .executeTakeFirst()) as RawAssetRow | undefined;
    if (!asset) throw assetNotFound();

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(CHECKOUT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .forUpdate()
      .executeTakeFirst()) as RawCheckoutRow | undefined;
    if (!existing) throw checkoutNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, checkoutStale);

    if (existing.status !== 'checked_out') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
        409,
        'Phiếu mượn thiết bị đã được trả hoặc đã hủy trước đó',
      );
    }

    const returnedAt = input.returnedAt ? new Date(input.returnedAt) : ctx.now;
    if (returnedAt.getTime() < new Date(toIso(existing.checked_out_at)).getTime()) {
      throw new DomainError(
        'PROJECT_EQUIPMENT_CHECKOUT_RETURN_BEFORE_CHECKOUT',
        422,
        'Thời điểm trả thiết bị không được sớm hơn thời điểm xuất mượn',
      );
    }
    const maxAllowedReturnMs = ctx.now.getTime() + 5 * 60 * 1000;
    if (returnedAt.getTime() > maxAllowedReturnMs) {
      throw new DomainError(
        'INVALID',
        422,
        'Thời điểm trả thiết bị không được nằm trong tương lai',
      );
    }

    const rentalDays =
      input.rentalDays !== undefined
        ? input.rentalDays
        : computeElapsedRentalDays(existing.checked_out_at, returnedAt);
    const { rentalTotalDec, rentalTotal } = computeEquipmentRentalTotal({
      dailyRentalRate: existing.daily_rental_rate,
      rentalDays,
      currency: existing.currency,
    });

    let createdExpenseId: string | null = null;
    if (input.recordExpense) {
      if (existing.currency !== project.budget_currency) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_EXPENSE_CURRENCY_MISMATCH',
          422,
          'Tiền tệ thuê thiết bị phải khớp với tiền tệ dự toán của dự án để ghi nhận chi phí',
        );
      }
      if (rentalTotalDec.lessThanOrEqualTo(ZERO)) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_EXPENSE_ZERO_TOTAL',
          422,
          'Tổng tiền thuê thiết bị phải lớn hơn 0 mới có thể ghi nhận vào chi phí dự án',
        );
      }

      const expenseTitle = sliceUtf16Safe(
        `${existing.checkout_number}: ${asset.name}`,
        200,
      );
      const vendorTrimmed = asset.vendor_name.trim();
      const expenseVendorName = vendorTrimmed ? sliceUtf16Safe(vendorTrimmed, 120) : null;
      const expenseInvoiceRef = sliceUtf16Safe(existing.checkout_number, 120);
      const baseNote = `Thuê thiết bị ${asset.code} - ${asset.name} (${rentalDays} ngày x ${formatMoney2(money(existing.daily_rental_rate))} ${existing.currency})`;
      const expenseNote = sliceUtf16Safe(
        input.returnNote ? `${baseNote} | ${input.returnNote}` : baseNote,
        1000,
      );

      const insertedExpense = await ctx.trx
        .insertInto('ludy_projects.project_expense')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          budget_line_id: null,
          category: 'equipment',
          title: expenseTitle,
          vendor_name: expenseVendorName,
          incurred_on: todayVietnamDate(returnedAt),
          amount: rentalTotalDec.toFixed(4),
          currency: project.budget_currency,
          billable: input.expenseBillable,
          billed_at: null,
          invoice_ref: expenseInvoiceRef,
          note: expenseNote,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      createdExpenseId = insertedExpense.id;
    }

    const isDamagedOrLost = input.outcome === 'lost_damaged' || input.returnCondition === 'damaged';
    if (input.nextAssetStatus === 'retired' && !canManageCatalogRole(ctx.role)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên công ty mới có thể chuyển thiết bị sang trạng thái ngừng sử dụng',
      );
    }
    if (isDamagedOrLost && input.nextAssetStatus === 'available' && !canManageCatalogRole(ctx.role)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên công ty mới có thể mở lại trạng thái sẵn sàng cho thiết bị hư hỏng hoặc thất lạc',
      );
    }

    const nextAssetStatus =
      input.nextAssetStatus ?? (isDamagedOrLost ? 'maintenance' : 'available');

    const updatedCheckout = (await ctx.trx
      .updateTable('ludy_projects.project_equipment_checkouts')
      .set({
        status: input.outcome,
        returned_at: returnedAt,
        return_condition: input.returnCondition,
        rental_days: rentalDays,
        rental_total: rentalTotal,
        expense_id: createdExpenseId,
        return_note: input.returnNote,
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHECKOUT_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawCheckoutRow;

    const nextAssetUpdatedAt = nextMonotonicTimestamp(ctx.now, asset.updated_at);
    const nextAssetMaintenanceStartedAt =
      nextAssetStatus === 'maintenance'
        ? asset.status === 'maintenance'
          ? (asset.maintenance_started_at ?? asset.updated_at)
          : nextAssetUpdatedAt
        : null;
    const updatedAsset = (await ctx.trx
      .updateTable('ludy_projects.project_equipment_assets')
      .set({
        status: nextAssetStatus,
        maintenance_started_at: nextAssetMaintenanceStartedAt,
        updated_at: nextAssetUpdatedAt,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', asset.id)
      .returning(ASSET_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawAssetRow;

    if (createdExpenseId !== null) {
      await syncProjectCostAlertState(ctx, project);
    }

    const [checkouts, assets, summary] = await Promise.all([
      hydrateCheckoutsBatch(ctx.trx, ctx.orgId, [updatedCheckout], ctx.now, {
        role: ctx.role,
        userId,
      }),
      hydrateAssetsBatch(ctx.trx, ctx.orgId, [updatedAsset], ctx.now, canManageCatalogRole(ctx.role)),
      loadProjectEquipmentSummary(ctx.trx, ctx.orgId, project.id, ctx.now, true),
    ]);
    const checkout = checkouts[0]!;

    ctx.audit({
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: asset.id,
      outcome: checkout.status,
      returnCondition: checkout.returnCondition,
      rentalDays: checkout.rentalDays,
      rentalTotal: checkout.rentalTotal,
      currency: checkout.currency,
      nextAssetStatus,
      recordExpense: input.recordExpense,
      expenseId: createdExpenseId,
      returnNote: auditValue(CHECKOUT_COLS, 'return_note', checkout.returnNote),
    });
    await ctx.emit('projects.equipment_checkout.returned', {
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: asset.id,
      status: checkout.status,
      rentalTotal: checkout.rentalTotal,
      currency: checkout.currency,
      expenseId: createdExpenseId,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.equipment_checkout.returned',
      input.outcome === 'lost_damaged'
        ? 'Ghi nhận thiết bị hư hỏng hoặc thất lạc'
        : 'Ghi nhận trả thiết bị dự án',
    );

    return {
      checkout,
      asset: assets[0]!,
      summary,
      expenseId: createdExpenseId,
    };
  },
});

export const projectEquipmentCheckoutCancel = defineCommand({
  name: 'projects.equipment_checkout.cancel',
  input: zProjectEquipmentCheckoutCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_assets', [
      'status',
      'maintenance_started_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_checkouts', [
      'status',
      'rental_days',
      'rental_total',
      'return_note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentCheckoutMutateResult> => {
    // Cancelling an already checked-out shared asset stays allowed on archived projects so tools are never stranded.
    const userId = userOf(ctx.actor);
    const project = await loadEquipmentProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);

    const checkoutRef = await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select('asset_id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .executeTakeFirst();
    if (!checkoutRef) throw checkoutNotFound();

    const asset = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_assets')
      .select(ASSET_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', checkoutRef.asset_id)
      .forUpdate()
      .executeTakeFirst()) as RawAssetRow | undefined;
    if (!asset) throw assetNotFound();

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(CHECKOUT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .forUpdate()
      .executeTakeFirst()) as RawCheckoutRow | undefined;
    if (!existing) throw checkoutNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, checkoutStale);

    if (existing.status !== 'checked_out') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
        409,
        'Chỉ có thể hủy phiếu mượn thiết bị đang ở trạng thái đang mượn',
      );
    }

    const updatedCheckout = (await ctx.trx
      .updateTable('ludy_projects.project_equipment_checkouts')
      .set({
        status: 'cancelled',
        rental_days: 0,
        rental_total: '0.00',
        return_note: input.reason || existing.return_note,
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHECKOUT_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawCheckoutRow;

    const updatedAsset = (await ctx.trx
      .updateTable('ludy_projects.project_equipment_assets')
      .set({
        status: 'available',
        maintenance_started_at: null,
        updated_at: nextMonotonicTimestamp(ctx.now, asset.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', asset.id)
      .returning(ASSET_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawAssetRow;

    const [checkouts, assets, summary] = await Promise.all([
      hydrateCheckoutsBatch(ctx.trx, ctx.orgId, [updatedCheckout], ctx.now, {
        role: ctx.role,
        userId,
      }),
      hydrateAssetsBatch(ctx.trx, ctx.orgId, [updatedAsset], ctx.now, canManageCatalogRole(ctx.role)),
      loadProjectEquipmentSummary(ctx.trx, ctx.orgId, project.id, ctx.now, true),
    ]);
    const checkout = checkouts[0]!;

    ctx.audit({
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: asset.id,
      reason: auditValue(CHECKOUT_COLS, 'return_note', checkout.returnNote),
    });
    await ctx.emit('projects.equipment_checkout.cancelled', {
      projectId: project.id,
      checkoutId: checkout.id,
      assetId: asset.id,
    });

    return {
      checkout,
      asset: assets[0]!,
      summary,
      expenseId: null,
    };
  },
});

// ---------------------------------------------------------------------------
// Condition Photo Commands
// ---------------------------------------------------------------------------

export interface ProjectEquipmentPhotoMutateResult {
  photo: ProjectEquipmentPhotoItem;
}

export const projectEquipmentPhotoAttach = defineCommand({
  name: 'projects.equipment_photo.attach',
  input: zProjectEquipmentPhotoAttachInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_photos', [
      'org_id',
      'id',
      'project_id',
      'checkout_id',
      'kind',
      'storage_key',
      'filename',
      'mime_type',
      'byte_size',
      'sha256',
      'caption',
      'created_by',
      'created_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_checkouts', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentPhotoMutateResult> => {
    const userId = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.photoId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ ảnh tình trạng thiết bị không hợp lệ');
    }

    const project = await loadEquipmentProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const checkout = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(['id', 'status', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectEquipmentCheckoutStatusContract; updated_at: Date | string }
      | undefined;
    if (!checkout) throw checkoutNotFound();

    if (checkout.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
        409,
        'Không thể thêm ảnh vào phiếu mượn thiết bị đã hủy',
      );
    }

    const countRow = await ctx.trx
      .selectFrom('ludy_projects.project_equipment_photos')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('checkout_id', '=', checkout.id)
      .executeTakeFirst();
    if (Number(countRow?.n ?? 0) >= PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT) {
      throw new DomainError(
        'PROJECT_EQUIPMENT_PHOTO_LIMIT',
        409,
        `Mỗi phiếu mượn thiết bị chỉ đính kèm tối đa ${PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT} ảnh`,
      );
    }

    let row: RawPhotoRow;
    try {
      row = (await ctx.trx
        .insertInto('ludy_projects.project_equipment_photos')
        .values({
          org_id: ctx.orgId,
          id: input.photoId,
          project_id: project.id,
          checkout_id: checkout.id,
          kind: input.kind,
          storage_key: expectedKey,
          filename: input.filename,
          mime_type: input.mimeType,
          byte_size: input.byteSize,
          sha256: input.sha256,
          caption: input.caption,
          created_by: userId,
          created_at: ctx.now,
        })
        .returning(PHOTO_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawPhotoRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        throw new DomainError('CONFLICT', 409, 'Ảnh tình trạng thiết bị đã tồn tại');
      }
      throw error;
    }

    if (input.storageReservationId !== undefined) {
      await ctx.run('kernel.file.upload.release_reservation', {
        reservationId: input.storageReservationId.toLowerCase(),
        sizeBytes: Number(row.byte_size),
      });
    }

    await ctx.trx
      .updateTable('ludy_projects.project_equipment_checkouts')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, checkout.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', checkout.id)
      .execute();

    const profiles = await memberProfilesMap(ctx.trx, [userId]);

    ctx.audit({
      projectId: project.id,
      checkoutId: checkout.id,
      photoId: row.id,
      kind: row.kind,
      filename: auditValue(PHOTO_COLS, 'filename', row.filename),
      caption: auditValue(PHOTO_COLS, 'caption', row.caption),
    });
    await ctx.emit('projects.equipment_photo.attached', {
      projectId: project.id,
      checkoutId: checkout.id,
      photoId: row.id,
      kind: row.kind,
    });

    return { photo: hydratePhoto(row, profiles) };
  },
});

export const projectEquipmentPhotoDelete = defineCommand({
  name: 'projects.equipment_photo.delete',
  input: zProjectEquipmentPhotoDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_photos', [
      'org_id',
      'project_id',
      'checkout_id',
      'id',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_equipment_checkouts', ['updated_at']),
    // AFTER DELETE trigger project_equipment_photos_enqueue_blob_cleanup enqueues the doomed storage_key.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectEquipmentPhotoDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadEquipmentProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const checkout = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select(['id', 'status', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.checkoutId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectEquipmentCheckoutStatusContract; updated_at: Date | string }
      | undefined;
    if (!checkout) throw checkoutNotFound();

    if (checkout.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
        409,
        'Không thể xóa ảnh của phiếu mượn thiết bị đã hủy',
      );
    }
    if (checkout.status !== 'checked_out' && !canManageCatalogRole(ctx.role)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên công ty mới có thể xóa ảnh chứng từ của phiếu đã trả',
      );
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_equipment_photos')
      .select(['id', 'filename'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('checkout_id', '=', checkout.id)
      .where('id', '=', input.photoId)
      .forUpdate()
      .executeTakeFirst()) as { id: string; filename: string } | undefined;
    if (!existing) throw photoNotFound();

    await ctx.trx
      .deleteFrom('ludy_projects.project_equipment_photos')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('checkout_id', '=', checkout.id)
      .where('id', '=', existing.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_equipment_checkouts')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, checkout.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', checkout.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      checkoutId: checkout.id,
      photoId: existing.id,
      filename: auditValue(PHOTO_COLS, 'filename', existing.filename),
      deleted: true,
    });
    await ctx.emit('projects.equipment_photo.deleted', {
      projectId: project.id,
      checkoutId: checkout.id,
      photoId: existing.id,
    });

    return {
      projectId: project.id,
      checkoutId: checkout.id,
      photoId: existing.id,
      deleted: true,
    };
  },
});

export const projectEquipmentCommands = [
  projectEquipmentAssetCreate,
  projectEquipmentAssetUpdate,
  projectEquipmentAssetDelete,
  projectEquipmentCheckoutCreate,
  projectEquipmentCheckoutUpdate,
  projectEquipmentCheckoutReturn,
  projectEquipmentCheckoutCancel,
  projectEquipmentPhotoAttach,
  projectEquipmentPhotoDelete,
] as const;

export const projectEquipmentQueries = [
  projectEquipmentAssetList,
  projectEquipmentAssetGet,
  projectEquipmentCheckoutList,
  projectEquipmentCheckoutGet,
  projectEquipmentCheckoutSummary,
  projectEquipmentPhotoDownloadMeta,
] as const;
