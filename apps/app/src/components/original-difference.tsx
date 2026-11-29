// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import type { InboxOriginal, OriginalExplain } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { orpc } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';

// What an original (XML) that arrived after the invoice was posted says differently from the posted document (#2376): every currency, total and line that differs, in fixed copy built from the figures code
// computed (the posted amount, the original's and the difference), then the finance coworker's words on what it means (three sentences at most, no figure in them, only when the model wrote them). A read:
// it has no button and changes nothing. Shown only for an original whose figures differ or whose signature is not verified. Not refetched on focus: a model call costs, and the server keeps the answer for a while.
type Explained = OriginalExplain['originals'][number];

const needsLook = (original: Pick<InboxOriginal, 'differs' | 'signature'>): boolean => original.differs || original.signature?.status !== 'verified';

function Difference({ original }: { original: Explained }) {
  const t = useTranslations('inboxDetail.originalDifference');
  const o = useTranslations('inboxDetail.originals');
  const f = useFormat();
  const difference = original.difference;
  const code = difference?.currencyCode ?? 'VND';
  const signature = original.signature?.status ?? null;
  const fieldName = (field: 'subtotal' | 'vat' | 'total') => (field === 'subtotal' ? t('field.subtotal') : field === 'vat' ? t('field.vat') : t('field.total'));
  const signed = (delta: string | null) => (delta === null ? null : delta.startsWith('-') ? f.money(delta, code) : `+${f.money(delta, code)}`);
  // Nothing differs in the figures: the file is still named, with its signature state (the reason it needs a look) or that the figures match.
  const nothing = !difference || (difference.currency === null && difference.fields.length === 0 && difference.lines.length === 0 && difference.linesComparison !== 'count');
  return (
    <li className="space-y-1" data-testid="original-difference-item">
      <p className="text-sm font-medium break-all text-foreground">{original.filename}</p>
      {signature !== 'verified' && (
        <p className="text-sm font-medium text-destructive" data-testid="original-difference-signature">
          {signature === 'unverified' ? o('signatureUnverified') : o('signatureNone')}
        </p>
      )}
      {difference && nothing && !original.differs && (
        <p className="text-xs text-muted-foreground" data-testid="original-difference-matches">
          {o('matches')}
        </p>
      )}
      {/* Flagged as differing when it arrived, but its stored reading cannot be compared any more: say so rather than show a name alone. */}
      {!difference && original.differs && (
        <p className="text-sm text-destructive" data-testid="original-difference-uncompared">
          {t('uncompared')}
        </p>
      )}
      {difference && !nothing && (
        <>
          {difference.currency !== null && (
            <p className="text-sm text-destructive" data-testid="original-difference-currency">
              {t('currency', { posted: difference.currency.posted, read: difference.currency.read })}
            </p>
          )}
          {difference.fields.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-sm text-foreground" data-testid="original-difference-fields">
              {difference.fields.map((d) => (
                <li key={d.field}>
                  {d.posted === null ? t('fieldNoPosted', { field: fieldName(d.field), read: f.money(d.read, code) }) : t('fieldRow', { field: fieldName(d.field), posted: f.money(d.posted, code), read: f.money(d.read, code), delta: signed(d.delta) ?? '' })}
                </li>
              ))}
            </ul>
          )}
          {difference.linesComparison === 'same_count' && difference.lines.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-sm text-foreground" data-testid="original-difference-lines">
              {difference.lines.map((l) => (
                <li key={l.lineNo}>{t('lineRow', { no: String(l.lineNo), posted: f.money(l.posted, code), read: f.money(l.read, code), delta: signed(l.delta) ?? '' })}</li>
              ))}
            </ul>
          )}
          {difference.linesComparison === 'count' && difference.lineCounts !== null && (
            <p className="text-sm text-foreground" data-testid="original-difference-line-count">
              {difference.lineCounts.posted === difference.lineCounts.read ? t('linesNumbers') : t('linesCount', { posted: f.number(difference.lineCounts.posted), read: f.number(difference.lineCounts.read) })}
            </p>
          )}
          {difference.linesComparison === 'not_compared' && difference.currency === null && <p className="text-xs text-muted-foreground">{t('linesNotCompared')}</p>}
        </>
      )}
    </li>
  );
}

export function OriginalDifference({ proposalId, originals }: { proposalId: string; originals: readonly Pick<InboxOriginal, 'differs' | 'signature'>[] }) {
  const t = useTranslations('inboxDetail.originalDifference');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const enabled = originals.some(needsLook);
  const explain = useQuery({ ...orpc.originals.explain.queryOptions({ input: { proposalId, lang } }), enabled, retry: false, staleTime: 5 * 60_000, refetchOnWindowFocus: false });
  const data = explain.data;
  if (!enabled || !data) return null;
  // Every original that needs a look is named, whatever its figures say.
  const shown = data.originals.filter(needsLook);
  if (shown.length === 0 && data.note === '') return null;
  return (
    <Card className="mb-4 block space-y-3 p-4" data-testid="original-difference-card">
      <div>
        <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
        <p className="text-xs text-subtle-foreground">{t('hint')}</p>
      </div>
      <ul className="space-y-3">
        {shown.map((o) => (
          <Difference key={o.fileId} original={o} />
        ))}
      </ul>
      {data.note !== '' && (
        <div data-testid="original-difference-note">
          <p className="text-sm text-foreground" data-testid="original-difference-note-text">
            {data.note}
          </p>
          <p className="mt-1 text-xs text-subtle-foreground">{t('noteAi')}</p>
        </div>
      )}
    </Card>
  );
}
