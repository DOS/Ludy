// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 2: Typed oRPC wrappers, exact decimal.js financial math
// (VND 0dp / USD 2dp matching server rules), overpayment projection, permission helpers,
// and request-generation fencing for Subcontractor Work Packages & Progress Acceptance Certificates.
import {
  PROJECT_SUBCONTRACT_AMOUNT_MAX,
  PROJECT_SUBCONTRACT_RETENTION_PERCENT_MAX,
  type ProjectBudgetCurrency,
  type ProjectStatus,
  type ProjectSubcontractCertCreateInput,
  type ProjectSubcontractCertDecideInput,
  type ProjectSubcontractCertDecideResult,
  type ProjectSubcontractCertDeleteInput,
  type ProjectSubcontractCertDeleteResult,
  type ProjectSubcontractCertItem,
  type ProjectSubcontractCertMutateResult,
  type ProjectSubcontractCertStatusContract,
  type ProjectSubcontractCertUpdateInput,
  type ProjectSubcontractCreateInput,
  type ProjectSubcontractCurrencyContract,
  type ProjectSubcontractDeleteInput,
  type ProjectSubcontractDeleteResult,
  type ProjectSubcontractDetail,
  type ProjectSubcontractGetInput,
  type ProjectSubcontractItem,
  type ProjectSubcontractListInput,
  type ProjectSubcontractListResult,
  type ProjectSubcontractMutateResult,
  type ProjectSubcontractStatusContract,
  type ProjectSubcontractSummaryInput,
  type ProjectSubcontractSummaryResult,
  type ProjectSubcontractUpdateInput,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { parseMoneyInput } from './money-input.ts';

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_SUBCONTRACT_AMOUNT_MAX);
const RETENTION_MAX_DEC = new Decimal(PROJECT_SUBCONTRACT_RETENTION_PERCENT_MAX);

const DECIMAL_CANONICAL_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
const RETENTION_PERCENT_INPUT_RE = /^\d{1,2}(?:\.\d{1,2})?$/;

export const PROJECT_SUBCONTRACT_DEFAULT_LIMIT = 50;

// ---------------------------------------------------------------------------
// Currency Scale & Decimal.js Financial Math
// ---------------------------------------------------------------------------

export function subcontractCurrencyScale(currency: ProjectSubcontractCurrencyContract): 0 | 2 {
  return currency === 'VND' ? 0 : 2;
}

export function resolveSubcontractProjectCurrency(
  projectCurrency: ProjectBudgetCurrency | null | undefined,
): ProjectSubcontractCurrencyContract | null {
  if (projectCurrency === 'USD') return 'USD';
  if (projectCurrency === 'VND' || projectCurrency === null || projectCurrency === undefined) {
    return 'VND';
  }
  return null;
}

export function formatDecimal2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

/**
 * Parses and normalizes a non-negative decimal money input matching server rules:
 * runs typed text through `parseMoneyInput` first (so Vietnamese-grouped "500.000", "5.000.000"
 * and English-grouped "5,000,000" parse as millions/thousands rather than decimals), then
 * rounds VND HALF_UP to 0dp and USD HALF_UP to 2dp, capped at PROJECT_SUBCONTRACT_AMOUNT_MAX.
 */
export function parseSubcontractMoneyInput(
  raw: string,
  options: {
    allowZero: boolean;
    currency: ProjectSubcontractCurrencyContract;
  },
): InstanceType<typeof Decimal> | null {
  const canonical = parseMoneyInput(raw.trim());
  if (canonical === null || !DECIMAL_CANONICAL_RE.test(canonical)) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(canonical);
  } catch {
    return null;
  }
  if (!parsed.isFinite()) return null;
  const scale = subcontractCurrencyScale(options.currency);
  const rounded = parsed.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (rounded.greaterThan(AMOUNT_MAX_DEC)) return null;
  if (options.allowZero ? rounded.isNegative() : rounded.lessThanOrEqualTo(ZERO)) return null;
  return rounded;
}

export function normalizeSubcontractMoneyInput(
  raw: string,
  options: {
    allowZero: boolean;
    currency: ProjectSubcontractCurrencyContract;
  },
): string | null {
  const dec = parseSubcontractMoneyInput(raw, options);
  if (dec === null) return null;
  return formatDecimal2(dec);
}

export function parseSubcontractRetentionPercent(raw: string): InstanceType<typeof Decimal> | null {
  const trimmed = raw.trim();
  if (!RETENTION_PERCENT_INPUT_RE.test(trimmed)) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(trimmed);
  } catch {
    return null;
  }
  if (!parsed.isFinite() || parsed.isNegative() || parsed.greaterThan(RETENTION_MAX_DEC)) {
    return null;
  }
  return parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export function normalizeSubcontractRetentionPercent(raw: string): string | null {
  const dec = parseSubcontractRetentionPercent(raw);
  if (dec === null) return null;
  return formatDecimal2(dec);
}

export type SubcontractCertPreviewError =
  | 'invalidClaimed'
  | 'invalidCertified'
  | 'certifiedExceedsClaimed'
  | 'invalidRetention'
  | 'retentionExceedsCertified';

export type SubcontractCertPreviewResult =
  | {
      ok: true;
      claimedAmount: string;
      certifiedAmount: string;
      retentionHeld: string;
      netPayable: string;
      isZeroNetPayable: boolean;
      isManualRetention: boolean;
    }
  | {
      ok: false;
      reason: SubcontractCertPreviewError;
    };

/**
 * Mirrors server `computeSubcontractCertAmounts` using exact decimal.js arithmetic.
 */
export function computeSubcontractCertPreview(params: {
  claimedAmount: string;
  certifiedAmount?: string | undefined;
  retentionPercent: string;
  explicitRetentionHeld?: string | undefined;
  currency: ProjectSubcontractCurrencyContract;
  allowZeroCertified?: boolean | undefined;
}): SubcontractCertPreviewResult {
  const claimedDec = parseSubcontractMoneyInput(params.claimedAmount, {
    allowZero: false,
    currency: params.currency,
  });
  if (claimedDec === null) {
    return { ok: false, reason: 'invalidClaimed' };
  }

  const certifiedRaw = (params.certifiedAmount ?? '').trim();
  const certifiedDec =
    certifiedRaw === ''
      ? claimedDec
      : parseSubcontractMoneyInput(certifiedRaw, {
          allowZero: params.allowZeroCertified ?? true,
          currency: params.currency,
        });
  if (certifiedDec === null) {
    return { ok: false, reason: 'invalidCertified' };
  }
  if (certifiedDec.greaterThan(claimedDec)) {
    return { ok: false, reason: 'certifiedExceedsClaimed' };
  }

  const scale = subcontractCurrencyScale(params.currency);
  const explicitRetRaw = (params.explicitRetentionHeld ?? '').trim();
  let retentionDec: InstanceType<typeof Decimal>;
  let isManualRetention = false;

  if (explicitRetRaw !== '') {
    const parsedRet = parseSubcontractMoneyInput(explicitRetRaw, {
      allowZero: true,
      currency: params.currency,
    });
    if (parsedRet === null) {
      return { ok: false, reason: 'invalidRetention' };
    }
    retentionDec = parsedRet;
    isManualRetention = true;
  } else {
    const pctDec = parseSubcontractRetentionPercent(params.retentionPercent);
    if (pctDec === null) {
      return { ok: false, reason: 'invalidRetention' };
    }
    retentionDec = certifiedDec.mul(pctDec).div(HUNDRED).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  }

  if (retentionDec.greaterThan(certifiedDec)) {
    return { ok: false, reason: 'retentionExceedsCertified' };
  }

  const netPayableDec = certifiedDec.minus(retentionDec).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  return {
    ok: true,
    claimedAmount: formatDecimal2(claimedDec),
    certifiedAmount: formatDecimal2(certifiedDec),
    retentionHeld: formatDecimal2(retentionDec),
    netPayable: formatDecimal2(netPayableDec),
    isZeroNetPayable: netPayableDec.lessThanOrEqualTo(ZERO),
    isManualRetention,
  };
}

export interface SubcontractOverContractProjection {
  previousCumulative: string;
  projectedCumulative: string;
  contractAmount: string;
  overAmount: string;
  remainingAfterApproval: string;
  projectedPercent: string;
  isOverContract: boolean;
}

export function computeOverContractProjection(params: {
  contractAmount: string;
  cumulativeCertified: string;
  certCertifiedAmount: string;
  currency: ProjectSubcontractCurrencyContract;
}): SubcontractOverContractProjection {
  const scale = subcontractCurrencyScale(params.currency);
  const contractDec = money(params.contractAmount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const prevDec = money(params.cumulativeCertified).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const certDec = money(params.certCertifiedAmount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  const projectedDec = prevDec.plus(certDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const isOverContract = projectedDec.greaterThan(contractDec);
  const overDec = isOverContract ? projectedDec.minus(contractDec) : ZERO;
  const remainingDec = contractDec.minus(projectedDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const pctDec = contractDec.greaterThan(ZERO)
    ? projectedDec.mul(HUNDRED).div(contractDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    : ZERO;

  return {
    previousCumulative: formatDecimal2(prevDec),
    projectedCumulative: formatDecimal2(projectedDec),
    contractAmount: formatDecimal2(contractDec),
    overAmount: formatDecimal2(overDec),
    remainingAfterApproval: formatDecimal2(remainingDec),
    projectedPercent: formatDecimal2(pctDec),
    isOverContract,
  };
}

export function subcontractProgressBarPct(certifiedPercent: string): string {
  try {
    const dec = money(certifiedPercent);
    if (dec.lessThanOrEqualTo(ZERO)) return '0';
    if (dec.greaterThanOrEqualTo(HUNDRED)) return '100';
    return dec.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  } catch {
    return '0';
  }
}

export function isSubcontractRemainingNegative(remainingBalance: string): boolean {
  try {
    return money(remainingBalance).isNegative();
  } catch {
    return false;
  }
}

export function formatSubcontractAmount(
  value: string | null | undefined,
  currency: ProjectSubcontractCurrencyContract,
  formatMoneyFn: (val: string | null | undefined, cur?: string) => string,
): string {
  if (value === null || value === undefined || value === '') return '';
  try {
    const scale = subcontractCurrencyScale(currency);
    const normalized = money(value).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const displayDecimal = normalized.isZero()
      ? scale === 0
        ? '0'
        : '0.00'
      : normalized.toFixed(scale);
    return formatMoneyFn(displayDecimal, currency);
  } catch {
    return formatMoneyFn(value, currency);
  }
}

export function toInputAmountString(
  value: string,
  currency: ProjectSubcontractCurrencyContract,
): string {
  try {
    const scale = subcontractCurrencyScale(currency);
    const dec = money(value).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    return dec.isZero() ? (scale === 0 ? '0' : '0.00') : dec.toFixed(scale);
  } catch {
    return value;
  }
}

// ---------------------------------------------------------------------------
// Badge Variants, Permissions & Error Helpers
// ---------------------------------------------------------------------------

export function subcontractStatusBadgeVariant(
  status: ProjectSubcontractStatusContract,
): 'outline' | 'brand' | 'success' | 'destructive' {
  if (status === 'active') return 'brand';
  if (status === 'completed') return 'success';
  if (status === 'terminated') return 'destructive';
  return 'outline';
}

export function subcontractCertStatusBadgeVariant(
  status: ProjectSubcontractCertStatusContract,
): 'outline' | 'warning' | 'success' | 'destructive' {
  if (status === 'submitted') return 'warning';
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'destructive';
  return 'outline';
}

export function canAccessSubcontractsTab(canManage: boolean): boolean {
  return canManage === true;
}

export function canMutateSubcontracts(canManage: boolean, projectStatus: ProjectStatus): boolean {
  return canManage === true && projectStatus !== 'archived';
}

export function canCreateCertForSubcontract(
  subcontract: Pick<ProjectSubcontractItem, 'status'>,
  canMutate: boolean,
): boolean {
  return canMutate && (subcontract.status === 'active' || subcontract.status === 'completed');
}

export function canEditSubcontractCert(
  cert: Pick<ProjectSubcontractCertItem, 'status'>,
  canMutate: boolean,
): boolean {
  return canMutate && (cert.status === 'draft' || cert.status === 'submitted');
}

export function canApproveSubcontractCert(
  cert: Pick<ProjectSubcontractCertItem, 'status' | 'expenseId'>,
  subcontract: Pick<ProjectSubcontractItem, 'status'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (cert.status === 'draft' || cert.status === 'submitted') &&
    cert.expenseId === null &&
    (subcontract.status === 'active' || subcontract.status === 'completed')
  );
}

export function canRejectSubcontractCert(
  cert: Pick<ProjectSubcontractCertItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (cert.status === 'draft' || cert.status === 'submitted') &&
    cert.expenseId === null
  );
}

export function canDeleteSubcontractCert(
  cert: Pick<ProjectSubcontractCertItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return canMutate && cert.status !== 'approved' && cert.expenseId === null;
}

export function canDeleteSubcontractPackage(
  subcontract: Pick<ProjectSubcontractItem, 'approvedCertCount'>,
  canMutate: boolean,
): boolean {
  return canMutate && subcontract.approvedCertCount === 0;
}

export function extractSubcontractErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isSubcontractStaleError(err: unknown): boolean {
  const code = extractSubcontractErrorCode(err);
  return code === 'PROJECT_SUBCONTRACT_STALE' || code === 'PROJECT_SUBCONTRACT_CERT_STALE';
}

// ---------------------------------------------------------------------------
// Request-Generation Fence Utility
// Prevents stale responses from overwriting active project/filter/pagination state.
// ---------------------------------------------------------------------------

export interface RequestFence {
  next: () => number;
  isCurrent: (token: number) => boolean;
  invalidate: () => void;
  current: () => number;
}

export function createRequestFence(): RequestFence {
  let generation = 0;
  return {
    next: () => {
      generation += 1;
      return generation;
    },
    isCurrent: (token: number) => token === generation,
    invalidate: () => {
      generation += 1;
    },
    current: () => generation,
  };
}

// ---------------------------------------------------------------------------
// Typed oRPC Wrappers for all 10 projects.subcontracts.* endpoints
// ---------------------------------------------------------------------------

export interface ProjectSubcontractsRpcClient {
  list: (input: ProjectSubcontractListInput) => Promise<ProjectSubcontractListResult>;
  get: (input: ProjectSubcontractGetInput) => Promise<ProjectSubcontractDetail>;
  summary: (input: ProjectSubcontractSummaryInput) => Promise<ProjectSubcontractSummaryResult>;
  create: (
    input: ProjectSubcontractCreateInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractMutateResult>;
  update: (
    input: ProjectSubcontractUpdateInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractMutateResult>;
  delete: (
    input: ProjectSubcontractDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractDeleteResult>;
  createCert: (
    input: ProjectSubcontractCertCreateInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractCertMutateResult>;
  updateCert: (
    input: ProjectSubcontractCertUpdateInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractCertMutateResult>;
  decideCert: (
    input: ProjectSubcontractCertDecideInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractCertDecideResult>;
  deleteCert: (
    input: ProjectSubcontractCertDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectSubcontractCertDeleteResult>;
}

async function resolveSubcontractsRpc(
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractsRpcClient> {
  if (rpc) return rpc;
  const mod = await import('./api.ts');
  return mod.client.projects.subcontracts as unknown as ProjectSubcontractsRpcClient;
}

export async function listProjectSubcontracts(
  input: ProjectSubcontractListInput,
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractListResult> {
  return (await resolveSubcontractsRpc(rpc)).list(input);
}

export async function getProjectSubcontract(
  input: ProjectSubcontractGetInput,
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractDetail> {
  return (await resolveSubcontractsRpc(rpc)).get(input);
}

export async function getProjectSubcontractSummary(
  input: ProjectSubcontractSummaryInput,
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractSummaryResult> {
  return (await resolveSubcontractsRpc(rpc)).summary(input);
}

export async function createProjectSubcontract(
  input: ProjectSubcontractCreateInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractMutateResult> {
  return (await resolveSubcontractsRpc(rpc)).create({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectSubcontract(
  input: ProjectSubcontractUpdateInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractMutateResult> {
  return (await resolveSubcontractsRpc(rpc)).update({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectSubcontract(
  input: ProjectSubcontractDeleteInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractDeleteResult> {
  return (await resolveSubcontractsRpc(rpc)).delete({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function createProjectSubcontractCert(
  input: ProjectSubcontractCertCreateInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractCertMutateResult> {
  return (await resolveSubcontractsRpc(rpc)).createCert({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectSubcontractCert(
  input: ProjectSubcontractCertUpdateInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractCertMutateResult> {
  return (await resolveSubcontractsRpc(rpc)).updateCert({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function decideProjectSubcontractCert(
  input: ProjectSubcontractCertDecideInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractCertDecideResult> {
  return (await resolveSubcontractsRpc(rpc)).decideCert({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectSubcontractCert(
  input: ProjectSubcontractCertDeleteInput & { idempotencyKey?: string },
  rpc?: ProjectSubcontractsRpcClient,
): Promise<ProjectSubcontractCertDeleteResult> {
  return (await resolveSubcontractsRpc(rpc)).deleteCert({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}
