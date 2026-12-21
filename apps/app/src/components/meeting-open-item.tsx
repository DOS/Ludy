// SPDX-License-Identifier: AGPL-3.0-only
// The two small pieces of a numbered list of meeting facts, shared by the brief before a meeting (#3543, which the Today view of the day's meetings (#3955) shows inline) and the weekly card (#3949): the number a sentence of Vy cites, and the line of an
// open action item (its title, who it is with, whether it is accepted as a task and its status, and the day it is due). A person is named by the org's own names, never by an id.
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { briefItemDue, type SeriesOpenItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { memberLabel } from './meeting-results.tsx';
import { useMe } from './conversation-inbox.tsx';

const SUPPORTED_SERIES_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review'] as const;
type SupportedSeriesStatus = (typeof SUPPORTED_SERIES_STATUSES)[number];
const KNOWN_SERIES_STATUSES: ReadonlySet<string> = new Set(SUPPORTED_SERIES_STATUSES);

function isSupportedSeriesStatus(value: unknown): value is SupportedSeriesStatus {
  return typeof value === 'string' && KNOWN_SERIES_STATUSES.has(value);
}

/**
 * Sanitizes single-line display text for OpenItemLine:
 * strips C0/C1 controls, BiDi overrides/isolates, zero-width/invisible fillers,
 * and lone UTF-16 surrogates, normalizes NFC, and collapses whitespace.
 */
export function sanitizeOpenItemText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\r' || ch === '\n' || ch === '\t' || code === 0x0085 || code === 0x2028 || code === 0x2029) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFiller =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x17b4 ||
      code === 0x17b5 ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2064) ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0xe0000 && code <= 0xe007f);
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFiller) {
      out += ch;
    }
  }
  return out
    .replace(/\p{Cf}+/gu, '')
    .normalize('NFC')
    .replace(/\p{White_Space}+/gu, ' ')
    .trim();
}

function resolveSafeBriefItemDue(item: SeriesOpenItem): string | null {
  let raw: string | null;
  try {
    raw = briefItemDue(item);
  } catch {
    return null;
  }
  const clean = sanitizeOpenItemText(raw);
  return clean !== '' ? clean : null;
}

export const FactNumber = ({ n }: { n: number }) => (
  <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted px-1 text-xs text-muted-foreground">
    {n}
  </span>
);

// `lead` is a badge a list puts before the title (the weekly card's "open"); `kind` is a data attribute for tests of a list that mixes this line with others.
export function OpenItemLine({ n, item, testId, lead, kind }: { n: number; item: SeriesOpenItem; testId: string; lead?: ReactNode; kind?: string }) {
  const series = useTranslations('meetings.series');
  const { members } = useMe();
  const safeTitle = sanitizeOpenItemText(item.title);
  const safeWhoFallback = sanitizeOpenItemText(item.who);
  const safeSeat = sanitizeOpenItemText(item.assigneeSeat);
  const who = item.whoUserId
    ? sanitizeOpenItemText(memberLabel(members, item.whoUserId, safeWhoFallback)) || safeWhoFallback
    : safeSeat || safeWhoFallback;
  const statusKey = isSupportedSeriesStatus(item.taskStatus) ? item.taskStatus : null;
  const due = resolveSafeBriefItemDue(item);
  return (
    <li className="flex flex-wrap items-center gap-2" data-testid={testId} data-kind={kind} data-assigned={item.assigned}>
      <FactNumber n={n} />
      {lead}
      <span className="font-medium">{safeTitle}</span>
      {who !== '' && <span className="text-muted-foreground">{who}</span>}
      {item.assigned ? (
        statusKey !== null && <Badge variant="outline">{series(`status.${statusKey}`)}</Badge>
      ) : (
        <Badge variant="secondary">{series('unassigned')}</Badge>
      )}
      {due !== null && <span className="text-xs text-muted-foreground">{series('due', { date: due })}</span>}
    </li>
  );
}
