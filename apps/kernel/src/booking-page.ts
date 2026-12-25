// The public side of the booking page (#1318, plan docs/plan/calendar.md §3.3): a visitor reads an event type's free
// slots, asks for one, and follows the request until the worker confirms or refuses it (crm.booking.confirm). The API's
// login runs the crm migration's definers on the control plane: the page gets free slots only, never the host's
// calendar; a request records a pending booking; the request token, returned once and stored as its SHA-256, is the
// only way to read that booking's status back.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN,
  BOOKING_MANAGE_TOKEN,
  BOOKING_ZNS_CONSENT_VERSION,
  DEFAULT_WORKING_HOURS,
  GROUP_SESSION_DEPOSIT_PAYMENT_CODE_PATTERN,
  freeSlots,
  isTimeZone,
  mergePublicUtm,
  sanitizePublicPaymentCollection,
  sanitizePublicUtmPayload,
  serializePublicUtmGuc,
  teamSlots,
  zBookingManage,
  zBookingManageAsk,
  zBookingRequest,
  zBookingStatus,
  zPublicBookingDeposit,
  zPublicBookingDepositVietQr,
  zPublicGroupSession,
  zPublicGroupSessionCancelInput,
  zPublicGroupSessionCancelResult,
  zPublicGroupSessionDeposit,
  zPublicGroupSessionDepositVietQr,
  zPublicGroupSessionRegisterInput,
  zPublicGroupSessionRegisterResult,
  zPublicGroupSessionStatusInput,
  zPublicGroupSessionStatusResult,
  zPublicVerifiedTestimonial,
  zonedDate,
  type BookingManage,
  type BookingPage,
  type BookingStatus,
  type EventTypeAssignment,
  type PublicBookingDeposit,
  type PublicBookingDepositVietQr,
  type PublicGroupSession,
  type PublicGroupSessionCancelResult,
  type PublicGroupSessionDeposit,
  type PublicGroupSessionDepositVietQr,
  type PublicGroupSessionRegisterResult,
  type PublicGroupSessionStatusResult,
  type PublicUtmFields,
  type PublicVerifiedTestimonial,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { money, vietQrForBank } from '@ludy/l10n-vn';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { verifyDealBookingToken, type DealBookingKeyBroker } from './deal-booking-token.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';

export const BOOKING_VIEWS_PER_MINUTE = 60;
export const BOOKING_REQUESTS_PER_MINUTE = 5;
// The polls of one visitor's page while the worker decides: about one a second.
export const BOOKING_POLLS_PER_MINUTE = 90;
// What one page read covers at most.
export const BOOKING_RANGE_MAX_DAYS = 31;

const DAY_MS = 86_400_000;
const zSlug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(60);
const zToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const zRange = z
  .strictObject({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })
  .refine((r) => Date.parse(r.to) > Date.parse(r.from) && Date.parse(r.to) - Date.parse(r.from) <= BOOKING_RANGE_MAX_DAYS * DAY_MS);
// No NUL: PostgreSQL text cannot hold it.
const noNul = (s: string) => !s.includes('\u0000');
const zRequest = zBookingRequest.refine((r) => noNul(r.name) && noNul(r.note ?? '') && noNul(r.phone ?? '') && isTimeZone(r.timeZone), 'invalid text');
const zGroupSessionRegister = zPublicGroupSessionRegisterInput.refine(
  (r) => noNul(r.name) && noNul(r.note ?? '') && noNul(r.phone ?? ''),
  'invalid text',
);

interface PageRow {
  orgName: string;
  znsAvailable?: boolean;
  eventType: {
    slug: string;
    title: string;
    description: string | null;
    durationMin: number;
    bufferBeforeMin: number;
    bufferAfterMin: number;
    minNoticeMin: number;
    horizonDays: number;
    dailyLimit: number | null;
    locationKind: BookingPage['eventType']['locationKind'];
    maxAttendees?: number;
    waitlistEnabled?: boolean;
    depositRequired?: boolean;
    depositAmount?: string | null;
    depositCurrency?: string | null;
    depositHoldMinutes?: number;
  };
  assignment: EventTypeAssignment;
  // Each host who may still host, lead first (#1373): their weekly hours and busy times, never who they are.
  hosts: { hours: HoursRow[]; busy: [string, string][] }[];
  booked: string[];
  sessions?: unknown[];
  testimonials?: unknown[];
}
type HoursRow = { weekday: number; start: number; end: number; timeZone: string };

const hoursOf = (rows: HoursRow[]): WorkingHours => {
  const first = rows[0];
  return first ? { timeZone: first.timeZone, windows: rows.map((h) => ({ weekday: h.weekday, start: h.start, end: h.end })) } : DEFAULT_WORKING_HOURS;
};

const invalid = () => new DomainError('VALIDATION', 422, 'Dữ liệu không hợp lệ');

function slugs(org: string, type: string): { org: string; type: string } {
  const o = zSlug.safeParse(org);
  const t = zSlug.safeParse(type);
  if (!o.success || !t.success) throw new DomainError('BOOKING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đặt lịch này');
  return { org: o.data, type: t.data };
}

/** The event type's page with its free slots between from and to, or null when no active type has these slugs. */
export async function bookingView(runtime: Runtime, org: string, type: string, range: unknown, now = Date.now()): Promise<BookingPage | null> {
  const s = slugs(org, type);
  const parsed = zRange.safeParse(range);
  if (!parsed.success) throw invalid();
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`))) return null;
  const from = new Date(parsed.data.from);
  const to = new Date(parsed.data.to);
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: PageRow | null }>`SELECT ludy_crm.booking_page(${s.org}, ${s.type}, ${from}, ${to}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!row) return null;
  const t = row.eventType;
  // Each host's free slots (the type's daily limit counted per local day of that host), then the team's: one host free
  // for a round-robin type, every host for a collective one.
  const perHost = row.hosts.map((host) => {
    const hours = hoursOf(host.hours);
    const bookedPerDay = new Map<string, number>();
    for (const at of row.booked) {
      const day = zonedDate(hours.timeZone, Date.parse(at));
      bookedPerDay.set(day, (bookedPerDay.get(day) ?? 0) + 1);
    }
    return freeSlots({
      hours,
      busy: host.busy.map(([start, end]) => ({ start: Date.parse(start), end: Date.parse(end) })),
      skipVietnamHolidays: true,
      rules: {
        durationMin: t.durationMin,
        bufferBeforeMin: t.bufferBeforeMin,
        bufferAfterMin: t.bufferAfterMin,
        minNoticeMin: t.minNoticeMin,
        horizonDays: t.horizonDays,
        dailyLimit: t.dailyLimit,
      },
      from: from.getTime(),
      to: to.getTime(),
      now,
      bookedPerDay,
    });
  });
  const slots = teamSlots(row.assignment === 'collective' ? 'all' : 'any', perHost);
  const testimonials: PublicVerifiedTestimonial[] = [];
  if (Array.isArray(row.testimonials)) {
    for (const entry of row.testimonials) {
      const parsed = zPublicVerifiedTestimonial.safeParse(entry);
      if (parsed.success) testimonials.push(parsed.data);
    }
  }
  const sessions: PublicGroupSession[] = [];
  if (Array.isArray(row.sessions)) {
    for (const entry of row.sessions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const parsedSession = zPublicGroupSession.safeParse({
        ...obj,
        startsAt: iso(obj.startsAt),
        endsAt: iso(obj.endsAt),
      });
      if (parsedSession.success) sessions.push(parsedSession.data);
    }
  }
  const isGroupType = (t.maxAttendees ?? 1) > 1;
  return {
    orgName: row.orgName,
    znsAvailable: row.znsAvailable ?? true,
    eventType: {
      slug: t.slug,
      title: t.title,
      description: t.description,
      durationMin: t.durationMin,
      locationKind: t.locationKind,
      ...(t.maxAttendees !== undefined
        ? {
            maxAttendees: t.maxAttendees,
            waitlistEnabled: t.waitlistEnabled ?? false,
          }
        : {}),
      ...(t.depositRequired !== undefined
        ? {
            depositRequired: t.depositRequired,
            depositAmount: t.depositRequired ? (t.depositAmount ?? null) : null,
            depositCurrency: t.depositRequired ? ((t.depositCurrency ?? 'VND') as 'VND') : null,
            depositHoldMinutes: t.depositHoldMinutes ?? 30,
          }
        : {}),
    },
    slots: isGroupType ? [] : slots.map((x) => ({ start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString() })),
    ...(isGroupType ? { sessions } : {}),
    testimonials,
  };
}

const sha256 = (token: string) => createHash('sha256').update(token).digest();

export interface BookingRequestOptions {
  readonly broker?: DealBookingKeyBroker | null;
  readonly nowSeconds?: number;
  readonly fallbackUtm?: PublicUtmFields | null;
}

/**
 * Records a visitor's request for a slot and returns the token that reads its status back, or null when no active type
 * has these slugs. The worker decides it; a time outside the notice or the horizon is refused here at once.
 */
export async function bookingRequest(runtime: Runtime, org: string, type: string, body: unknown, options?: BookingRequestOptions): Promise<{ token: string } | null> {
  const s = slugs(org, type);
  const parsed = zRequest.safeParse(body);
  if (!parsed.success) throw invalid();
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`))) return null;
  const r = parsed.data;
  const token = randomBytes(32).toString('base64url');
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const mergedUtm = mergePublicUtm(sanitizePublicUtmPayload(r), options?.fallbackUtm ?? sanitizePublicUtmPayload(null));
  const utmGuc = serializePublicUtmGuc(mergedUtm);
  // Signed deal booking links (#8250): verify the HMAC and time bounds before passing claims to SQL, where
  // booking_request_signed_deal checks (org_id, event_type_id, deal_id, deal.party_id) against live canonical rows.
  // Any invalid, tampered, expired, or unkeyed token fails closed (no deal attached, party stays unverified) while
  // preserving the visitor's booking UX. Legacy unsigned ?deal=<uuid> requests continue through booking_request_deal /
  // booking_request_zns without deal_vouched_party_id so crm.booking.confirm downgrades them to party_unverified = true.
  const verifiedDeal = r.dealToken !== undefined ? verifyDealBookingToken(r.dealToken, options?.broker, nowSeconds) : null;
  const id = await runtime.orgless(async (db) => {
    try {
      const hasZnsConsent = r.znsConsent === true && r.znsConsentVersion === BOOKING_ZNS_CONSENT_VERSION && Boolean(r.phone?.trim());
      const znsVersion = hasZnsConsent ? (r.znsConsentVersion ?? null) : null;
      const { rows } =
        verifiedDeal !== null
          ? await sql<{ id: string | null }>`
              WITH _cfg AS MATERIALIZED (
                SELECT pg_catalog.set_config('ludy.public_utm', ${utmGuc}, true) AS _v
              )
              SELECT ludy_crm.booking_request_signed_deal(${s.org}, ${s.type}, ${new Date(r.startsAt)}, ${r.name}, ${r.email}, ${r.phone ?? null}, ${r.note ?? null}, ${r.timeZone}, ${sha256(token)}, ${verifiedDeal.orgId}::uuid, ${verifiedDeal.eventTypeId}::uuid, ${verifiedDeal.dealId}::uuid, ${verifiedDeal.partyId}::uuid, ${znsVersion}) AS id
              FROM _cfg`.execute(db)
          : hasZnsConsent
            ? await sql<{ id: string | null }>`
                WITH _cfg AS MATERIALIZED (
                  SELECT pg_catalog.set_config('ludy.public_utm', ${utmGuc}, true) AS _v
                )
                SELECT ludy_crm.booking_request_zns(${s.org}, ${s.type}, ${new Date(r.startsAt)}, ${r.name}, ${r.email}, ${r.phone ?? null}, ${r.note ?? null}, ${r.timeZone}, ${sha256(token)}, ${r.dealToken === undefined ? (r.dealId ?? null) : null}::uuid, ${znsVersion}) AS id
                FROM _cfg`.execute(db)
            : r.dealToken !== undefined || r.dealId === undefined
              ? await sql<{ id: string | null }>`
                  WITH _cfg AS MATERIALIZED (
                    SELECT pg_catalog.set_config('ludy.public_utm', ${utmGuc}, true) AS _v
                  )
                  SELECT ludy_crm.booking_request(${s.org}, ${s.type}, ${new Date(r.startsAt)}, ${r.name}, ${r.email}, ${r.phone ?? null}, ${r.note ?? null}, ${r.timeZone}, ${sha256(token)}) AS id
                  FROM _cfg`.execute(db)
              : await sql<{ id: string | null }>`
                  WITH _cfg AS MATERIALIZED (
                    SELECT pg_catalog.set_config('ludy.public_utm', ${utmGuc}, true) AS _v
                  )
                  SELECT ludy_crm.booking_request_deal(${s.org}, ${s.type}, ${new Date(r.startsAt)}, ${r.name}, ${r.email}, ${r.phone ?? null}, ${r.note ?? null}, ${r.timeZone}, ${sha256(token)}, ${r.dealId}::uuid) AS id
                  FROM _cfg`.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') throw invalid();
      if (code === '55000') throw new DomainError('BOOKING_TIME_UNAVAILABLE', 409, 'Khung giờ này không còn nhận đặt lịch');
      if (code === '54000') throw new DomainError('RATE_LIMITED', 429, 'Loại lịch hẹn này đang nhận quá nhiều yêu cầu, hãy thử lại sau');
      throw error;
    }
  });
  return id ? { token } : null;
}

/** Fail-closed sanitizer for booking deposit VietQR & payment collection returned by public booking definers (#12388).
 * Strictly withholds VietQR, bankNote, and pending paymentCollection whenever the hold is paid, proposed, expired,
 * cancelled, partially collected, or Finance is not entitled/installed. */
export function sanitizePublicBookingDeposit(
  raw: unknown,
  bookingStatus: string,
  financeEntitled: boolean,
  nowMs = Date.now(),
): PublicBookingDeposit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = typeof obj.status === 'string' ? obj.status : 'none';
  if (status === 'none') return null;
  const amount = typeof obj.amount === 'string' && /^\d{1,16}(\.\d{1,4})?$/.test(obj.amount.trim()) ? obj.amount.trim() : null;
  const currency = typeof obj.currency === 'string' ? obj.currency.trim().toUpperCase() : null;
  const paymentCode =
    typeof obj.paymentCode === 'string' && BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN.test(obj.paymentCode.trim().toUpperCase())
      ? obj.paymentCode.trim().toUpperCase()
      : null;
  const expiresAt = typeof obj.expiresAt === 'string' && obj.expiresAt.length > 0 && obj.expiresAt.length <= 64 ? obj.expiresAt : null;
  const paidAt = typeof obj.paidAt === 'string' && obj.paidAt.length > 0 && obj.paidAt.length <= 64 ? obj.paidAt : null;
  const hasPartialCollection = obj.hasPartialCollection === true;

  const isExpired = !expiresAt || Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= nowMs;
  const canShowPay = bookingStatus === 'awaiting_deposit' && status === 'pending' && !hasPartialCollection && !isExpired;
  const bankNote = canShowPay && typeof obj.bankNote === 'string' && obj.bankNote.trim().length > 0 ? obj.bankNote : null;

  let paymentCollection = financeEntitled ? sanitizePublicPaymentCollection(obj.paymentCollection) : null;
  if (paymentCollection && paymentCollection.status === 'pending' && !canShowPay) {
    paymentCollection = null;
  }

  let vietQr: PublicBookingDepositVietQr | null = null;
  if (currency === 'VND' && amount && paymentCode) {
    let normalizedAmount: string | null = null;
    try {
      const parsedAmount = money(amount);
      if (parsedAmount.greaterThan(0)) normalizedAmount = parsedAmount.toFixed(0);
    } catch {
      normalizedAmount = null;
    }
    if (normalizedAmount) {
      if (status === 'paid') {
        const parsedPaid = zPublicBookingDepositVietQr.safeParse({
          status: 'paid',
          transferCode: paymentCode,
          amount: normalizedAmount,
          currency: 'VND',
          bankCode: null,
          accountNumber: null,
          qrData: null,
          paidAt,
        });
        if (parsedPaid.success) vietQr = parsedPaid.data;
      } else if (canShowPay && financeEntitled && obj.vietQr && typeof obj.vietQr === 'object' && !Array.isArray(obj.vietQr)) {
        const qrObj = obj.vietQr as Record<string, unknown>;
        const rawCandidates: Array<{ bankCode: string; accountNumber: string }> = [];
        if (Array.isArray(qrObj.candidates)) {
          for (const entry of qrObj.candidates) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
            const item = entry as Record<string, unknown>;
            const bankCode = typeof item.bankCode === 'string' ? item.bankCode.trim().toUpperCase() : '';
            const accountNumber = typeof item.accountNumber === 'string' ? item.accountNumber.replace(/\s+/g, '') : '';
            if (bankCode && accountNumber) rawCandidates.push({ bankCode, accountNumber });
          }
        }
        for (const candidate of rawCandidates) {
          const qrData = vietQrForBank(candidate.bankCode, {
            accountNumber: candidate.accountNumber,
            amount: normalizedAmount,
            memo: paymentCode,
          });
          if (!qrData) continue;
          const parsedPending = zPublicBookingDepositVietQr.safeParse({
            status: 'pending',
            transferCode: paymentCode,
            amount: normalizedAmount,
            currency: 'VND',
            bankCode: candidate.bankCode,
            accountNumber: candidate.accountNumber,
            qrData,
            paidAt: null,
          });
          if (parsedPending.success) {
            vietQr = parsedPending.data;
            break;
          }
        }
      }
    }
  }

  const parsed = zPublicBookingDeposit.safeParse({
    status,
    amount,
    currency,
    paymentCode,
    expiresAt,
    paidAt,
    ...(hasPartialCollection ? { hasPartialCollection: true } : {}),
    bankNote,
    paymentCollection,
    vietQr,
  });
  return parsed.success ? parsed.data : null;
}

/** The status of the booking a request token names, or null when it names none of this page's. */
export async function bookingStatus(runtime: Runtime, org: string, type: string, body: unknown): Promise<BookingStatus | null> {
  const s = slugs(org, type);
  const parsed = z.strictObject({ token: zToken }).safeParse(body);
  if (!parsed.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`))) return null;
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ status: unknown }>`SELECT ludy_crm.booking_status(${s.org}, ${s.type}, ${sha256(parsed.data.token)}) AS status`.execute(db);
    return rows[0]?.status ?? null;
  });
  if (!row) return null;
  const rawObj = row as Record<string, unknown>;
  const bookingState = String(rawObj.status ?? '');
  let financeEntitled = false;
  if (rawObj.deposit !== undefined && runtime.installed('finance')) {
    const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`);
    if (orgId !== null) financeEntitled = await runtime.appEntitled(orgId, 'finance').catch(() => false);
  }
  const deposit = rawObj.deposit !== undefined ? sanitizePublicBookingDeposit(rawObj.deposit, bookingState, financeEntitled) : undefined;
  const status = zBookingStatus.parse({
    ...rawObj,
    startsAt: new Date(String(rawObj.startsAt)).toISOString(),
    endsAt: new Date(String(rawObj.endsAt)).toISOString(),
    ...(deposit !== undefined ? { deposit } : {}),
  });
  return status;
}

const iso = (value: unknown) => new Date(String(value)).toISOString();

/** The booking a manage token names on this page (#1319), or null when it names none. */
export async function bookingManageView(runtime: Runtime, org: string, type: string, body: unknown): Promise<BookingManage | null> {
  const s = slugs(org, type);
  const parsed = z.strictObject({ manage: z.string().regex(BOOKING_MANAGE_TOKEN) }).safeParse(body);
  if (!parsed.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_manage' }, `${s.org}/${s.type}/${parsed.data.manage}`))) return null;
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ view: Record<string, unknown> | null }>`SELECT ludy_crm.booking_manage_view(${s.org}, ${s.type}, ${parsed.data.manage}) AS view`.execute(db);
    return rows[0]?.view ?? null;
  });
  if (!row) return null;
  const bookingState = String(row.status ?? '');
  let financeEntitled = false;
  if (row.deposit !== undefined && runtime.installed('finance')) {
    const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'booking_manage' }, `${s.org}/${s.type}/${parsed.data.manage}`);
    if (orgId !== null) financeEntitled = await runtime.appEntitled(orgId, 'finance').catch(() => false);
  }
  const deposit = row.deposit !== undefined ? sanitizePublicBookingDeposit(row.deposit, bookingState, financeEntitled) : undefined;
  return zBookingManage.parse({
    ...row,
    startsAt: iso(row.startsAt),
    endsAt: iso(row.endsAt),
    ...(deposit !== undefined ? { deposit } : {}),
  });
}

/**
 * A visitor's ask from a manage link: cancel the booking, or move it to another time. Returns the ask's id, which the
 * page follows with bookingManageView, or null when the link names nothing here or no longer works.
 */
export async function bookingManageAsk(runtime: Runtime, org: string, type: string, body: unknown): Promise<{ requestId: string } | null> {
  const s = slugs(org, type);
  const parsed = zBookingManageAsk.safeParse(body);
  if (!parsed.success) throw invalid();
  const ask = parsed.data;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_manage' }, `${s.org}/${s.type}/${ask.manage}`))) return null;
  const startsAt = ask.action === 'move' ? new Date(ask.startsAt) : null;
  const id = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        SELECT ludy_crm.booking_manage_request(${s.org}, ${s.type}, ${ask.manage}, ${ask.action}, ${startsAt}) AS id`.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') throw invalid();
      if (code === '55000') throw new DomainError('BOOKING_TIME_UNAVAILABLE', 409, 'Khung giờ này không còn nhận đặt lịch');
      // Too many asks for this booking in the hour (#2172): the link keeps working, later.
      if (code === '54000') throw new DomainError('RATE_LIMITED', 429, 'Lịch hẹn này đã nhận quá nhiều yêu cầu thay đổi, hãy thử lại sau');
      throw error;
    }
  });
  return id ? { requestId: id } : null;
}

/** Fail-closed sanitizer for group session deposit & VietQR payload (#12628, Wave H2). */
export function sanitizePublicGroupSessionDeposit(
  raw: unknown,
  registrationStatus: string,
  sessionStatus: string,
  financeEntitled: boolean,
  nowMs = Date.now(),
): PublicGroupSessionDeposit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = typeof obj.status === 'string' ? obj.status : 'none';
  if (status === 'none') return null;
  const amount = typeof obj.amount === 'string' && /^\d{1,16}(\.\d{1,4})?$/.test(obj.amount.trim()) ? obj.amount.trim() : null;
  const currency = typeof obj.currency === 'string' ? obj.currency.trim().toUpperCase() : null;
  const paymentCode =
    typeof obj.paymentCode === 'string' && GROUP_SESSION_DEPOSIT_PAYMENT_CODE_PATTERN.test(obj.paymentCode.trim().toUpperCase())
      ? obj.paymentCode.trim().toUpperCase()
      : null;
  const expiresAt = typeof obj.expiresAt === 'string' && obj.expiresAt.length > 0 && obj.expiresAt.length <= 64 ? obj.expiresAt : null;
  const paidAt = typeof obj.paidAt === 'string' && obj.paidAt.length > 0 && obj.paidAt.length <= 64 ? obj.paidAt : null;
  const isExpired = expiresAt !== null && (Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= nowMs);

  const canShowPay =
    status === 'pending' &&
    !isExpired &&
    sessionStatus === 'scheduled' &&
    (registrationStatus === 'confirmed' || registrationStatus === 'checked_in');
  const bankNote = canShowPay && typeof obj.bankNote === 'string' && obj.bankNote.trim().length > 0 ? obj.bankNote : null;

  let vietQr: PublicGroupSessionDepositVietQr | null = null;
  if (currency === 'VND' && amount && paymentCode) {
    let normalizedAmount: string | null = null;
    try {
      const parsedAmount = money(amount);
      if (parsedAmount.greaterThan(0)) normalizedAmount = parsedAmount.toFixed(0);
    } catch {
      normalizedAmount = null;
    }
    if (normalizedAmount) {
      if (status === 'paid') {
        const parsedPaid = zPublicGroupSessionDepositVietQr.safeParse({
          status: 'paid',
          transferCode: paymentCode,
          amount: normalizedAmount,
          currency: 'VND',
          bankCode: null,
          accountNumber: null,
          qrData: null,
          paidAt,
        });
        if (parsedPaid.success) vietQr = parsedPaid.data;
      } else if (canShowPay && financeEntitled && obj.vietQr && typeof obj.vietQr === 'object' && !Array.isArray(obj.vietQr)) {
        const qrObj = obj.vietQr as Record<string, unknown>;
        const rawCandidates: Array<{ bankCode: string; accountNumber: string }> = [];
        if (Array.isArray(qrObj.candidates)) {
          for (const entry of qrObj.candidates) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
            const item = entry as Record<string, unknown>;
            const bankCode = typeof item.bankCode === 'string' ? item.bankCode.trim().toUpperCase() : '';
            const accountNumber = typeof item.accountNumber === 'string' ? item.accountNumber.replace(/\s+/g, '') : '';
            if (bankCode && accountNumber) rawCandidates.push({ bankCode, accountNumber });
          }
        }
        for (const candidate of rawCandidates) {
          const qrData = vietQrForBank(candidate.bankCode, {
            accountNumber: candidate.accountNumber,
            amount: normalizedAmount,
            memo: paymentCode,
          });
          if (!qrData) continue;
          const parsedPending = zPublicGroupSessionDepositVietQr.safeParse({
            status: 'pending',
            transferCode: paymentCode,
            amount: normalizedAmount,
            currency: 'VND',
            bankCode: candidate.bankCode,
            accountNumber: candidate.accountNumber,
            qrData,
            paidAt: null,
          });
          if (parsedPending.success) {
            vietQr = parsedPending.data;
            break;
          }
        }
      }
    }
  }

  const parsed = zPublicGroupSessionDeposit.safeParse({
    status,
    amount,
    currency,
    paymentCode,
    expiresAt,
    paidAt,
    bankNote,
    vietQr,
  });
  return parsed.success ? parsed.data : null;
}

/** Public capacity-safe registration into a scheduled group session (#12628, Wave H2). */
export async function groupSessionPublicRegister(
  runtime: Runtime,
  org: string,
  type: string,
  body: unknown,
): Promise<PublicGroupSessionRegisterResult | null> {
  const s = slugs(org, type);
  const parsed = zGroupSessionRegister.safeParse(body);
  if (!parsed.success) throw invalid();
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`))) return null;
  const r = parsed.data;
  const token = randomBytes(32).toString('base64url');
  const row = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ reg: Record<string, unknown> | null }>`
        SELECT ludy_crm.group_session_public_register(
          ${s.org},
          ${s.type},
          ${r.sessionId}::uuid,
          ${r.name},
          ${r.email},
          ${r.phone ?? null},
          ${r.note ?? null},
          ${sha256(token)}
        ) AS reg
      `.execute(db);
      return rows[0]?.reg ?? null;
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      const code = err?.code;
      const message = err?.message ?? '';
      if (code === '22023') throw invalid();
      if (code === '23505') {
        throw new DomainError('GROUP_SESSION_ALREADY_REGISTERED', 409, 'Email này đã đăng ký buổi học này rồi');
      }
      if (code === '54000') {
        throw new DomainError('RATE_LIMITED', 429, 'Buổi học này đang nhận quá nhiều yêu cầu, hãy thử lại sau');
      }
      if (code === '55000') {
        if (message.includes('GROUP_SESSION_FULL')) {
          throw new DomainError('GROUP_SESSION_FULL', 409, 'Buổi học này đã đủ số lượng người tham dự');
        }
        throw new DomainError('GROUP_SESSION_CLOSED', 409, 'Buổi học này đã đóng nhận đăng ký');
      }
      throw error;
    }
  });
  if (!row) return null;
  let financeEntitled = false;
  if (row.deposit && runtime.installed('finance')) {
    const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`);
    if (orgId !== null) financeEntitled = await runtime.appEntitled(orgId, 'finance').catch(() => false);
  }
  const regStatus = String(row.status ?? '');
  const deposit = sanitizePublicGroupSessionDeposit(row.deposit, regStatus, 'scheduled', financeEntitled);
  return zPublicGroupSessionRegisterResult.parse({
    token,
    registrationId: row.registrationId,
    sessionId: row.sessionId,
    title: row.title,
    startsAt: iso(row.startsAt),
    endsAt: iso(row.endsAt),
    locationKind: row.locationKind,
    locationText: row.locationText ?? null,
    status: row.status,
    waitlistPosition: row.waitlistPosition ?? null,
    maxAttendees: row.maxAttendees,
    confirmedCount: row.confirmedCount,
    remainingSeats: row.remainingSeats,
    deposit,
  });
}

/** Public self-service status check for a group session registration token (zero other-attendee PII). */
export async function groupSessionPublicStatus(
  runtime: Runtime,
  org: string,
  type: string,
  body: unknown,
): Promise<PublicGroupSessionStatusResult | null> {
  const s = slugs(org, type);
  const parsed = zPublicGroupSessionStatusInput.safeParse(body);
  if (!parsed.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`))) return null;
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ status: Record<string, unknown> | null }>`
      SELECT ludy_crm.group_session_public_status(${s.org}, ${s.type}, ${sha256(parsed.data.sessionToken)}) AS status
    `.execute(db);
    return rows[0]?.status ?? null;
  });
  if (!row) return null;
  let financeEntitled = false;
  if (row.deposit && runtime.installed('finance')) {
    const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`);
    if (orgId !== null) financeEntitled = await runtime.appEntitled(orgId, 'finance').catch(() => false);
  }
  const regStatus = String(row.status ?? '');
  const sessionStatus = String(row.sessionStatus ?? '');
  const deposit = sanitizePublicGroupSessionDeposit(row.deposit, regStatus, sessionStatus, financeEntitled);
  return zPublicGroupSessionStatusResult.parse({
    sessionId: row.sessionId,
    title: row.title,
    startsAt: iso(row.startsAt),
    endsAt: iso(row.endsAt),
    locationKind: row.locationKind,
    locationText: row.locationText ?? null,
    sessionStatus: row.sessionStatus,
    status: row.status,
    waitlistPosition: row.waitlistPosition ?? null,
    checkedInAt: row.checkedInAt ? iso(row.checkedInAt) : null,
    cancelledAt: row.cancelledAt ? iso(row.cancelledAt) : null,
    maxAttendees: row.maxAttendees,
    confirmedCount: row.confirmedCount,
    remainingSeats: row.remainingSeats,
    deposit,
  });
}

/** Public self-service cancellation for a group session registration token. */
export async function groupSessionPublicCancel(
  runtime: Runtime,
  org: string,
  type: string,
  body: unknown,
): Promise<PublicGroupSessionCancelResult | null> {
  const s = slugs(org, type);
  const parsed = zPublicGroupSessionCancelInput.safeParse(body);
  if (!parsed.success) throw invalid();
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, `${s.org}/${s.type}`))) return null;
  const row = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ cancelled: Record<string, unknown> | null }>`
        SELECT ludy_crm.group_session_public_cancel(${s.org}, ${s.type}, ${sha256(parsed.data.sessionToken)}) AS cancelled
      `.execute(db);
      return rows[0]?.cancelled ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '55000') {
        throw new DomainError('GROUP_SESSION_CLOSED', 409, 'Buổi học đã bắt đầu hoặc đóng nên không thể tự hủy đăng ký');
      }
      throw error;
    }
  });
  if (!row) return null;
  return zPublicGroupSessionCancelResult.parse({
    sessionId: row.sessionId,
    status: row.status,
    cancelledAt: row.cancelledAt ? iso(row.cancelledAt) : null,
    maxAttendees: row.maxAttendees,
    confirmedCount: row.confirmedCount,
    remainingSeats: row.remainingSeats,
  });
}
