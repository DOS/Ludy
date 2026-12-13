// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 78 (#8473): contract number register drawer, opened from the contract vault bar.
// Reads envelopes through the existing list API (bounded paging, says when the list is cut short),
// parses the contract number from each title, groups by year and kind, flags duplicates and gaps,
// suggests the next number per kind for this year and exports a formula-safe UTF-8 CSV for the
// accountant. For an envelope with no number, a keyword map proposes the kind code (AI off) and Vy can
// propose one through the existing metered folder suggestion; the person confirms the kind.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { downloadSignAnalyticsCsv } from '../../lib/sign-analytics-csv.ts';
import { signApi, type SignFolderSuggestResult } from '../../lib/sign-api.ts';
import {
  SIGN_CONTRACT_KIND_CODES,
  SIGN_NUMBERING_DEFAULT_PATTERN,
  buildNumberRegister,
  buildNumberRegisterCsv,
  compileNumberPattern,
  currentVnYear,
  fetchNumberingEnvelopes,
  kindCodeFromFolderSuggestion,
  loadNumberingSettings,
  normalizeOrgCode,
  numberRegisterCsvFilename,
  numberingVisibilityLimited,
  saveNumberingSettings,
  suggestKindCodeFromText,
  suggestNextContractNumber,
  type SignNumberRegister,
  type SignNumberingEnvelope,
  type SignNumberingSettings,
} from '../../lib/sign-contract-numbering.ts';
import { useSignViewerRole } from '../../lib/sign-viewer-role.ts';

const UNNUMBERED_SHOWN = 20;
const GAPS_SHOWN = 30;

const STATUS_BADGE_VARIANT: Record<string, 'secondary' | 'warning' | 'success' | 'destructive' | 'outline'> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
};

export interface VyKindSuggestion {
  ai: SignFolderSuggestResult['ai'];
  code: string | null;
  fromSuggestion: boolean;
  reason: string;
}

export interface SignNumberRegisterPanelProps {
  settings: SignNumberingSettings;
  onSettingsChange: (next: SignNumberingSettings) => void;
  envelopes: readonly SignNumberingEnvelope[];
  truncated: boolean;
  isLoading: boolean;
  error: string | null;
  year: number;
  canAskVy: boolean;
  vySuggestions: Readonly<Record<string, VyKindSuggestion>>;
  vyPendingId: string | null;
  onAskVy: (envelope: SignNumberingEnvelope) => void;
  onExportCsv: (register: SignNumberRegister) => void;
  /** The list is filtered for this person (not owner or admin), so HR contracts others created are missing. */
  limitedVisibility?: boolean | undefined;
  /** A failed Vy kind suggestion, shown apart from the CSV export error. */
  vyError?: string | null | undefined;
}

/** The register content, without the sheet around it (rendered on its own in tests). */
export function SignNumberRegisterPanel({
  settings,
  onSettingsChange,
  envelopes,
  truncated,
  isLoading,
  error,
  year,
  canAskVy,
  vySuggestions,
  vyPendingId,
  onAskVy,
  onExportCsv,
  limitedVisibility = false,
  vyError = null,
}: SignNumberRegisterPanelProps) {
  const t = useTranslations('sign');
  const [patternDraft, setPatternDraft] = useState(settings.pattern);
  const [confirmedKinds, setConfirmedKinds] = useState<Record<string, string>>({});

  useEffect(() => {
    setPatternDraft(settings.pattern);
  }, [settings.pattern]);

  const patternValid = compileNumberPattern(patternDraft) !== null;
  const register = useMemo(() => buildNumberRegister(envelopes, settings.pattern), [envelopes, settings.pattern]);

  const kindsSeen = useMemo(() => {
    const kinds = new Set<string>();
    for (const group of register.groups) kinds.add(group.kind);
    return [...kinds].sort((a, b) => a.localeCompare(b, 'vi'));
  }, [register]);

  const kindOptions = useMemo(() => {
    const all = new Set<string>([...SIGN_CONTRACT_KIND_CODES, ...kindsSeen]);
    return [...all];
  }, [kindsSeen]);

  const years = useMemo(() => [...new Set(register.groups.map((g) => g.year))], [register]);

  const handlePatternChange = (value: string) => {
    setPatternDraft(value);
    if (compileNumberPattern(value)) onSettingsChange({ ...settings, pattern: value });
  };

  return (
    <div className="space-y-4" data-testid="sign-number-register-panel">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="sign-numbering-pattern">{t('numbering.patternLabel')}</Label>
          <Input
            id="sign-numbering-pattern"
            value={patternDraft}
            maxLength={60}
            className="min-h-11 font-mono"
            aria-invalid={!patternValid}
            aria-describedby="sign-numbering-pattern-hint"
            onChange={(e) => handlePatternChange(e.target.value)}
            data-testid="sign-numbering-pattern-input"
          />
          <p id="sign-numbering-pattern-hint" className="text-xs text-muted-foreground">
            {t('numbering.patternHint', {
              seqToken: '{seq:02}',
              yearToken: '{year}',
              kindToken: '{kind}',
              orgToken: '{org}',
              defaultPattern: SIGN_NUMBERING_DEFAULT_PATTERN,
            })}
          </p>
          {!patternValid ? (
            <p className="text-xs text-destructive" role="alert" data-testid="sign-numbering-pattern-invalid">
              {t('numbering.patternInvalid')}
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor="sign-numbering-org-code">{t('numbering.orgCodeLabel')}</Label>
          <Input
            id="sign-numbering-org-code"
            value={settings.orgCode}
            maxLength={16}
            className="min-h-11 font-mono uppercase"
            aria-describedby="sign-numbering-org-code-hint"
            onChange={(e) => onSettingsChange({ ...settings, orgCode: normalizeOrgCode(e.target.value) })}
            data-testid="sign-numbering-org-code-input"
          />
          <p id="sign-numbering-org-code-hint" className="text-xs text-muted-foreground">
            {t('numbering.orgCodeHint')}
          </p>
        </div>
      </div>

      {error ? <ErrorText>{error}</ErrorText> : null}
      {/* Kept mounted so screen readers hear the loading text when it appears and when it clears. */}
      <p
        className={isLoading ? 'text-sm text-muted-foreground' : 'sr-only'}
        role="status"
        data-testid="sign-numbering-loading"
      >
        {isLoading ? t('numbering.loading') : null}
      </p>
      {truncated ? (
        <Alert data-testid="sign-numbering-truncated">
          <AlertDescription>{t('numbering.truncated', { count: String(envelopes.length) })}</AlertDescription>
        </Alert>
      ) : null}
      {limitedVisibility ? (
        <Alert data-testid="sign-numbering-visibility-hint">
          <AlertDescription>{t('numbering.visibilityHint')}</AlertDescription>
        </Alert>
      ) : null}
      {vyError ? (
        <div data-testid="sign-numbering-vy-error">
          <ErrorText>{vyError}</ErrorText>
        </div>
      ) : null}

      {!isLoading && !error ? (
        <div
          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
          data-testid="sign-numbering-summary"
        >
          <Badge variant="secondary">{t('numbering.numberedCount', { count: register.numberedCount })}</Badge>
          <Badge variant={register.duplicateCount > 0 ? 'destructive' : 'outline'}>
            {t('numbering.duplicateCount', { count: register.duplicateCount })}
          </Badge>
          <Badge variant={register.gapCount > 0 ? 'warning' : 'outline'}>
            {t('numbering.gapCount', { count: register.gapCount })}
          </Badge>
          <Badge variant="outline">{t('numbering.unnumberedCount', { count: register.unnumbered.length })}</Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto min-h-11"
            disabled={register.numberedCount === 0}
            onClick={() => onExportCsv(register)}
            data-testid="sign-numbering-export-csv"
          >
            {t('numbering.exportCsv')}
          </Button>
        </div>
      ) : null}

      {kindsSeen.length > 0 ? (
        <section className="space-y-2" aria-labelledby="sign-numbering-next-heading">
          <h3 id="sign-numbering-next-heading" className="text-sm font-semibold text-foreground">
            {t('numbering.nextHeading', { year: String(year) })}
          </h3>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {kindsSeen.map((kind) => {
              const next = suggestNextContractNumber(register, { kind, year, org: settings.orgCode }, settings.pattern);
              return (
                <li key={kind} data-testid={`sign-numbering-next-${kind}`}>
                  {next ? (
                    <CopyField
                      value={next.number}
                      label={t('numbering.nextLabel', { kind })}
                      copyLabel={t('numbering.copy')}
                      copiedLabel={t('numbering.copied')}
                      copyAriaLabel={t('numbering.copyAria', { number: next.number })}
                      buttonClassName="min-h-11"
                      inputClassName="min-h-11"
                    />
                  ) : (
                    <p className="text-xs text-muted-foreground" data-testid={`sign-numbering-next-cap-${kind}`}>
                      {t('numbering.seqCapHint', { kind, year: String(year) })}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {!isLoading && !error && register.numberedCount === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="sign-numbering-empty">
          {t('numbering.empty')}
        </p>
      ) : null}

      {years.map((groupYear) => (
        <section key={groupYear} className="space-y-2" aria-labelledby={`sign-numbering-year-${groupYear}`}>
          <h3 id={`sign-numbering-year-${groupYear}`} className="text-sm font-semibold text-foreground">
            {t('numbering.yearHeading', { year: String(groupYear) })}
          </h3>
          {register.groups
            .filter((g) => g.year === groupYear)
            .map((group) => (
              <div
                key={`${group.year}-${group.kind}`}
                className="space-y-2 rounded-lg border border-border p-3"
                data-testid={`sign-numbering-group-${group.year}-${group.kind}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-semibold text-foreground">{group.kind}</span>
                  <span className="text-xs text-muted-foreground">
                    {t('numbering.groupMeta', { count: group.entries.length, max: String(group.maxSeq) })}
                  </span>
                </div>
                <ul className="space-y-1.5">
                  {group.entries.map((entry) => (
                    <li
                      key={entry.id}
                      className="flex flex-wrap items-center gap-2 text-sm"
                      data-testid={`sign-numbering-entry-${entry.id}`}
                    >
                      <span className="font-mono font-medium tabular-nums text-foreground">{entry.number.raw}</span>
                      {/* Wrapped, not cut off, so a long title stays readable without a hover tooltip. */}
                      <span
                        className="min-w-0 flex-1 break-words text-muted-foreground"
                        data-testid={`sign-numbering-entry-title-${entry.id}`}
                      >
                        {entry.title}
                      </span>
                      <Badge variant={STATUS_BADGE_VARIANT[entry.status] ?? 'outline'}>
                        {Object.hasOwn(STATUS_BADGE_VARIANT, entry.status)
                          ? t(`statuses.${entry.status}` as 'statuses.draft')
                          : entry.status}
                      </Badge>
                      {entry.duplicate ? (
                        <Badge variant="destructive" data-testid={`sign-numbering-duplicate-${entry.id}`}>
                          {t('numbering.duplicateBadge')}
                        </Badge>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {group.gapCount > 0 ? (
                  <p className="text-xs text-warning" data-testid={`sign-numbering-gaps-${group.year}-${group.kind}`}>
                    {t('numbering.gapsLabel', { list: group.gaps.slice(0, GAPS_SHOWN).join(', ') })}
                    {group.gapCount > Math.min(group.gaps.length, GAPS_SHOWN)
                      ? ` ${t('numbering.gapsMore', { count: group.gapCount - Math.min(group.gaps.length, GAPS_SHOWN) })}`
                      : ''}
                  </p>
                ) : null}
              </div>
            ))}
        </section>
      ))}

      {register.unnumbered.length > 0 ? (
        <section className="space-y-2" aria-labelledby="sign-numbering-unnumbered-heading">
          <h3 id="sign-numbering-unnumbered-heading" className="text-sm font-semibold text-foreground">
            {t('numbering.unnumberedHeading')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('numbering.unnumberedHint')}</p>
          <ul className="space-y-2">
            {register.unnumbered.slice(0, UNNUMBERED_SHOWN).map((env) => {
              const ruleCode = suggestKindCodeFromText(env.title);
              const vy = vySuggestions[env.id];
              const confirmed = confirmedKinds[env.id] ?? '';
              const selectId = `sign-numbering-kind-${env.id}`;
              const next = confirmed
                ? suggestNextContractNumber(register, { kind: confirmed, year, org: settings.orgCode }, settings.pattern)
                : null;
              return (
                <li
                  key={env.id}
                  className="space-y-2 rounded-lg border border-border p-3"
                  data-testid={`sign-numbering-unnumbered-${env.id}`}
                >
                  <p
                    className="break-words text-sm font-medium text-foreground"
                    data-testid={`sign-numbering-unnumbered-title-${env.id}`}
                  >
                    {env.title}
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="flex-1 space-y-1">
                      <Label htmlFor={selectId}>{t('numbering.kindLabel')}</Label>
                      <NativeSelect
                        id={selectId}
                        value={confirmed}
                        className="min-h-11 w-full"
                        onChange={(e) => setConfirmedKinds((prev) => ({ ...prev, [env.id]: e.target.value }))}
                        data-testid={`sign-numbering-kind-select-${env.id}`}
                      >
                        <NativeSelectOption value="">{t('numbering.kindNone')}</NativeSelectOption>
                        {kindOptions.map((code) => (
                          <NativeSelectOption key={code} value={code}>
                            {code}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    {canAskVy ? (
                      <AiActionButton
                        aiModule="sign"
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        loading={vyPendingId === env.id}
                        disabled={vyPendingId !== null}
                        onClick={() => onAskVy(env)}
                        data-testid={`sign-numbering-ask-vy-${env.id}`}
                      >
                        {vyPendingId === env.id ? t('numbering.askingVy') : t('numbering.askVy')}
                      </AiActionButton>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {ruleCode ? (
                      <>
                        <span data-testid={`sign-numbering-rule-${env.id}`}>
                          {t('numbering.ruleSuggested', { code: ruleCode })}
                        </span>
                        {confirmed !== ruleCode ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11"
                            onClick={() => setConfirmedKinds((prev) => ({ ...prev, [env.id]: ruleCode }))}
                            data-testid={`sign-numbering-use-rule-${env.id}`}
                          >
                            {t('numbering.useSuggestion', { code: ruleCode })}
                          </Button>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                  {/* A polite live region kept mounted, so the Vy answer is read out when it arrives. */}
                  <div aria-live="polite" data-testid={`sign-numbering-vy-live-${env.id}`}>
                    {vy ? (
                      <div
                        className="space-y-1 rounded-md border border-dashed border-proposal bg-proposal/10 p-2 text-xs"
                        data-testid={`sign-numbering-vy-${env.id}`}
                      >
                        {vy.ai === 'used' && vy.code && vy.fromSuggestion ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="proposal">{t('numbering.vyBadge')}</Badge>
                            <span className="font-medium text-foreground">{t('numbering.vySuggested', { code: vy.code })}</span>
                            {confirmed !== vy.code ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11"
                                onClick={() => {
                                  const code = vy.code;
                                  if (code) setConfirmedKinds((prev) => ({ ...prev, [env.id]: code }));
                                }}
                                data-testid={`sign-numbering-use-vy-${env.id}`}
                              >
                                {t('numbering.useSuggestion', { code: vy.code })}
                              </Button>
                            ) : null}
                          </div>
                        ) : (
                          <p className="text-muted-foreground">
                            {vy.ai === 'off'
                              ? t('numbering.vyOff')
                              : vy.ai === 'budget'
                                ? t('numbering.vyBudget')
                                : vy.ai === 'busy'
                                  ? t('numbering.vyBusy')
                                  : vy.ai === 'failed'
                                    ? t('numbering.vyFailed')
                                    : t('numbering.vyNoCode')}
                          </p>
                        )}
                        {vy.ai === 'used' && vy.reason ? <p className="text-muted-foreground">{vy.reason}</p> : null}
                      </div>
                    ) : null}
                  </div>
                  {confirmed && !next ? (
                    <p className="text-xs text-muted-foreground" data-testid={`sign-numbering-unnumbered-cap-${env.id}`}>
                      {t('numbering.seqCapHint', { kind: confirmed, year: String(year) })}
                    </p>
                  ) : null}
                  {next ? (
                    <div data-testid={`sign-numbering-unnumbered-next-${env.id}`}>
                      <CopyField
                        value={next.number}
                        label={t('numbering.nextLabel', { kind: confirmed })}
                        copyLabel={t('numbering.copy')}
                        copiedLabel={t('numbering.copied')}
                        copyAriaLabel={t('numbering.copyAria', { number: next.number })}
                        buttonClassName="min-h-11"
                        inputClassName="min-h-11"
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {register.unnumbered.length > UNNUMBERED_SHOWN ? (
            <p className="text-xs text-muted-foreground">
              {t('numbering.unnumberedMore', { count: register.unnumbered.length - UNNUMBERED_SHOWN })}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

export interface SignNumberRegisterDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  canAskVy?: boolean | undefined;
}

export function SignNumberRegisterDrawer({ open, onOpenChange, slug, canAskVy = true }: SignNumberRegisterDrawerProps) {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const locale = useLocale();
  const [settings, setSettings] = useState<SignNumberingSettings>(() => loadNumberingSettings(slug));
  const [vySuggestions, setVySuggestions] = useState<Record<string, VyKindSuggestion>>({});
  const [vyPendingId, setVyPendingId] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const viewerRole = useSignViewerRole(slug, open);

  useEffect(() => {
    if (!open) return;
    setSettings(loadNumberingSettings(slug));
    // A Vy error from an earlier visit is stale once the drawer opens again.
    setVyError(null);
  }, [open, slug]);

  const envelopesQuery = useQuery({
    queryKey: ['sign', 'numbering', 'envelopes', slug],
    queryFn: async () => fetchNumberingEnvelopes((input) => signApi.listEnvelopes(input)),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });

  const vyMutation = useMutation({
    mutationFn: async (env: SignNumberingEnvelope) => {
      const res = await signApi.suggestFolder({ envelopeId: env.id, language: locale === 'en' ? 'en' : 'vi' });
      return { env, res };
    },
    onMutate: (env) => {
      setVyError(null);
      setVyPendingId(env.id);
    },
    onSuccess: ({ env, res }) => {
      // The folder name is tainted text: it only feeds the keyword map, and the person confirms the kind.
      const mapped = kindCodeFromFolderSuggestion(res.ai === 'used' ? res.suggestedName : null, env.title);
      setVySuggestions((prev) => ({
        ...prev,
        [env.id]: { ai: res.ai, code: mapped.code, fromSuggestion: mapped.fromSuggestion, reason: res.reason },
      }));
    },
    onError: (err) => setVyError(errorMessage(err)),
    onSettled: () => setVyPendingId(null),
  });

  const handleSettingsChange = (next: SignNumberingSettings) => {
    setSettings(next);
    saveNumberingSettings(slug, next);
  };

  const handleExport = (register: SignNumberRegister) => {
    setExportError(null);
    try {
      const csv = buildNumberRegisterCsv(register, {
        headers: {
          year: t('numbering.csvYear'),
          kind: t('numbering.csvKind'),
          seq: t('numbering.csvSeq'),
          number: t('numbering.csvNumber'),
          title: t('numbering.csvTitle'),
          status: t('numbering.csvStatus'),
          createdAt: t('numbering.csvCreatedAt'),
          note: t('numbering.csvNote'),
        },
        duplicate: t('numbering.csvDuplicate'),
        gap: t('numbering.csvGap'),
        status: (status) => (Object.hasOwn(STATUS_BADGE_VARIANT, status) ? t(`statuses.${status}` as 'statuses.draft') : status),
      });
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      downloadSignAnalyticsCsv(numberRegisterCsvFilename(today), csv);
    } catch (err) {
      setExportError(errorMessage(err));
    }
  };

  const loadError = envelopesQuery.isError ? t('numbering.loadError') : null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={common('close')} className="w-full sm:max-w-2xl" data-testid="sign-number-register-drawer">
        <SheetHeader>
          <SheetTitle>{t('numbering.title')}</SheetTitle>
          <SheetDescription>{t('numbering.description')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          {exportError ? <ErrorText>{exportError}</ErrorText> : null}
          <SignNumberRegisterPanel
            settings={settings}
            onSettingsChange={handleSettingsChange}
            envelopes={envelopesQuery.data?.items ?? []}
            truncated={envelopesQuery.data?.truncated ?? false}
            isLoading={envelopesQuery.isLoading}
            error={loadError}
            year={currentVnYear()}
            canAskVy={canAskVy}
            vySuggestions={vySuggestions}
            vyPendingId={vyPendingId}
            onAskVy={(env) => vyMutation.mutate(env)}
            onExportCsv={handleExport}
            limitedVisibility={numberingVisibilityLimited(viewerRole)}
            vyError={vyError}
          />
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
