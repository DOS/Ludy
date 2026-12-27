// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up mail of a meeting (L3, #2590, #4292, template meetings.followup): meetings.followup.send stored the cleaned words and facts (for structured layout) or
// the cleaned personal note body (for personal_note) as the mail's merge data; the worker renders them here. Every text is escaped, and the mail holds no link and no token.
// The Reply-To is the org's conversation address (#2439) when the deployment receives mail and the org has one, so an answer reaches the Inbox; with none the mail has no Reply-To.
// (#12170) The From is the org's own verified sender domain when the org has one (the Email module's `email.sender.transactional_from`, read per mail in the worker), with the DKIM selector so the
// worker signs it; with no verified domain, no Email module or any failure of the read, the mail carries no From and leaves from the deployment's sender as it always did.
import { inboundAuthservId } from './inbound-authserv.ts';
import { FOLLOWUP_MAIL_TEMPLATE, FOLLOWUP_OPTOUT_LINE, followupClean, zEmailTransactionalFrom, zFollowupMailRead, type FollowupMail, type FollowupStructuredMail } from '@ludy/kernel-contract';
import type { MailTemplate } from './mail-queue.ts';

export { FOLLOWUP_MAIL_TEMPLATE };

const LABELS = {
  vi: {
    summary: 'Tóm tắt',
    decisions: 'Các quyết định',
    items: 'Việc cần làm',
    owner: 'Người phụ trách',
    due: 'Hạn',
    signoff: 'Trân trọng,',
    footer: (brand: string) => `Thư này được gửi qua ${brand} bởi người tổ chức cuộc họp. Bạn có thể trả lời thư này.`,
    optout: FOLLOWUP_OPTOUT_LINE.vi,
  },
  en: {
    summary: 'Summary',
    decisions: 'Decisions',
    items: 'Action items',
    owner: 'Owner',
    due: 'Due',
    signoff: 'Kind regards,',
    footer: (brand: string) => `This message was sent through ${brand} by the person who recorded the meeting. You can reply to it.`,
    optout: FOLLOWUP_OPTOUT_LINE.en,
  },
} as const;
// The fixed words the mail prints, read by the reply check so that its own words around an item line (the section heading, the owner and due labels) are never taken for a customer's (#7534).
export const FOLLOWUP_MAIL_LABELS = LABELS;

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
// A paragraph of the summary as HTML: escaped, a line break kept.
const paragraphs = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

// Renders personal-note prose and `- ` / `• ` bullets as escaped HTML `<p>` and `<ul><li>` blocks with zero links or raw markup.
function renderPersonalNoteHtml(body: string): string {
  const htmlBlocks: string[] = [];
  for (const block of body.split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    let prose: string[] = [];
    let bullets: string[] = [];
    const flushProse = () => {
      if (prose.length === 0) return;
      htmlBlocks.push(`<p>${prose.map((l) => escapeHtml(l)).join('<br>')}</p>`);
      prose = [];
    };
    const flushBullets = () => {
      if (bullets.length === 0) return;
      htmlBlocks.push(`<ul>${bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`);
      bullets = [];
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      if (/^[-•]\s+\S/u.test(trimmed)) {
        flushProse();
        bullets.push(trimmed.slice(1).trim());
      } else {
        flushBullets();
        prose.push(trimmed);
      }
    }
    flushProse();
    flushBullets();
  }
  return htmlBlocks.join('\n');
}

const itemLine = (item: FollowupStructuredMail['facts']['items'][number], lang: 'vi' | 'en'): string => {
  const t = LABELS[lang];
  const parts = [followupClean(item.title, true)];
  if (item.who) parts.push(`${t.owner}: ${followupClean(item.who, true)}`);
  if (item.when) parts.push(`${t.due}: ${followupClean(item.when, true)}`);
  return parts.join(', ');
};

function cleanFacts(raw: FollowupStructuredMail['facts']) {
  return {
    summary: followupClean(raw.summary, false),
    decisions: raw.decisions.map((d) => followupClean(d, true)).filter((d) => d !== ''),
    items: raw.items,
  };
}

function renderFactsText(raw: FollowupStructuredMail['facts'], lang: 'vi' | 'en'): string[] {
  const t = LABELS[lang];
  const facts = cleanFacts(raw);
  const items = facts.items.map((i) => itemLine(i, lang));
  return [
    ...(facts.summary ? ['', `${t.summary}:`, facts.summary] : []),
    ...(facts.decisions.length > 0 ? ['', `${t.decisions}:`, ...facts.decisions.map((d) => `- ${d}`)] : []),
    ...(items.length > 0 ? ['', `${t.items}:`, ...items.map((i) => `- ${i}`)] : []),
  ];
}

function renderFactsHtml(raw: FollowupStructuredMail['facts'], lang: 'vi' | 'en'): string {
  const t = LABELS[lang];
  const facts = cleanFacts(raw);
  const items = facts.items.map((i) => itemLine(i, lang));
  return [
    facts.summary ? `<h3 style="font-size:15px;margin:16px 0 4px">${escapeHtml(t.summary)}</h3>\n${paragraphs(facts.summary)}` : '',
    facts.decisions.length > 0 ? `<h3 style="font-size:15px;margin:16px 0 4px">${escapeHtml(t.decisions)}</h3>\n<ul>${facts.decisions.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : '',
    items.length > 0 ? `<h3 style="font-size:15px;margin:16px 0 4px">${escapeHtml(t.items)}</h3>\n<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : '',
  ]
    .filter((block) => block !== '')
    .join('\n');
}

// `stopLine` (default false): print the line that says a reply stops the mail. The template sets it only where a reply can be applied (a Reply-To that reaches the Inbox AND a deployment that verifies senders).
export function renderFollowupMail(raw: unknown, context: { replyTo: string | null; brand?: string; stopLine?: boolean }): { text: string; html: string; replyTo?: string } {
  // Read tolerantly (unknown keys dropped, required keys and types still checked): see zFollowupMailRead (#7251).
  const mail: FollowupMail = zFollowupMailRead.parse(raw);
  const t = LABELS[mail.lang];
  const brand = context.brand ?? 'Ludy';
  if (mail.style === 'personal_note') {
    const body = followupClean(mail.body, false);
    // The line that says a reply stops the mail is printed only when a reply can reach the Inbox (the mail has a Reply-To) and the deployment can verify who wrote it: otherwise it would promise what nothing reads or applies (#12178).
    const canReply = context.replyTo !== null && context.stopLine === true;
    const text = [body, '', t.footer(brand), ...(canReply ? [t.optout] : [])].join('\n');
    const html = `<!doctype html>
<html lang="${mail.lang}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
${renderPersonalNoteHtml(body)}
<p style="font-size:13px;color:#57606a">${escapeHtml(t.footer(brand))}${canReply ? `<br>${escapeHtml(t.optout)}` : ''}</p>
</body></html>`;
    return { text, html, ...(context.replyTo ? { replyTo: context.replyTo } : {}) };
  }
  const secondary = mail.secondary;
  const secondaryLabels = secondary ? LABELS[secondary.lang] : null;
  const canReply = context.replyTo !== null && context.stopLine === true;
  const primaryText = renderFactsText(mail.facts, mail.lang);
  const secondaryText = secondary ? renderFactsText(secondary.facts, secondary.lang) : [];
  const primaryHtml = renderFactsHtml(mail.facts, mail.lang);
  const secondaryHtml = secondary ? renderFactsHtml(secondary.facts, secondary.lang) : '';
  const text = [
    mail.greeting,
    '',
    mail.lead,
    ...primaryText,
    ...(secondaryText.length > 0 ? ['', '---', ...secondaryText] : []),
    '',
    mail.closing,
    '',
    t.signoff,
    mail.org,
    '',
    t.footer(brand),
    ...(canReply ? [t.optout] : []),
    ...(secondaryLabels ? [secondaryLabels.footer(brand), ...(canReply ? [secondaryLabels.optout] : [])] : []),
  ].join('\n');
  const html = `<!doctype html>
<html lang="${mail.lang}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
<p>${escapeHtml(mail.greeting)}</p>
${paragraphs(mail.lead)}
${primaryHtml}
${secondary && secondaryHtml ? `<hr style="border:0;border-top:1px solid #d0d7de;margin:20px 0">\n<div lang="${secondary.lang}">\n${secondaryHtml}\n</div>` : ''}
${paragraphs(mail.closing)}
<p>${escapeHtml(t.signoff)}<br>${escapeHtml(mail.org)}</p>
<p style="font-size:13px;color:#57606a">${escapeHtml(t.footer(brand))}${canReply ? `<br>${escapeHtml(t.optout)}` : ''}${secondary && secondaryLabels ? `<br><span lang="${secondary.lang}">${escapeHtml(secondaryLabels.footer(brand))}</span>${canReply ? `<br><span lang="${secondary.lang}">${escapeHtml(secondaryLabels.optout)}</span>` : ''}` : ''}</p>
</body></html>`;
  return { text, html, ...(context.replyTo ? { replyTo: context.replyTo } : {}) };
}

// The org's own sender for this mail, or nothing: any problem (the Email module is not installed, the read fails, the answer is not the shape) leaves the From as it was.
async function orgSenderOf(input: Parameters<MailTemplate['render']>[0]): Promise<{ fromName: string; fromAddress: string; senderDomainId: string; dkimSelector: string } | null> {
  if (!input.query) return null;
  try {
    const answer = zEmailTransactionalFrom.safeParse(await input.query('email.sender.transactional_from', {}));
    if (!answer.success || !answer.data.sender) return null;
    const { name, address, senderDomainId, dkimSelector } = answer.data.sender;
    return { fromName: name, fromAddress: address, senderDomainId, dkimSelector };
  } catch {
    return null;
  }
}

export const followupMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    // Merge data that is not what the template needs throws; the queue records TEMPLATE_DATA.
    const replyTo = input.conversationAddress ?? null;
    const body = renderFollowupMail(input.payload, { replyTo, brand: input.brand, stopLine: replyTo !== null && inboundAuthservId() !== undefined });
    const sender = await orgSenderOf(input);
    return { subject: input.subject, ...body, ...(sender ? { ...(sender.fromName ? { fromName: sender.fromName } : {}), fromAddress: sender.fromAddress, senderDomainId: sender.senderDomainId, dkimSelector: sender.dkimSelector } : {}) };
  },
};
