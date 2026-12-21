// SPDX-License-Identifier: AGPL-3.0-only
// One-time Ludy Welcome & Quick-Start transactional onboarding email (#10383, template kernel.onboarding.welcome).
// Separate from DOS ID / Supabase Auth confirmation emails. Validates payload strictly with Zod, restricts links
// to validated org app paths, escapes all dynamic text, and carries no secrets or amounts.
import { z } from 'zod';
import { ONBOARDING_WELCOME_MAIL_TEMPLATE } from '@ludy/kernel';
import type { MailTemplate, MailTemplateInput } from './mail-queue.ts';

export { ONBOARDING_WELCOME_MAIL_TEMPLATE };

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
const oneLine = (text: string) => text.replace(/[\r\n\t]+/g, ' ').trim();

function clampCodeUnits(value: string, max: number): string {
  if (value.length <= max) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trim();
}

const SLUG = '[a-z0-9][a-z0-9-]{0,62}';

export const zOnboardingWelcomeMail = z.object({
  org: z.string().min(1).max(400),
  displayName: z.string().max(120).nullable(),
  orgKind: z.enum(['solo', 'team', 'firm']).nullable(),
  language: z.enum(['vi', 'en']),
  home: z.string().regex(new RegExp(`^(?:/o)?/${SLUG}/overview$`)),
  settings: z.string().regex(new RegExp(`^(?:/o)?/${SLUG}/notifications$`)),
});

type OrgKindKey = 'solo' | 'team' | 'firm';

const TEXT = {
  vi: {
    subject: 'Chào mừng bạn đến với {brand} cùng {org}',
    title: 'Chào mừng bạn đến với {brand}',
    greetingNamed: 'Xin chào {name},',
    greetingAnon: 'Xin chào bạn,',
    intro: 'Không gian làm việc {org} trên {brand} đã sẵn sàng. Dưới đây là 3 bước nhanh trong 5 phút để bạn bắt đầu ngay:',
    steps: {
      solo: [
        'Mở trang Tổng quan để xem danh sách việc cần làm hôm nay và những mục đang chờ bạn.',
        'Tạo hóa đơn, chứng từ hoặc ghi chú đầu tiên với thiết lập mặc định sẵn sàng cho doanh nghiệp một người.',
        'Bật các ứng dụng bạn cần trong Cài đặt tổ chức và tùy chỉnh thông báo cho riêng mình.',
      ],
      team: [
        'Mở trang Tổng quan để theo dõi việc cần xử lý, đề xuất chờ duyệt và tin nhắn mới của nhóm.',
        'Mời đồng đội vào {org} và phân quyền rõ ràng theo từng vai trò trong Cài đặt tổ chức.',
        'Kết nối các kênh làm việc và bật ứng dụng phù hợp để cả nhóm vận hành trên cùng một nơi.',
      ],
      firm: [
        'Mở trang Tổng quan để xem nhanh trạng thái hồ sơ, hạn nộp và các đề xuất cần duyệt của khách hàng.',
        'Thiết lập danh sách pháp nhân hoặc khách hàng bạn phụ trách để tách biệt sổ sách và quyền truy cập.',
        'Mời kế toán viên vào {org} và phân công phụ trách theo từng khách hàng.',
      ],
    },
    vyHeading: 'Làm quen với Vy',
    vyBody:
      'Vy là đồng nghiệp và trợ lý duy nhất để bạn hỏi đáp và giao việc xuyên suốt các ứng dụng trên {brand}. Khi tổ chức thuê thêm các đồng nghiệp vận hành khác, bạn vẫn chỉ cần trao đổi với Vy để điều phối. Mọi quyết định về tiền bạc, tin nhắn gửi ra ngoài và chi tiêu luôn cần con người duyệt trước.',
    open: 'Mở {brand}',
    footer:
      'Đây là email chào mừng gửi một lần duy nhất từ {brand} cho {org}, tách biệt với các email xác thực tài khoản (DOS ID).',
    settings: 'Cài đặt thông báo',
  },
  en: {
    subject: 'Welcome to {brand} with {org}',
    title: 'Welcome to {brand}',
    greetingNamed: 'Hi {name},',
    greetingAnon: 'Hi there,',
    intro: 'Your workspace {org} on {brand} is ready. Here are 3 quick steps you can finish in 5 minutes:',
    steps: {
      solo: [
        'Open Overview to see today\'s priorities and anything waiting for your attention.',
        'Create your first invoice, voucher, or note using the ready-to-use solo defaults.',
        'Switch on the apps you need in Organization settings and adjust your notification preferences.',
      ],
      team: [
        'Open Overview to track daily priorities, pending approvals, and incoming team messages.',
        'Invite teammates to {org} and assign clear roles in Organization settings.',
        'Connect your channels and enable the apps your team needs in one shared workspace.',
      ],
      firm: [
        'Open Overview to monitor client filings, upcoming deadlines, and items awaiting approval.',
        'Set up the legal entities or client workspaces you manage to keep books and access cleanly separated.',
        'Invite your staff to {org} and assign responsibilities per client.',
      ],
    },
    vyHeading: 'Meet Vy',
    vyBody:
      'Vy is your single conversational coworker and assistant for Q&A and task dispatch across every {brand} app. Even when your organization hires operational coworkers, you coordinate everything through Vy. A human always approves money, outbound messages, and spend.',
    open: 'Open {brand}',
    footer:
      'This is a one-time welcome email from {brand} for {org}, separate from account authentication (DOS ID) emails.',
    settings: 'Notification settings',
  },
} as const;

const fill = (text: string, values: Readonly<Record<string, string>>) =>
  text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);

export async function renderOnboardingWelcomeMail(
  input: MailTemplateInput,
): Promise<{ subject: string; text: string; html: string } | null> {
  const parsed = zOnboardingWelcomeMail.safeParse(input.payload);
  if (!parsed.success) return null;
  const d = parsed.data;
  const org = oneLine(d.org);
  if (!org) return null;

  const strings = TEXT[d.language];
  const root = input.publicUrl.replace(/\/+$/, '');
  const url = (path: string) => `${root}${path}`;
  const kind: OrgKindKey = d.orgKind ?? 'team';
  const name = d.displayName ? oneLine(d.displayName) : '';
  const values = { brand: oneLine(input.brand), org, name };

  const subject = clampCodeUnits(oneLine(fill(strings.subject, values)), 200);
  const title = fill(strings.title, values);
  const greeting = fill(name ? strings.greetingNamed : strings.greetingAnon, values);
  const intro = fill(strings.intro, values);
  const steps = strings.steps[kind].map((step) => fill(step, values));
  const vyHeading = fill(strings.vyHeading, values);
  const vyBody = fill(strings.vyBody, values);
  const cta = fill(strings.open, values);
  const footer = fill(strings.footer, values);
  const settingsLabel = fill(strings.settings, values);

  const homeUrl = url(d.home);
  const settingsUrl = url(d.settings);

  const text = [
    title,
    '',
    greeting,
    '',
    intro,
    '',
    ...steps.map((step, i) => `${i + 1}. ${step}`),
    '',
    `${vyHeading}: ${vyBody}`,
    '',
    `${cta}: ${homeUrl}`,
    '',
    footer,
    `${settingsLabel}: ${settingsUrl}`,
  ].join('\n');

  const html = `<!doctype html><html lang="${d.language}"><body style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#18181b;line-height:1.6;max-width:560px;margin:0 auto;padding:24px 16px">
<h1 style="font-size:20px;margin:0 0 12px;color:#18181b">${escapeHtml(title)}</h1>
<p style="margin:0 0 12px">${escapeHtml(greeting)}</p>
<p style="margin:0 0 16px">${escapeHtml(intro)}</p>
<ol style="margin:0 0 20px;padding-left:20px">${steps.map((step) => `<li style="margin:0 0 8px">${escapeHtml(step)}</li>`).join('')}</ol>
<div style="background-color:#f4f4f5;border-radius:8px;padding:14px 16px;margin:0 0 20px">
<p style="font-weight:600;margin:0 0 6px;color:#18181b">${escapeHtml(vyHeading)}</p>
<p style="margin:0;font-size:14px;color:#3f3f46">${escapeHtml(vyBody)}</p>
</div>
<p style="margin:24px 0"><a href="${escapeHtml(homeUrl)}" style="background-color:#6d28d9;color:#ffffff;display:inline-block;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(cta)}</a></p>
<p style="font-size:12px;color:#71717a;margin:24px 0 0">${escapeHtml(footer)} <a href="${escapeHtml(settingsUrl)}" style="color:#71717a">${escapeHtml(settingsLabel)}</a></p>
</body></html>`;

  return { subject, text, html };
}

export const onboardingWelcomeMailTemplate: MailTemplate = { render: renderOnboardingWelcomeMail };
