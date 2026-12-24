// The booking mails (#1319, template crm.booking): a booking confirmed, moved or cancelled, to the visitor and to the
// host, and the reminders to the visitor. A confirmation, a move and a cancel carry the booking as an .ics event (RFC
// 5545; one UID per booking, its revision as SEQUENCE, so a calendar app updates the event it already holds). Times are
// written in the recipient's zone.
//
// The merge data names the booking, never the visitor: the template reads the visitor's details and the manage token
// when it sends the mail (crm.booking.mail_data, as the worker), so an erased visitor is gone from queued mail too and
// the token never sits in the queue. The visitor's mails carry the link to cancel or move the booking; it stops working
// at the next cancel or move.
import { z } from 'zod';
import type { BookingMailData } from '@ludy/mod-crm';
import { escapeText, foldLine, icsTime } from './calendar-feed.ts';
import type { MailTemplate, MailTemplateInput } from './mail-queue.ts';

const zText = (max: number) => z.string().max(max);
const zPayload = z.object({
  kind: z.enum(['confirmed', 'moved', 'cancelled', 'reminder', 'rebook_invite', 'deposit_hold', 'deposit_remind']),
  recipient: z.enum(['visitor', 'host']),
  bookingId: z.uuid(),
  revision: z.number().int().min(0),
  org: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(63),
  orgName: zText(200),
  type: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(60),
  title: zText(200),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  timeZone: zText(64),
  locationKind: z.enum(['in_person', 'phone', 'video', 'google_meet']),
  location: zText(500).nullable(),
  note: zText(500).nullable().optional(),
  depositAmount: zText(32).nullable().optional(),
  depositCurrency: zText(8).nullable().optional(),
  depositPaymentCode: zText(32).nullable().optional(),
  depositExpiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
type Payload = z.infer<typeof zPayload>;
// The payload with the visitor's name, and the Google Meet, as the booking holds them when the mail is sent.
type Booking = Payload & { visitorName: string; meeting: BookingMailData['meeting'] };

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
const oneLine = (text: string) => text.replace(/[\r\n\t]+/g, ' ').trim();

const LOCATIONS: Record<Payload['locationKind'], string> = { in_person: 'Gặp trực tiếp', phone: 'Gọi điện', video: 'Họp trực tuyến', google_meet: 'Google Meet' };

// Where the meeting is, as the mail says it: for a Google Meet booking the join link when it is ready, else the type's fixed link (a Meet that could not be made, or
// is not made yet, leaves the booking valid), else only that it is online. A cancelled booking names no link.
export function bookingPlace(p: Pick<Payload, 'kind' | 'locationKind' | 'location'> & { meeting: BookingMailData['meeting'] }): { label: string; link: string | null } {
  // A booking whose Meet is ready has its link whatever kind the type has now: the host may have changed the type since, and the visitor's reminders and moves keep the link.
  if (p.kind !== 'cancelled' && p.kind !== 'rebook_invite' && p.kind !== 'deposit_hold' && p.kind !== 'deposit_remind' && p.meeting.state === 'ready' && p.meeting.url) return { label: LOCATIONS.google_meet, link: p.meeting.url };
  if (p.locationKind !== 'google_meet') return { label: LOCATIONS[p.locationKind], link: p.location };
  if (p.kind === 'cancelled' || p.kind === 'rebook_invite' || p.kind === 'deposit_hold' || p.kind === 'deposit_remind') return { label: LOCATIONS.google_meet, link: null };
  return { label: LOCATIONS.video, link: p.location };
}

const LEADS: Record<Payload['kind'], Record<Payload['recipient'], (p: Booking) => string>> = {
  confirmed: {
    visitor: (p) => `Lịch hẹn của bạn với ${p.orgName} đã được xác nhận.`,
    host: (p) => `${p.visitorName} vừa đặt một lịch hẹn với bạn.`,
  },
  moved: {
    visitor: (p) => `Lịch hẹn của bạn với ${p.orgName} đã được đổi sang giờ mới.`,
    host: (p) => `${p.visitorName} đã đổi giờ lịch hẹn với bạn.`,
  },
  cancelled: {
    visitor: (p) => `Lịch hẹn của bạn với ${p.orgName} đã được hủy.`,
    host: (p) => `${p.visitorName} đã hủy lịch hẹn với bạn. Khung giờ này đã trống lại.`,
  },
  reminder: {
    visitor: (p) => `Nhắc bạn lịch hẹn sắp tới với ${p.orgName}.`,
    host: (p) => `Nhắc bạn lịch hẹn sắp tới với ${p.visitorName}.`,
  },
  rebook_invite: {
    visitor: (p) => `Bạn có thể chọn lại một khung giờ thuận tiện hơn cho lịch hẹn với ${p.orgName}.`,
    host: (p) => `Đã gửi lời mời đặt lại lịch hẹn cho ${p.visitorName}.`,
  },
  deposit_hold: {
    visitor: (p) => `Khung giờ lịch hẹn của bạn với ${p.orgName} đang được tạm giữ. Hãy hoàn tất đặt cọc trước hạn để xác nhận lịch.`,
    host: (p) => `${p.visitorName} vừa giữ chỗ lịch hẹn với bạn và đang chờ đặt cọc. Bạn cần xác nhận đặt cọc thủ công khi tiền về.`,
  },
  deposit_remind: {
    visitor: (p) => `Nhắc bạn hoàn tất đặt cọc giữ chỗ cho lịch hẹn với ${p.orgName}.`,
    host: (p) => `Đã gửi lời nhắc đặt cọc lịch hẹn cho ${p.visitorName}.`,
  },
};

const pad = (n: number) => String(n).padStart(2, '0');
// "Thứ Hai, 02/11/2026, 09:00 - 09:30 (Asia/Ho_Chi_Minh)" in the zone given; the zone itself when Intl does not know it.
export function bookingWhen(startsAt: string, endsAt: string, timeZone: string): string {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('vi-VN', { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  const parts = (at: string) => {
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return Object.fromEntries(f.formatToParts(new Date(at)).map((p) => [p.type, p.value])) as Record<string, string>;
  };
  const WEEKDAYS: Record<string, string> = { Mon: 'Thứ Hai', Tue: 'Thứ Ba', Wed: 'Thứ Tư', Thu: 'Thứ Năm', Fri: 'Thứ Sáu', Sat: 'Thứ Bảy', Sun: 'Chủ nhật' };
  const s = parts(startsAt);
  const e = parts(endsAt);
  const time = (p: Record<string, string>) => `${pad(Number(p.hour))}:${p.minute}`;
  return `${WEEKDAYS[s.weekday ?? ''] ?? s.weekday}, ${s.day}/${s.month}/${s.year}, ${time(s)} - ${time(e)} (${zone})`;
}

// The booking as an iCalendar file: PUBLISH for a booking that stands, CANCEL with STATUS:CANCELLED for one that does
// not. PRODID and the UID's domain name the software, not the product.
export function bookingIcs(p: Booking, brand: string, now: Date): string {
  const cancelled = p.kind === 'cancelled';
  const summary = p.recipient === 'host' ? `${p.title}: ${p.visitorName}` : `${p.title} - ${p.orgName}`;
  const place = bookingPlace(p);
  const description = [`${place.label}${place.link ? `: ${place.link}` : ''}`, `Gửi từ ${brand}`].join('\n');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ludy//Booking//VI',
    'CALSCALE:GREGORIAN',
    `METHOD:${cancelled ? 'CANCEL' : 'PUBLISH'}`,
    'BEGIN:VEVENT',
    `UID:booking-${p.bookingId}@ludy`,
    `SEQUENCE:${p.revision}`,
    `DTSTAMP:${icsTime(now)}`,
    `DTSTART:${icsTime(new Date(p.startsAt))}`,
    `DTEND:${icsTime(new Date(p.endsAt))}`,
    `SUMMARY:${escapeText(oneLine(summary))}`,
    ...(place.link ? [`LOCATION:${escapeText(oneLine(place.link))}`] : []),
    ...(place.link && place.link === p.meeting.url ? [`URL:${oneLine(place.link)}`] : []),
    `DESCRIPTION:${escapeText(description)}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

function bookingInstant(at: string, timeZone: string): string {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('vi-VN', { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const parts = Object.fromEntries(f.formatToParts(new Date(at)).map((p) => [p.type, p.value])) as Record<string, string>;
  return `${pad(Number(parts.hour))}:${parts.minute}, ${parts.day}/${parts.month}/${parts.year} (${zone})`;
}

function formatDepositAmountVnd(amount: string, currency: string | null | undefined): string {
  const digits = amount.replace(/[^0-9]/g, '');
  if (!digits) return amount;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (currency ?? 'VND').toUpperCase() === 'VND' ? `${grouped} VND` : `${grouped} ${currency}`;
}

export async function renderBookingMail(input: MailTemplateInput, now: () => Date = () => new Date()) {
  const parsed = zPayload.safeParse(input.payload);
  if (!parsed.success) return null;
  const data = await input.execute<BookingMailData>('crm.booking.mail_data', { bookingId: parsed.data.bookingId, revision: parsed.data.revision });
  // Skip sending a queued deposit hold/reminder mail if the deposit is no longer payable at send time (#12388).
  if ((parsed.data.kind === 'deposit_hold' || parsed.data.kind === 'deposit_remind') && data.depositPayable === false) return null;
  const visitor = data.visitor;
  const name = [...oneLine(visitor?.name ?? '')].slice(0, 100).join('');
  const p: Booking = { ...parsed.data, visitorName: name || 'Khách', meeting: data.meeting ?? { state: 'none', url: null } };
  const base = input.publicUrl.replace(/\/+$/, '');
  // The visitor's link to cancel, move, or view the deposit VietQR while the booking stands; its token goes in the fragment,
  // which browsers never send to a server. A rebook invite carries the event type's public booking link instead.
  const manageUrl = p.recipient === 'visitor' && p.kind !== 'cancelled' && p.kind !== 'rebook_invite' && data.token ? `${base}/-/b/${p.org}/${p.type}#m=${data.token}` : null;
  const rebookUrl = p.recipient === 'visitor' && p.kind === 'rebook_invite' ? `${base}/-/b/${p.org}/${p.type}` : null;
  const place = bookingPlace(p);
  const lead = LEADS[p.kind][p.recipient](p);
  const details: Array<[string, string]> =
    p.kind === 'rebook_invite'
      ? [
          ['Lịch hẹn', oneLine(p.title)],
          ['Lịch hẹn trước', bookingWhen(p.startsAt, p.endsAt, p.timeZone)],
          ...(p.note?.trim() ? [['Lời nhắn', p.note.trim()] as [string, string]] : []),
        ]
      : p.kind === 'deposit_hold' || p.kind === 'deposit_remind'
        ? [
            ['Lịch hẹn', oneLine(p.title)],
            ['Thời gian', bookingWhen(p.startsAt, p.endsAt, p.timeZone)],
            ...(p.depositAmount ? [['Tiền đặt cọc', formatDepositAmountVnd(p.depositAmount, p.depositCurrency)] as [string, string]] : []),
            ...(p.depositPaymentCode ? [['Nội dung chuyển khoản', oneLine(p.depositPaymentCode)] as [string, string]] : []),
            ...(p.depositExpiresAt ? [['Hạn giữ chỗ', bookingInstant(p.depositExpiresAt, p.timeZone)] as [string, string]] : []),
            ...(p.note?.trim() ? [['Lời nhắn', p.note.trim()] as [string, string]] : []),
          ]
        : [
            ['Lịch hẹn', oneLine(p.title)],
            ['Thời gian', bookingWhen(p.startsAt, p.endsAt, p.timeZone)],
            ['Hình thức', `${place.label}${place.link ? `: ${oneLine(place.link)}` : ''}`],
          ];
  if (p.recipient === 'host') {
    // The host is told, in the mail of a new booking, when the Google Meet could not be made: the booking stands, with the fixed link when the type has one. `failed` is only
    // ever set for a booking whose type asked for a Meet when it was confirmed, so the type's kind now (the host may have switched it since) does not matter.
    if (p.meeting.state === 'failed' && p.kind === 'confirmed') {
      // The fixed link is the type's location only while the type is still an online one: after a switch to a place or a phone the value is an address or a number.
      const fixedLink = place.link !== null && (p.locationKind === 'video' || p.locationKind === 'google_meet');
      details.push(['Lưu ý', fixedLink ? 'Chưa tạo được liên kết Google Meet; đã dùng liên kết cố định của loại lịch hẹn này.' : 'Chưa tạo được liên kết Google Meet và loại lịch hẹn này chưa có liên kết cố định: hãy gửi liên kết cho khách.']);
    }
    details.push(['Khách', p.visitorName]);
    if (visitor?.email) details.push(['Email', oneLine(visitor.email)]);
    if (visitor?.phone) details.push(['Điện thoại', oneLine(visitor.phone)]);
    if (visitor?.note) details.push(['Ghi chú', visitor.note]);
  }
  const footer = `Thư này được gửi từ ${input.brand} thay mặt ${oneLine(p.orgName)}.`;
  const greeting = p.recipient === 'visitor' && name ? `Chào ${name},` : 'Chào bạn,';
  const isDepositMail = p.kind === 'deposit_hold' || p.kind === 'deposit_remind';
  const manageActionLabel = isDepositMail ? 'Mở mã VietQR đặt cọc' : 'Đổi giờ hoặc hủy lịch';
  const manageActionColor = isDepositMail ? '#0f766e' : '#b91c1c';
  const manageOneTimeNote = isDepositMail ? null : 'Liên kết này chỉ dùng được một lần.';
  const text = [
    greeting,
    '',
    lead,
    '',
    ...details.map(([k, v]) => `${k}: ${v}`),
    ...(rebookUrl ? ['', `Đặt lại lịch hẹn: ${rebookUrl}`] : []),
    ...(manageUrl ? ['', `${manageActionLabel}: ${manageUrl}`, ...(manageOneTimeNote ? [manageOneTimeNote] : [])] : []),
    '',
    footer,
  ].join('\n');
  const html = `<!doctype html><html lang="vi"><body style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#18181b;line-height:1.5">
<p style="margin:0 0 12px">${escapeHtml(greeting)}</p>
<p style="margin:0 0 12px">${escapeHtml(lead)}</p>
<table style="border-collapse:collapse;margin:0 0 16px">${details
    .map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#71717a;vertical-align:top">${escapeHtml(k)}</td><td style="padding:2px 0;white-space:pre-line">${escapeHtml(v)}</td></tr>`)
    .join('')}</table>
${rebookUrl ? `<p style="margin:16px 0"><a href="${escapeHtml(rebookUrl)}" style="color:#0f766e">Đặt lại lịch hẹn</a></p>` : ''}
${manageUrl ? `<p style="margin:16px 0"><a href="${escapeHtml(manageUrl)}" style="color:${manageActionColor}">${escapeHtml(manageActionLabel)}</a>${manageOneTimeNote ? `<br><span style="font-size:12px;color:#71717a">${escapeHtml(manageOneTimeNote)}</span>` : ''}</p>` : ''}
<p style="font-size:12px;color:#71717a">${escapeHtml(footer)}</p>
</body></html>`;
  const subject = [...oneLine(input.subject ?? lead)].slice(0, 200).join('');
  const attachments =
    p.kind === 'reminder' || p.kind === 'rebook_invite' || p.kind === 'deposit_hold' || p.kind === 'deposit_remind'
      ? []
      : [{ filename: 'lich-hen.ics', contentType: `text/calendar; method=${p.kind === 'cancelled' ? 'CANCEL' : 'PUBLISH'}; charset=UTF-8`, content: bookingIcs(p, input.brand, now()) }];
  return { subject, text, html, ...(attachments.length ? { attachments } : {}) };
}

export const bookingMailTemplate: MailTemplate = { render: (input) => renderBookingMail(input) };
