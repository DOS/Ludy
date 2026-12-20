// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1.2 In-App Playground query & safe test-send command (#10764).
// - email.api_playground.preview (query, owner/admin): read-only dry-run render + deterministic lint,
//   zero DB writes, never consumes api_daily_usage.
// - email.api_playground.test_send (R2 command, human owner/admin only): queues a single
//   source = 'email.api_v1.playground_test' mail strictly to the signed-in caller's own verified org
//   member email, enforcing verified domain policy in prod, deterministic lint, suppression check,
//   and a 10/hour per-org cap while staying isolated from api_daily_usage and outbound delivery webhooks.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP,
  lintEmailContent,
  tableWrite,
  zEmailApiPlaygroundPreviewInput,
  zEmailApiPlaygroundTestSendInput,
  zEmailBlocks,
  type EmailApiPlaygroundPayload,
  type EmailApiPlaygroundPreviewResult,
  type EmailApiPlaygroundTestSendResult,
  type EmailBlock,
  type EmailTemplateLintIssue,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';
import { batchCreateMailMessages, kernelManifest } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  cleanHeaderText,
  extractEmailTemplateVariables,
  renderEmailTemplate,
  safeRenderedUrl,
  substituteFields,
} from './domain/render.ts';
import { apiRequiresVerifiedDomain, deploymentSender } from './settings.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const PLAYGROUND_MAIL_SOURCE = 'email.api_v1.playground_test';
const EMAIL_API_V1_TEMPLATE_KEY = 'email.api_v1';

const BLOCKING_LINT_CODES = new Set([
  'UNSAFE_URL',
  'PROMOTIONAL_IN_TRANSACTIONAL',
  'MISSING_TEXT_PART',
]);

function isHumanUser<T extends Pick<QueryContext, 'actor' | 'agent' | 'memberVy'>>(
  ctx: T,
): ctx is T & { actor: { type: 'user'; userId: string } } {
  return ctx.actor.type === 'user' && !ctx.actor.mcp && !ctx.actor.extension && !ctx.agent && !ctx.memberVy;
}

function normalizeVariables(
  vars: Record<string, string | number | boolean> | undefined,
): Record<string, string> {
  if (!vars) return {};
  const sortedKeys = Object.keys(vars).sort();
  const out: Record<string, string> = {};
  for (const key of sortedKeys) {
    out[key] = String(vars[key]);
  }
  return out;
}

function substituteBlocks(
  blocks: readonly EmailBlock[],
  fields: Readonly<Record<string, string>>,
): EmailBlock[] {
  return blocks.map((block): EmailBlock => {
    switch (block.type) {
      case 'heading':
        return { ...block, text: substituteFields(block.text, fields) };
      case 'text':
        return { ...block, text: substituteFields(block.text, fields) };
      case 'button':
        return {
          ...block,
          label: substituteFields(block.label, fields),
          url: substituteFields(block.url, fields),
        };
      case 'image':
        return {
          ...block,
          url: substituteFields(block.url, fields),
          alt: substituteFields(block.alt, fields),
        };
      case 'divider':
        return block;
      case 'columns':
        return {
          ...block,
          columns: block.columns.map((col) => ({
            ...(col.heading !== undefined ? { heading: substituteFields(col.heading, fields) } : {}),
            text: substituteFields(col.text, fields),
          })),
        };
      case 'promo':
        return {
          ...block,
          ...(block.badge !== undefined ? { badge: substituteFields(block.badge, fields) } : {}),
          title: substituteFields(block.title, fields),
          body: substituteFields(block.body, fields),
          ...(block.buttonLabel !== undefined ? { buttonLabel: substituteFields(block.buttonLabel, fields) } : {}),
          ...(block.buttonUrl !== undefined ? { buttonUrl: substituteFields(block.buttonUrl, fields) } : {}),
        };
      case 'footer':
        return { ...block, text: substituteFields(block.text, fields) };
    }
  });
}

function splitInlineTextToBlocks(text: string): EmailBlock[] {
  const MAX_BLOCK_LEN = 5000;
  const blocks: EmailBlock[] = [];
  let remaining = text.trim();
  while (remaining.length > 0) {
    if (remaining.length <= MAX_BLOCK_LEN) {
      blocks.push({ type: 'text', text: remaining, tone: 'normal' });
      break;
    }
    let splitAt = remaining.lastIndexOf('\n\n', MAX_BLOCK_LEN);
    if (splitAt < 1) splitAt = remaining.lastIndexOf('\n', MAX_BLOCK_LEN);
    if (splitAt < 1) splitAt = remaining.lastIndexOf(' ', MAX_BLOCK_LEN);
    if (splitAt < 1) splitAt = MAX_BLOCK_LEN;
    const chunk = remaining.slice(0, splitAt).trim();
    if (chunk.length > 0) {
      blocks.push({ type: 'text', text: chunk, tone: 'normal' });
    }
    remaining = remaining.slice(splitAt).trimStart();
  }
  return blocks;
}

function findInvalidFinalBlockUrls(blocks: readonly EmailBlock[]): string[] {
  const invalidPaths: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.type === 'button') {
      if (safeRenderedUrl(block.url, ['https:', 'http:']) === '#') {
        invalidPaths.push(`blocks[${i}].url`);
      }
    } else if (block.type === 'image') {
      if (safeRenderedUrl(block.url, ['https:']) === '#') {
        invalidPaths.push(`blocks[${i}].url`);
      }
    } else if (block.type === 'promo' && block.buttonUrl) {
      if (safeRenderedUrl(block.buttonUrl, ['https:', 'http:']) === '#') {
        invalidPaths.push(`blocks[${i}].buttonUrl`);
      }
    }
  }
  return invalidPaths;
}

function extractEmailAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /<([^>]+)>/.exec(raw);
  const email = (match ? match[1] : raw)!.trim().toLowerCase();
  const parsed = z.email().max(320).safeParse(email);
  return parsed.success ? parsed.data : null;
}

function extractEmailDomain(address: string | null | undefined): string | null {
  if (!address) return null;
  const match = /<([^>]+)>/.exec(address);
  const email = (match ? match[1] : address)!.trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at <= 0 || at >= email.length - 1) return null;
  const domain = email.slice(at + 1);
  return /^[a-z0-9.-]{1,120}$/.test(domain) ? domain : null;
}

interface VerifiedDomainRow {
  id: string;
  domain: string;
  dkim_selector: string;
}

interface ResolvedPlaygroundDraft {
  templateId: string | null;
  templateSlug: string | null;
  templateVersion: number | null;
  locale: EmailTemplateLocale;
  orgName: string;
  fromAddress: string;
  fromName: string;
  replyTo: string | null;
  verifiedDomain: { id: string; domain: string; dkimSelector: string } | null;
  requireVerifiedDomain: boolean;
  messageIdDomain: string;
  callerEmail: string | null;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
  variables: string[];
  lintIssues: EmailTemplateLintIssue[];
  blockingIssues: EmailTemplateLintIssue[];
  aiDrafted: boolean;
  blockRemoteImages: boolean;
}

async function resolveCallerEmail(ctx: QueryContext | CommandContext): Promise<string | null> {
  if (ctx.actor.type !== 'user') return null;
  const { rows } = await sql<{ user_id: string; email: string | null }>`
    SELECT user_id, email FROM ludy_kernel.member_profiles(${[ctx.actor.userId]}::uuid[])
  `.execute(ctx.trx);
  const raw = rows[0]?.email?.trim().toLowerCase() ?? '';
  if (!raw) return null;
  const parsed = z.email().max(320).safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function resolvePlaygroundDraft(
  ctx: QueryContext | CommandContext,
  input: EmailApiPlaygroundPayload,
): Promise<ResolvedPlaygroundDraft> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const orgName = cleanHeaderText(tenant?.name ?? 'Ludy', 120) || 'Ludy';

  const { rows: domainRows } = await sql<VerifiedDomainRow>`
    SELECT sd.id, sd.domain, sd.dkim_selector
      FROM ludy_email.sender_domain sd
     WHERE sd.org_id = ${ctx.orgId}::uuid
       AND sd.status = 'verified'
     ORDER BY sd.verified_at DESC NULLS LAST, sd.created_at ASC, sd.domain ASC
     LIMIT 1
  `.execute(ctx.trx);
  const verifiedRow = domainRows[0];
  const verifiedDomain = verifiedRow
    ? { id: verifiedRow.id, domain: verifiedRow.domain, dkimSelector: verifiedRow.dkim_selector }
    : null;

  const requireVerifiedDomain = apiRequiresVerifiedDomain();
  const deploymentFrom = deploymentSender();
  const fallbackFrom = extractEmailAddress(deploymentFrom) ?? 'noreply@ludy.local';
  const fromLocalPart = input.fromLocalPart ?? 'noreply';
  const fromAddress = verifiedDomain ? `${fromLocalPart}@${verifiedDomain.domain}` : fallbackFrom;
  const fromName = cleanHeaderText(input.fromName ?? orgName, 120) || orgName;
  const replyTo = input.replyTo ? input.replyTo.trim().toLowerCase() : null;
  const messageIdDomain =
    verifiedDomain?.domain ?? extractEmailDomain(deploymentFrom) ?? 'ludy.local';
  const callerEmail = await resolveCallerEmail(ctx);

  let templateId: string | null = null;
  let templateSlug: string | null = null;
  let templateVersion: number | null = null;
  let locale: EmailTemplateLocale = input.locale ?? 'vi';
  let subject = '';
  let preheader = '';
  let blocks: EmailBlock[] = [];
  let variables: string[] = [];
  let aiDrafted = false;

  if (input.mode === 'template') {
    const hasId = Boolean(input.templateId);
    const hasSlug = Boolean(input.templateSlug);
    if (hasId === hasSlug) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Provide exactly one of templateId or templateSlug in template mode',
      );
    }
    if (input.subject !== undefined || input.text !== undefined || input.blocks !== undefined) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Cannot mix template mode with inline subject, text, or blocks',
      );
    }

    let tplQuery = ctx.trx
      .selectFrom('ludy_email.template')
      .select([
        'id',
        'api_slug',
        'locale',
        'published_version',
        'ai_drafted',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'transactional')
      .where('api_slug', 'is not', null)
      .where('archived_at', 'is', null);

    tplQuery = input.templateId
      ? tplQuery.where('id', '=', input.templateId)
      : tplQuery.where('api_slug', '=', input.templateSlug!);

    const tpl = await tplQuery.executeTakeFirst();
    if (!tpl) {
      throw new DomainError('EMAIL_TEMPLATE_NOT_FOUND', 404, 'Transactional email template not found');
    }
    if (tpl.published_version === null) {
      throw new DomainError(
        'EMAIL_TEMPLATE_NOT_PUBLISHED',
        422,
        'Transactional email template has no published version',
      );
    }

    const ver = await ctx.trx
      .selectFrom('ludy_email.template_version')
      .select(['version', 'subject', 'preheader', 'blocks'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', tpl.id)
      .where('version', '=', tpl.published_version)
      .executeTakeFirst();
    if (!ver) {
      throw new DomainError(
        'EMAIL_TEMPLATE_NOT_PUBLISHED',
        422,
        'Transactional email template has no published version',
      );
    }

    const parsedTplBlocks = zEmailBlocks.safeParse(ver.blocks);
    if (!parsedTplBlocks.success) {
      throw new DomainError('EMAIL_TEMPLATE_INVALID', 422, 'Published template contains invalid blocks');
    }

    const normalizedVars = normalizeVariables(input.variables);
    templateId = tpl.id;
    templateSlug = tpl.api_slug;
    templateVersion = ver.version;
    locale = tpl.locale as EmailTemplateLocale;
    aiDrafted = tpl.ai_drafted === true;
    variables = extractEmailTemplateVariables({
      subject: ver.subject,
      preheader: ver.preheader,
      blocks: parsedTplBlocks.data,
    });
    subject = cleanHeaderText(substituteFields(ver.subject, normalizedVars), 240);
    preheader = cleanHeaderText(substituteFields(ver.preheader, normalizedVars), 240);
    blocks = substituteBlocks(parsedTplBlocks.data, normalizedVars);
  } else {
    if (input.templateId !== undefined || input.templateSlug !== undefined) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Cannot mix inline mode with templateId or templateSlug',
      );
    }
    const rawSubject = cleanHeaderText(input.subject ?? '', 240);
    if (!rawSubject) {
      throw new DomainError('VALIDATION', 422, 'Subject is required in inline mode');
    }
    const trimmedText = input.text?.trim() ?? '';
    const hasText = trimmedText.length > 0;
    const hasBlocks = Array.isArray(input.blocks) && input.blocks.length > 0;
    if (hasText === hasBlocks) {
      throw new DomainError('VALIDATION', 422, 'Provide exactly one of text or blocks in inline mode');
    }
    subject = rawSubject;
    preheader = cleanHeaderText(input.preheader ?? '', 240);
    locale = input.locale ?? 'vi';
    blocks = hasBlocks ? input.blocks! : splitInlineTextToBlocks(trimmedText);
  }

  const validatedBlocks = zEmailBlocks.safeParse(blocks);
  if (!validatedBlocks.success) {
    const first = validatedBlocks.error.issues[0];
    throw new DomainError('VALIDATION', 422, first?.message ?? 'Rendered email blocks failed validation');
  }
  blocks = validatedBlocks.data;

  const lintIssues: EmailTemplateLintIssue[] = [
    ...lintEmailContent({
      kind: 'transactional',
      slot: null,
      subject,
      preheader,
      blocks,
    }),
  ];

  const invalidPaths = findInvalidFinalBlockUrls(blocks);
  for (const invalidPath of invalidPaths) {
    const alreadyReported = lintIssues.some(
      (issue) => issue.code === 'UNSAFE_URL' && issue.path === invalidPath,
    );
    if (!alreadyReported) {
      lintIssues.push({
        code: 'UNSAFE_URL',
        severity: 'error',
        path: invalidPath,
        detail: `Block URL at ${invalidPath} must be a concrete https:// or http:// URL (https:// only for images)`,
      });
    }
  }

  const blockingIssues = lintIssues.filter((issue) => BLOCKING_LINT_CODES.has(issue.code));

  return {
    templateId,
    templateSlug,
    templateVersion,
    locale,
    orgName,
    fromAddress,
    fromName,
    replyTo,
    verifiedDomain,
    requireVerifiedDomain,
    messageIdDomain,
    callerEmail,
    subject,
    preheader,
    blocks,
    variables,
    lintIssues,
    blockingIssues,
    aiDrafted,
    blockRemoteImages: aiDrafted,
  };
}

export const emailApiPlaygroundPreview = defineQuery({
  name: 'email.api_playground.preview',
  input: zEmailApiPlaygroundPreviewInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<EmailApiPlaygroundPreviewResult> => {
    const draft = await resolvePlaygroundDraft(ctx, input);
    const rendered = renderEmailTemplate(
      {
        kind: 'transactional',
        locale: draft.locale,
        subject: draft.subject || '(no subject)',
        preheader: draft.preheader,
        blocks: draft.blocks,
      },
      {},
      undefined,
      { substitute: false },
    );

    return {
      mode: input.mode,
      templateId: draft.templateId,
      templateSlug: draft.templateSlug,
      templateVersion: draft.templateVersion,
      locale: draft.locale,
      fromAddress: draft.fromAddress,
      fromName: draft.fromName,
      replyTo: draft.replyTo,
      verifiedDomain: draft.verifiedDomain?.domain ?? null,
      requireVerifiedDomain: draft.requireVerifiedDomain,
      callerEmail: draft.callerEmail,
      subject: draft.subject,
      preheader: draft.preheader,
      html: rendered.html,
      text: rendered.text,
      renderedBlocks: draft.blocks,
      variables: draft.variables,
      lintIssues: draft.lintIssues,
      hasBlockingErrors: draft.blockingIssues.length > 0 || !draft.subject,
      aiDrafted: draft.aiDrafted,
      blockRemoteImages: draft.blockRemoteImages,
    };
  },
});

export const emailApiPlaygroundTestSend = defineCommand({
  name: 'email.api_playground.test_send',
  input: zEmailApiPlaygroundTestSendInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
      'org_id',
      'id',
      'stream',
      'source',
      'source_id',
      'template_key',
      'to_address',
      'to_hash',
      'subject',
      'payload',
      'message_id_header',
      'status',
      'error_code',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailApiPlaygroundTestSendResult> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên là con người mới gửi thử được Email API',
      );
    }

    const draft = await resolvePlaygroundDraft(ctx, input);

    if (draft.requireVerifiedDomain && !draft.verifiedDomain) {
      throw new DomainError(
        'SENDER_DOMAIN_REQUIRED',
        422,
        'Cần xác minh tên miền gửi của tổ chức trước khi gửi thử Email API trên môi trường thật',
      );
    }

    if (!draft.subject) {
      throw new DomainError('VALIDATION', 422, 'Tiêu đề email sau khi điền biến không được để trống');
    }

    if (draft.blockingIssues.length > 0) {
      const first = draft.blockingIssues[0]!;
      throw new DomainError(first.code, 422, first.detail, { issues: draft.blockingIssues });
    }

    if (!draft.callerEmail) {
      throw new DomainError(
        'NO_MEMBER_RECIPIENTS',
        422,
        'Tài khoản đang đăng nhập chưa có địa chỉ email hợp lệ trong tổ chức để nhận thư gửi thử',
      );
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`email.api_playground.test_send:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const since = new Date(ctx.now.getTime() - 60 * 60 * 1000);
    const { rows: recentRows } = await sql<{ n: number }>`
      SELECT pg_catalog.count(*)::integer AS n
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.source = ${PLAYGROUND_MAIL_SOURCE}
         AND m.created_at >= ${since}
    `.execute(ctx.trx);
    const sentInLastHour = Number(recentRows[0]?.n ?? 0);
    if (sentInLastHour >= EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP) {
      throw new DomainError(
        'PLAYGROUND_RATE_LIMITED',
        429,
        `Đã đạt giới hạn gửi thử ${EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP} email mỗi giờ cho tổ chức`,
      );
    }

    const testSubject = cleanHeaderText(`[TEST] ${draft.subject}`, 240);
    const mailPayload = {
      subject: testSubject,
      preheader: draft.preheader,
      locale: draft.locale,
      blocks: draft.blocks,
      fromName: draft.fromName,
      fromAddress: draft.fromAddress,
      ...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
      ...(draft.verifiedDomain
        ? { senderDomainId: draft.verifiedDomain.id, dkimSelector: draft.verifiedDomain.dkimSelector }
        : {}),
      orgName: draft.orgName,
    };

    const records = await batchCreateMailMessages(ctx, [
      {
        stream: 'transactional',
        source: PLAYGROUND_MAIL_SOURCE,
        ...(draft.templateId ? { sourceId: draft.templateId } : {}),
        templateKey: EMAIL_API_V1_TEMPLATE_KEY,
        to: draft.callerEmail,
        subject: testSubject,
        status: 'queued',
        messageIdDomain: draft.messageIdDomain,
        payload: mailPayload,
      },
    ]);

    const rec = records[0]!;
    const suppressed = rec.status === 'suppressed';
    const status: 'queued' | 'suppressed' = suppressed ? 'suppressed' : 'queued';

    ctx.audit({
      mode: input.mode,
      templateId: draft.templateId,
      templateSlug: draft.templateSlug,
      messageId: rec.id,
      status,
      suppressed,
    });

    return {
      messageId: rec.id,
      status,
      suppressed,
      toAddress: draft.callerEmail,
      fromAddress: draft.fromAddress,
      subject: testSubject,
      queuedAt: ctx.now.toISOString(),
    };
  },
});

export const apiPlaygroundQueries = [emailApiPlaygroundPreview];
export const apiPlaygroundCommands = [emailApiPlaygroundTestSend];
