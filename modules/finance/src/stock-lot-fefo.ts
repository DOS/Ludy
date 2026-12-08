// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic FEFO (First Expired, First Out) allocator and expiry date helper (#7042, Refs #2525, #2499; Build 14d).
// Uses decimal.js (via @ludy/l10n-vn money()) for all quantities; zero JS number arithmetic for stock amounts.
import { money } from '@ludy/l10n-vn';
import type { StockLotFefoAllocation, StockLotFefoExpired } from '@ludy/kernel-contract';
import { plainQuantity } from './domain/stock.ts';

export interface FefoCandidateLot {
  lotId: string;
  lotCode: string;
  expiryDate: string | null;
  createdAt: string;
  onHand: string;
}

export interface FefoPlanInput {
  requested: string;
  asOfDate: string;
  includeExpired?: boolean;
  lots: readonly FefoCandidateLot[];
}

export interface FefoPlanResult {
  requested: string;
  allocations: StockLotFefoAllocation[];
  shortfall: string;
  expiredLots: StockLotFefoExpired[];
}

const MS_PER_DAY = 86_400_000;

export function daysBetweenIsoDates(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((toMs - fromMs) / MS_PER_DAY);
}

export function addDaysIsoDate(baseIso: string, days: number): string {
  const ms = Date.parse(`${baseIso}T00:00:00Z`) + days * MS_PER_DAY;
  return new Date(ms).toISOString().slice(0, 10);
}

function compareFefoLots(a: FefoCandidateLot, b: FefoCandidateLot): number {
  if (a.expiryDate !== b.expiryDate) {
    if (a.expiryDate === null) return 1;
    if (b.expiryDate === null) return -1;
    return a.expiryDate < b.expiryDate ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
}

export function planFefo(input: FefoPlanInput): FefoPlanResult {
  const requested = plainQuantity(input.requested);
  const includeExpired = input.includeExpired === true;

  const positiveLots = input.lots
    .filter((lot) => money(lot.onHand).greaterThan(0))
    .slice()
    .sort(compareFefoLots);

  const expiredLots: StockLotFefoExpired[] = [];
  const eligibleLots: Array<FefoCandidateLot & { expired: boolean }> = [];

  for (const lot of positiveLots) {
    const isExpired = lot.expiryDate !== null && lot.expiryDate < input.asOfDate;
    if (isExpired && lot.expiryDate !== null) {
      expiredLots.push({
        lotId: lot.lotId,
        lotCode: lot.lotCode,
        expiryDate: lot.expiryDate,
        available: plainQuantity(lot.onHand),
      });
    }
    if (!isExpired || includeExpired) {
      eligibleLots.push({ ...lot, expired: isExpired });
    }
  }

  let remaining = money(requested);
  const allocations: StockLotFefoAllocation[] = [];

  for (const lot of eligibleLots) {
    if (!remaining.greaterThan(0)) break;
    const avail = money(lot.onHand);
    const take = avail.lessThanOrEqualTo(remaining) ? avail : remaining;
    allocations.push({
      lotId: lot.lotId,
      lotCode: lot.lotCode,
      expiryDate: lot.expiryDate,
      available: plainQuantity(avail.toFixed()),
      allocated: plainQuantity(take.toFixed()),
      expired: lot.expired,
    });
    remaining = remaining.minus(take);
  }

  return {
    requested,
    allocations,
    shortfall: remaining.greaterThan(0) ? plainQuantity(remaining.toFixed()) : '0',
    expiredLots,
  };
}
