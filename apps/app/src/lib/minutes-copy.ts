// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic plain-text minutes formatter for 1-click copy inside the Quick-Send Minutes sheet (#8747).
// Works 100% with AI off using only already-loaded meeting results and action items.
import type { MeetingLanguage } from '@ludy/kernel-contract';

export interface MinutesCopyItem {
  title: string;
  who?: string | null | undefined;
  when?: string | null | undefined;
  whenDate?: string | null | undefined;
}

export interface MinutesCopyInput {
  title: string;
  language?: MeetingLanguage | undefined;
  published: boolean;
  summary: string | null | undefined;
  decisions: readonly string[];
  items: readonly MinutesCopyItem[];
}

const LABELS = {
  vi: {
    draftTag: '(Bản nháp)',
    summary: 'Tóm tắt',
    decisions: 'Quyết định',
    items: 'Việc cần làm',
    due: 'Hạn',
  },
  en: {
    draftTag: '(Draft)',
    summary: 'Summary',
    decisions: 'Decisions',
    items: 'Action items',
    due: 'Due',
  },
} as const;

function formatDue(item: MinutesCopyItem, lang: MeetingLanguage): string | null {
  const date = item.whenDate?.trim() ?? '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return lang === 'vi' ? date.split('-').reverse().join('/') : date;
  }
  const when = item.when?.trim() ?? '';
  return when !== '' ? when : null;
}

export function formatMinutesPlainText(input: MinutesCopyInput): string {
  const lang: MeetingLanguage = input.language === 'en' ? 'en' : 'vi';
  const labels = LABELS[lang];
  const headingTitle = input.title.trim();
  const blocks: string[] = [];

  if (headingTitle !== '') {
    blocks.push(input.published ? headingTitle : `${headingTitle} ${labels.draftTag}`);
  }

  const summary = input.summary?.trim() ?? '';
  if (summary !== '') {
    blocks.push(`${labels.summary}:\n${summary}`);
  }

  const decisions = input.decisions.map((d) => d.trim()).filter((d) => d !== '');
  if (decisions.length > 0) {
    blocks.push(`${labels.decisions}:\n${decisions.map((d, i) => `${i + 1}. ${d}`).join('\n')}`);
  }

  const formattedItems = input.items
    .map((item) => {
      const title = item.title.trim();
      if (title === '') return null;
      const meta: string[] = [];
      const who = item.who?.trim() ?? '';
      if (who !== '') meta.push(who);
      const due = formatDue(item, lang);
      if (due !== null) meta.push(`${labels.due}: ${due}`);
      return meta.length > 0 ? `${title} (${meta.join(' · ')})` : title;
    })
    .filter((line): line is string => line !== null);

  if (formattedItems.length > 0) {
    blocks.push(`${labels.items}:\n${formattedItems.map((line, i) => `${i + 1}. ${line}`).join('\n')}`);
  }

  return blocks.join('\n\n');
}
