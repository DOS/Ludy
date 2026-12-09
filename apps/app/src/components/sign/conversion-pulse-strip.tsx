// SPDX-License-Identifier: AGPL-3.0-only
// Compact Conversion Pulse strip, >48h stuck filter toggle, 1-tap Zalo nudge & collapsible Vy 3-line brief (Slice 24, #7786).
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import type {
  SignEnvelopePulseResult,
  SignPipelinePulseBriefResult,
  SignPulseStuckDeal,
  SignPulseWindowDays,
} from '../../lib/sign-api.ts';

export function buildLocalPulseBriefLines(
  pulse: SignEnvelopePulseResult,
  locale: 'vi' | 'en',
): string[] {
  const isEn = locale === 'en';
  if (pulse.sentCount === 0 && pulse.stuckViewed48hCount === 0) {
    return [
      isEn
        ? `No sent contracts in the last ${pulse.windowDays} days yet.`
        : `Chưa có tài liệu nào được gửi ký trong ${pulse.windowDays} ngày qua.`,
    ];
  }
  const lines: string[] = [];
  if (pulse.sentCount > 0 && pulse.conversionRatePct !== null) {
    const medianPart =
      pulse.medianTurnaroundHours !== null
        ? isEn
          ? ` (median ${pulse.medianTurnaroundHours}h).`
          : ` (trung vị ${pulse.medianTurnaroundHours} giờ).`
        : '.';
    lines.push(
      isEn
        ? `${pulse.windowDays}-day conversion is ${pulse.conversionRatePct}% (${pulse.completedCount}/${pulse.sentCount} signed)${medianPart}`
        : `Tỷ lệ ký ${pulse.windowDays} ngày đạt ${pulse.conversionRatePct}% (${pulse.completedCount}/${pulse.sentCount} đã ký)${medianPart}`,
    );
  }
  if (pulse.stuckViewed48hCount === 0) {
    lines.push(
      isEn
        ? 'No opened envelopes have waited more than 48 hours without signing.'
        : 'Không có tài liệu nào đã xem quá 48 giờ mà chưa ký.',
    );
    return lines.slice(0, 3);
  }
  lines.push(
    isEn
      ? `${pulse.stuckViewed48hCount} opened envelope(s) waited over 48 hours - copy a 1-tap Zalo reminder.`
      : `Có ${pulse.stuckViewed48hCount} tài liệu đã xem quá 48 giờ chưa ký - chép tin nhắc Zalo 1 chạm.`,
  );
  const top = pulse.topStuckDeals[0];
  if (top) {
    lines.push(
      isEn
        ? `Follow up first: "${top.title}" (${top.hoursSinceViewed}h since viewed).`
        : `Ưu tiên nhắc trước: "${top.title}" (đã xem ${top.hoursSinceViewed} giờ).`,
    );
  }
  return lines.slice(0, 3);
}

export interface SignConversionPulseStripProps {
  pulse: SignEnvelopePulseResult | null | undefined;
  windowDays: SignPulseWindowDays;
  onWindowChange: (next: SignPulseWindowDays) => void;
  stuckOnly: boolean;
  onToggleStuckOnly: () => void;
  briefOpen: boolean;
  onToggleBriefOpen: () => void;
  canAskVy: boolean;
  canCopyZalo: boolean;
  vyBrief: SignPipelinePulseBriefResult | null;
  vyBriefPending: boolean;
  onRequestVyBrief: () => void;
  onCopyZaloNudge: (deal: SignPulseStuckDeal) => void;
  pendingZaloEnvelopeId?: string | null | undefined;
}

export function SignConversionPulseStrip({
  pulse,
  windowDays,
  onWindowChange,
  stuckOnly,
  onToggleStuckOnly,
  briefOpen,
  onToggleBriefOpen,
  canAskVy,
  canCopyZalo,
  vyBrief,
  vyBriefPending,
  onRequestVyBrief,
  onCopyZaloNudge,
  pendingZaloEnvelopeId,
}: SignConversionPulseStripProps) {
  const t = useTranslations('sign');
  const locale = useLocale();
  const f = useFormat();
  const activeLang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const aiAvailability = useAiAvailability('sign', { enabled: canAskVy && briefOpen });

  const stuckCount = pulse?.stuckViewed48hCount ?? 0;
  const conversionText =
    pulse && pulse.conversionRatePct !== null ? `${pulse.conversionRatePct}%` : '-';
  const turnaroundText =
    pulse && pulse.medianTurnaroundHours !== null
      ? t('pulse.hoursValue', { hours: pulse.medianTurnaroundHours })
      : '-';

  const matchingVyBrief =
    vyBrief &&
    vyBrief.lines.length > 0 &&
    vyBrief.language === activeLang &&
    vyBrief.windowDays === windowDays
      ? vyBrief
      : null;

  const briefLines = matchingVyBrief
    ? matchingVyBrief.lines
    : pulse
      ? buildLocalPulseBriefLines(pulse, activeLang)
      : [t('pulse.loadingBrief')];

  const topDeals = pulse?.topStuckDeals.slice(0, 5) ?? [];

  return (
    <section
      aria-label={t('pulse.sectionLabel')}
      data-testid="sign-conversion-pulse-strip"
      className="space-y-2 rounded-xl border border-border bg-card px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <div className="inline-flex items-center gap-1" role="group" aria-label={t('pulse.windowGroupLabel')}>
            {([30, 90] as const).map((days) => {
              const active = windowDays === days;
              return (
                <button
                  key={days}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onWindowChange(days)}
                  data-testid={`sign-pulse-window-${days}`}
                  className={cn(
                    'rounded-md px-2 py-1 text-xs font-medium transition-colors max-md:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
                    active
                      ? 'bg-primary/10 text-primary'
                      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  )}
                >
                  {t('pulse.windowDays', { days: String(days) })}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5" data-testid="sign-pulse-conversion">
            <span className="text-muted-foreground">{t('pulse.conversionLabel')}</span>
            <span className="font-semibold tabular-nums text-foreground">{conversionText}</span>
          </div>

          <div className="flex items-center gap-1.5" data-testid="sign-pulse-turnaround">
            <span className="text-muted-foreground">{t('pulse.medianTurnaroundLabel')}</span>
            <span className="font-semibold tabular-nums text-foreground">{turnaroundText}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={stuckOnly}
            onClick={onToggleStuckOnly}
            data-testid="sign-pulse-stuck-toggle"
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors max-md:min-h-11 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
              stuckOnly
                ? 'border-primary/60 bg-primary/10 text-primary'
                : stuckCount > 0
                  ? 'border-warning/50 bg-warning/10 text-foreground hover:bg-warning/15'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted/40 hover:text-foreground',
            )}
          >
            <span>{t('pulse.stuckFilterLabel')}</span>
            <Badge variant={stuckCount > 0 ? 'warning' : 'secondary'} className="tabular-nums">
              {stuckCount}
            </Badge>
          </button>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={briefOpen}
            onClick={onToggleBriefOpen}
            data-testid="sign-pulse-brief-toggle"
            className="text-xs max-md:min-h-11"
          >
            {briefOpen ? t('pulse.hideBrief') : t('pulse.showBrief')}
          </Button>
        </div>
      </div>

      {briefOpen ? (
        <div
          data-testid="sign-pulse-brief-card"
          className="space-y-2.5 border-t border-border pt-2.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('pulse.briefTitle')}
                </span>
                <Badge variant={matchingVyBrief?.source === 'ai' ? 'secondary' : 'outline'}>
                  {matchingVyBrief?.source === 'ai'
                    ? t('pulse.briefAiBadge')
                    : t('pulse.briefDeterministicBadge')}
                </Badge>
                {canAskVy &&
                (aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop') ? (
                  <span className="text-xs text-muted-foreground">{t('pulse.briefAiOffHint')}</span>
                ) : null}
              </div>
              <ul
                data-testid="sign-pulse-brief-lines"
                className="space-y-0.5 text-xs text-foreground"
              >
                {briefLines.slice(0, 3).map((line, idx) => (
                  <li key={idx}>{line}</li>
                ))}
              </ul>
            </div>

            {canAskVy ? (
              <AiActionButton
                aiModule="sign"
                data-testid="sign-pulse-brief-vy-btn"
                size="sm"
                variant="outline"
                className="shrink-0 max-md:min-h-11"
                loading={vyBriefPending}
                onClick={onRequestVyBrief}
              >
                {vyBriefPending ? t('pulse.briefVyLoading') : t('pulse.briefVyButton')}
              </AiActionButton>
            ) : null}
          </div>

          {topDeals.length > 0 ? (
            <ul
              data-testid="sign-pulse-top-stuck-list"
              className="divide-y divide-border rounded-lg border border-border bg-background/60"
            >
              {topDeals.map((deal) => (
                <li
                  key={deal.envelopeId}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">{deal.title}</p>
                    <p className="truncate text-muted-foreground">
                      <span>{deal.stuckSignerName}</span>
                      {' · '}
                      <span className="tabular-nums">
                        {t('pulse.viewedHoursAgo', { hours: String(deal.hoursSinceViewed) })}
                      </span>
                      {deal.dealValue !== null ? (
                        <>
                          {' · '}
                          <span className="font-mono tabular-nums text-foreground">
                            {f.money(deal.dealValue, deal.currency)}
                          </span>
                        </>
                      ) : null}
                    </p>
                  </div>
                  {canCopyZalo ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="shrink-0 max-md:min-h-11"
                      loading={pendingZaloEnvelopeId === deal.envelopeId}
                      disabled={pendingZaloEnvelopeId !== null && pendingZaloEnvelopeId !== undefined}
                      onClick={() => onCopyZaloNudge(deal)}
                      data-testid={`sign-pulse-zalo-nudge-${deal.envelopeId}`}
                    >
                      {t('pulse.zaloNudgeButton')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
