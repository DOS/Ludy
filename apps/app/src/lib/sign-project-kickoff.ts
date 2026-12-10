// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for eSign Slice 27 (#7830): 1-click post-seal contract to Ludy Projects kickoff.
// Deterministic AI-off fallback builds a project name, description, and 1-to-1 kickoff tasks from
// confirmed envelope obligations and signed pricing_table deliverables with stable UUID idempotency keys.
// Strict ADR-0050: eSign never writes ludy_projects directly; the UI submits explicit human-confirmed RPCs
// to client.projects.create and client.projects.createTask.
import {
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  PROJECT_TASK_TITLE_MAX,
  type ProjectCreateInput,
  type ProjectTaskCreateInput,
  type SignEnvelopeObligationRecordContract,
  type SignPostSealProjectKickoff,
  type SignPricingTableComputed,
} from '@ludy/kernel-contract';
import { computeSuggestedDueDateIso } from './sign-pricing-invoice.ts';

export const SIGN_PROJECT_KICKOFF_MAX_TASKS = 20;

export interface SignProjectKickoffTaskDraft {
  id: string;
  selected: boolean;
  title: string;
  description: string;
  dueDate: string;
}

export interface SignProjectKickoffDraft {
  projectName: string;
  projectDescription: string;
  tasks: SignProjectKickoffTaskDraft[];
}

export interface BuildDeterministicProjectKickoffInput {
  envelope: {
    id: string;
    title: string;
    certificateCode?: string | null;
    completedAt?: string | null;
    createdAt: string;
  };
  buyerName: string | null;
  obligation: SignEnvelopeObligationRecordContract | null;
  pricingTable: SignPricingTableComputed | null;
  depositDueDays?: number | null;
  locale: 'vi' | 'en';
}

function cleanSingleLine(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return '';
  const collapsed = raw
    .replace(/\{\{|\}\}/g, '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, maxLen).trimEnd();
}

export function normalizeKickoffDateInput(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return '';
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return '';
  }
  return trimmed;
}

/**
 * Converts a YYYY-MM-DD local date into an RFC 3339 ISO datetime string (17:00 ICT / 10:00 UTC)
 * accepted by zProjectTaskCreate (`due: z.iso.datetime().optional()`).
 */
export function dueDateToProjectTaskDue(dueDate: string | null | undefined): string | undefined {
  const normalized = normalizeKickoffDateInput(dueDate);
  if (!normalized) return undefined;
  return `${normalized}T10:00:00.000Z`;
}

function fnv1a32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Produces a stable RFC 4122 v4-formatted UUID from an arbitrary seed string so retries
 * of the same kickoff attempt reuse identical `zId`-compliant idempotency keys.
 */
export function deterministicKickoffUuid(seed: string): string {
  const p1 = fnv1a32(`p1:${seed}`, 0x811c9dc5);
  const p2 = fnv1a32(`p2:${seed}`, 0x01000193);
  const p3 = fnv1a32(`p3:${seed}`, 0x9e3779b9);
  const p4 = fnv1a32(`p4:${seed}`, 0x85ebca6b);

  const bytes = new Uint8Array(16);
  const words = [p1, p2, p3, p4];
  for (let w = 0; w < 4; w += 1) {
    const val = words[w] ?? 0;
    bytes[w * 4] = (val >>> 24) & 0xff;
    bytes[w * 4 + 1] = (val >>> 16) & 0xff;
    bytes[w * 4 + 2] = (val >>> 8) & 0xff;
    bytes[w * 4 + 3] = val & 0xff;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function buildDeterministicProjectKickoffDraft(
  input: BuildDeterministicProjectKickoffInput,
): SignProjectKickoffDraft {
  const { envelope, buyerName, obligation, pricingTable, depositDueDays, locale } = input;
  const cleanTitle =
    cleanSingleLine(envelope.title, 160) || (locale === 'en' ? 'Signed contract' : 'Hợp đồng đã ký');
  const cleanBuyer = cleanSingleLine(buyerName ?? obligation?.counterpartyName ?? '', 100);
  const cleanCert = cleanSingleLine(envelope.certificateCode ?? '', 40);
  const effectiveDate = normalizeKickoffDateInput(obligation?.effectiveDate);
  const expiryDate = normalizeKickoffDateInput(obligation?.expiryDate);
  const suggestedDueDate =
    computeSuggestedDueDateIso(envelope.completedAt ?? envelope.createdAt, depositDueDays ?? null) ?? '';

  const projectName = cleanSingleLine(
    cleanBuyer && !cleanTitle.toLowerCase().includes(cleanBuyer.toLowerCase())
      ? `${cleanTitle} - ${cleanBuyer}`
      : cleanTitle,
    PROJECT_NAME_MAX,
  );

  const descParts: string[] = [];
  if (locale === 'en') {
    descParts.push(`Delivery project kicked off from signed contract: ${cleanTitle}`);
    if (cleanBuyer) descParts.push(`Counterparty: ${cleanBuyer}`);
    if (cleanCert) descParts.push(`Certificate: ${cleanCert}`);
    if (effectiveDate) descParts.push(`Effective: ${effectiveDate}`);
    if (expiryDate) descParts.push(`Expiry: ${expiryDate}`);
    if (pricingTable) descParts.push(`Package: ${cleanSingleLine(pricingTable.packageName, 120)}`);
  } else {
    descParts.push(`Dự án triển khai từ hợp đồng đã ký: ${cleanTitle}`);
    if (cleanBuyer) descParts.push(`Đối tác: ${cleanBuyer}`);
    if (cleanCert) descParts.push(`Mã chứng thực: ${cleanCert}`);
    if (effectiveDate) descParts.push(`Hiệu lực: ${effectiveDate}`);
    if (expiryDate) descParts.push(`Hết hạn: ${expiryDate}`);
    if (pricingTable) descParts.push(`Gói dịch vụ: ${cleanSingleLine(pricingTable.packageName, 120)}`);
  }
  const projectDescription = cleanSingleLine(descParts.join('. '), PROJECT_DESCRIPTION_MAX);

  const tasks: SignProjectKickoffTaskDraft[] = [];
  const seen = new Set<string>();
  const addTask = (titleRaw: string, descriptionRaw: string, dueDateRaw: string) => {
    if (tasks.length >= SIGN_PROJECT_KICKOFF_MAX_TASKS) return;
    const title = cleanSingleLine(titleRaw, PROJECT_TASK_TITLE_MAX);
    if (!title) return;
    const key = title.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push({
      id: `kickoff-task-${tasks.length + 1}`,
      selected: true,
      title,
      description: cleanSingleLine(descriptionRaw, 1000),
      dueDate: normalizeKickoffDateInput(dueDateRaw),
    });
  };

  // Only consume confirmed obligations (never auto-promote unconfirmed AI obligation proposals).
  if (obligation?.status === 'confirmed') {
    for (const item of obligation.obligations) {
      if (item.status === 'completed') continue;
      addTask(
        item.title,
        locale === 'en' ? `Milestone from contract ${cleanTitle}` : `Mốc nghĩa vụ từ hợp đồng ${cleanTitle}`,
        item.dueDate ?? '',
      );
    }
  }

  if (pricingTable) {
    const pkgName = cleanSingleLine(pricingTable.packageName, 120);
    if (pkgName) {
      addTask(
        locale === 'en' ? `Deliver package: ${pkgName}` : `Triển khai gói dịch vụ: ${pkgName}`,
        locale === 'en'
          ? `Core deliverable from signed pricing table (${cleanTitle})`
          : `Hạng mục chính theo bảng giá đã ký (${cleanTitle})`,
        suggestedDueDate || expiryDate,
      );
    }
    for (const addon of pricingTable.addons) {
      const addonName = cleanSingleLine(addon.name, 120);
      if (!addonName) continue;
      const qtySuffix = addon.qty > 1 ? ` (x${addon.qty})` : '';
      addTask(
        locale === 'en'
          ? `Deliver add-on: ${addonName}${qtySuffix}`
          : `Triển khai hạng mục bổ sung: ${addonName}${qtySuffix}`,
        locale === 'en'
          ? `Selected add-on from signed pricing table (${cleanTitle})`
          : `Tiện ích bổ sung theo bảng giá đã ký (${cleanTitle})`,
        expiryDate,
      );
    }
  }

  if (tasks.length === 0) {
    if (locale === 'en') {
      addTask(
        'Kick off and confirm delivery scope',
        `Confirm timeline and kickoff checklist for ${cleanTitle}`,
        suggestedDueDate,
      );
      addTask(
        'Complete delivery and handover acceptance',
        `Prepare acceptance deliverables for ${cleanTitle}`,
        expiryDate,
      );
    } else {
      addTask(
        'Khởi động và xác nhận phạm vi triển khai',
        `Xác nhận tiến độ và đầu mối thực hiện cho ${cleanTitle}`,
        suggestedDueDate,
      );
      addTask(
        'Bàn giao và nghiệm thu theo hợp đồng',
        `Hoàn tất bàn giao và biên bản nghiệm thu cho ${cleanTitle}`,
        expiryDate,
      );
    }
  }

  return {
    projectName,
    projectDescription,
    tasks,
  };
}

export function applyVyProjectKickoffSuggestion(
  current: SignProjectKickoffDraft,
  vyKickoff: SignPostSealProjectKickoff,
): SignProjectKickoffDraft {
  const nextName = cleanSingleLine(vyKickoff.projectName, PROJECT_NAME_MAX) || current.projectName;
  const nextDesc = cleanSingleLine(vyKickoff.projectDescription, PROJECT_DESCRIPTION_MAX) || current.projectDescription;
  const nextTasks: SignProjectKickoffTaskDraft[] = [];
  const seen = new Set<string>();

  for (const item of vyKickoff.tasks.slice(0, SIGN_PROJECT_KICKOFF_MAX_TASKS)) {
    const title = cleanSingleLine(item.title, PROJECT_TASK_TITLE_MAX);
    if (!title) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    nextTasks.push({
      id: `vy-task-${nextTasks.length + 1}`,
      selected: true,
      title,
      description: cleanSingleLine(item.description ?? '', 1000),
      dueDate: normalizeKickoffDateInput(item.dueDate ?? ''),
    });
  }

  return {
    projectName: nextName,
    projectDescription: nextDesc,
    tasks: nextTasks.length > 0 ? nextTasks : current.tasks,
  };
}

export function buildProjectCreatePayload(input: {
  envelopeId: string;
  attemptNonce: string;
  projectName: string;
  projectDescription: string;
}): ProjectCreateInput & { idempotencyKey: string } {
  const name = cleanSingleLine(input.projectName, PROJECT_NAME_MAX);
  const description = cleanSingleLine(input.projectDescription, PROJECT_DESCRIPTION_MAX);
  return {
    name,
    ...(description ? { description } : { description: null }),
    idempotencyKey: deterministicKickoffUuid(`sign-kickoff:project:${input.envelopeId}:${input.attemptNonce}`),
  };
}

export function buildProjectTaskCreatePayloads(input: {
  envelopeId: string;
  attemptNonce: string;
  projectId: string;
  tasks: ReadonlyArray<SignProjectKickoffTaskDraft>;
}): Array<ProjectTaskCreateInput & { idempotencyKey: string }> {
  const payloads: Array<ProjectTaskCreateInput & { idempotencyKey: string }> = [];
  for (let idx = 0; idx < input.tasks.length; idx += 1) {
    const task = input.tasks[idx];
    if (!task || !task.selected) continue;
    const title = cleanSingleLine(task.title, PROJECT_TASK_TITLE_MAX);
    if (!title) continue;
    const description = cleanSingleLine(task.description, 1000);
    const due = dueDateToProjectTaskDue(task.dueDate);
    payloads.push({
      projectId: input.projectId,
      title,
      ...(description ? { description } : {}),
      assigneePositionId: null,
      ...(due ? { due } : {}),
      idempotencyKey: deterministicKickoffUuid(
        `sign-kickoff:task:${input.envelopeId}:${input.attemptNonce}:${idx}:${title}`,
      ),
    });
  }
  return payloads;
}
