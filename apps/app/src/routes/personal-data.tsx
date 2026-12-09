// A person's data under the PDPL (#923), for owners and admins: look up an email address, a phone number, or a tax
// code or national ID, see every row of the org that holds it and what an erasure would do to each, and download the
// rows as JSON for the person's request to see their data. An owner can then erase it (R3: a fresh second factor),
// after confirming; the result lists what was erased and what the law or a record keeps. Members' private notes and
// to-dos that mention the value are only counted, per author, never shown (#1678, ADR-0037): the owner tells their
// authors first, and the erasure then deletes the ones a notice named and edits the value out of shared notes.
// An owner also finds here every meeting of the org, the ones they cannot read included, as metadata only, to delete one (#2703).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { PersonalDataErasure, PersonalDataResult } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { MeetingOwnerDeletion } from '../components/meeting-owner-deletion.tsx';
import { PersonalDataConversations } from '../components/personal-data-conversations.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { DataTable, Empty, ErrorText, PageCanvas, PageHeader, PageSkeleton, TableSkeleton } from '../components/ui.tsx';
import { DEFAULT_LOCALE, isLocale, type Locale } from '../i18n/locale.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { formatDateTime } from '../lib/format.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

const HANDLING_BADGE = { erase: 'warning', keep_legal: 'secondary', keep_org: 'secondary', keep_record: 'secondary' } as const;

// The file goes to the person who asked: explicit requester-safe allowlist only, never privateItems (#1678), hidden meetingText (#2594), internal pending attachment counts (#5127), or future internal fields.
export function personalDataExportBody(value: string, result: PersonalDataResult) {
  return {
    value,
    kind: result.kind,
    matches: (result.matches ?? []).map((m) => ({
      column: m.column,
      handling: m.handling,
      reason: m.reason,
      rowId: m.rowId ?? null,
      row: m.row,
    })),
    meetingTextSkipped: Boolean(result.meetingTextSkipped),
    // Invoice reads, proposals and file names that copy the value (#6389): counted per column and handling, never rows. Present only when there are some, or when that scan was stopped (#6397).
    ...(result.documentReads && result.documentReads.length > 0
      ? { documentReads: result.documentReads.map((d) => ({ column: d.column, handling: d.handling, rows: d.rows, reason: d.reason })) }
      : {}),
    ...(result.documentReadsSkipped ? { documentReadsSkipped: true } : {}),
    truncated: Boolean(result.truncated),
  };
}

export function PendingNoteAttachmentsWarning({
  pending,
}: {
  pending: NonNullable<PersonalDataResult['pendingNoteAttachments']>;
}) {
  const t = useTranslations('personalData');
  const priv = pending.private ?? 0;
  const message =
    pending.shared > 0 && priv > 0
      ? t('pendingNoteAttachmentsBoth', { shared: pending.shared, private: priv })
      : priv > 0
        ? t('pendingNoteAttachmentsPrivate', { private: priv })
        : pending.shared > 0
          ? t('pendingNoteAttachmentsShared', { shared: pending.shared })
          : null;
  if (!message) return null;
  return (
    <Alert role="status" className="mb-2 max-w-3xl border-warning/30 bg-warning/10 text-warning" data-testid="personal-data-pending-note-attachments">
      <AlertDescription className="text-warning">{message}</AlertDescription>
    </Alert>
  );
}

export function PersonalDataSearchWarnings({
  result,
}: {
  result: Pick<PersonalDataResult, 'pendingNoteAttachments' | 'meetingTextSkipped' | 'truncated' | 'documentReadsSkipped'>;
}) {
  const t = useTranslations('personalData');
  return (
    <>
      {result.pendingNoteAttachments && <PendingNoteAttachmentsWarning pending={result.pendingNoteAttachments} />}
      {result.documentReadsSkipped && (
        <Alert role="status" className="mb-2 max-w-3xl border-warning/30 bg-warning/10 text-warning" data-testid="personal-data-document-reads-skipped">
          <AlertDescription className="text-warning">{t('documentReadsSkipped')}</AlertDescription>
        </Alert>
      )}
      {result.meetingTextSkipped && (
        <Alert role="status" className="mb-2 max-w-3xl border-warning/30 bg-warning/10 text-warning" data-testid="personal-data-meeting-text-skipped">
          <AlertDescription className="text-warning">{t('meetingTextSkipped')}</AlertDescription>
        </Alert>
      )}
      {result.truncated && (
        <Alert role="status" className="mb-2 max-w-3xl border-warning/30 bg-warning/10 text-warning" data-testid="personal-data-truncated">
          <AlertDescription className="text-warning">{t('truncated')}</AlertDescription>
        </Alert>
      )}
    </>
  );
}

// Invoice reads, proposals and file names that copy the searched value (#6389, #6397): counted per column and handling, never listed, each with the reason an erasure keeps them.
export function PersonalDataDocumentReads({ reads }: { reads: NonNullable<PersonalDataResult['documentReads']> }) {
  const t = useTranslations('personalData');
  if (reads.length === 0) return null;
  return (
    <div className="mb-4 max-w-3xl space-y-1 rounded-lg border p-3 text-sm" data-testid="document-reads">
      <p className="font-medium text-foreground">{t('documentReadsSummary', { rows: reads.reduce((sum, d) => sum + d.rows, 0) })}</p>
      {reads.map((d) => (
        <div key={`${d.column}:${d.handling}`} className="space-y-0.5 text-xs text-muted-foreground">
          <p>
            <span className="font-mono text-foreground">{t('documentReadsRow', { column: d.column, rows: d.rows })}</span>{' '}
            <Badge variant={HANDLING_BADGE[d.handling]}>{t(`handling.${d.handling}`)}</Badge>
          </p>
          <p>{d.reason}</p>
        </div>
      ))}
      <p className="pt-1 text-xs text-muted-foreground">{t('documentReadsHint')}</p>
    </div>
  );
}

export function PersonalDataEmptyState({
  result,
}: {
  result: Pick<PersonalDataResult, 'pendingNoteAttachments' | 'meetingTextSkipped' | 'documentReadsSkipped'>;
}) {
  const t = useTranslations('personalData');
  // A search that was cut short never reads as "none" (#2594, #5127, #6397).
  const incomplete =
    Boolean(result.pendingNoteAttachments && (result.pendingNoteAttachments.shared > 0 || (result.pendingNoteAttachments.private ?? 0) > 0)) ||
    result.meetingTextSkipped ||
    Boolean(result.documentReadsSkipped);
  return <Empty title={t(incomplete ? 'noneInSearched' : 'none')} />;
}

export function PersonalDataEraseResult({
  result,
  nameOf,
}: {
  result: PersonalDataErasure;
  nameOf: (userId: string) => string;
}) {
  const t = useTranslations('personalData');
  const rawLocale = useLocale();
  const locale: Locale = isLocale(rawLocale) ? rawLocale : DEFAULT_LOCALE;
  return (
    <div className="mb-4 max-w-3xl space-y-1 rounded-lg border p-3 text-sm" data-testid="personal-data-erase-result">
      <p className="font-medium text-foreground">{t('erased')}</p>
      {result.erased.length === 0 && (result.meetingNotes?.length ?? 0) === 0 && result.kept.length === 0 && !result.sealedExports && (
        <p className="text-xs text-muted-foreground">{t('erasedNone')}</p>
      )}
      {result.erased.map((e) => (
        <p key={e.column} className="font-mono text-xs text-muted-foreground">
          {t('erasedRow', { column: e.column, rows: e.rows })}
        </p>
      ))}
      {(result.meetingNotes ?? []).map((n) => (
        <p key={n.recorderUserId} className="text-xs text-muted-foreground">
          {t('erasedNotes', { name: nameOf(n.recorderUserId), notes: n.notes })}
        </p>
      ))}
      {result.kept.length > 0 && <p className="pt-2 font-medium text-foreground">{t('kept')}</p>}
      {result.kept.map((k) => (
        <p key={`${k.column}:${k.reason}`} className="text-xs text-muted-foreground">
          {t('keptRow', { column: k.column, rows: k.rows, reason: k.reason })}
        </p>
      ))}
      {result.sealedExports && (
        <Alert role="status" className="mt-2 border-warning/30 bg-warning/10 text-warning" data-testid="personal-data-erase-sealed-exports">
          <AlertDescription className="text-warning">
            {t('erasedSealedExportsNotice', {
              count: result.sealedExports.count,
              expiresAt: formatDateTime(result.sealedExports.latestExpiresAt, locale),
            })}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function download(value: string, result: PersonalDataResult) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(personalDataExportBody(value, result), null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `personal-data-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  // Some browsers still read the link a moment after the click.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function meetingsModuleDeployed(): boolean {
  try {
    return getConfig().modules.includes('meetings');
  } catch {
    return installedModules().includes('meetings');
  }
}

// Owner-only PDPL erasure controls: handles both visible erasable matches and the post-search fallback
// when hidden, expired, or archived items (such as roadmap_signal.quote_excerpt on hidden meetings) may still exist (#4632).
function PersonalDataEraseSection({
  mode,
  value,
  confirming,
  onConfirmChange,
  convLoading,
  convFailed,
  linkedConversationsCount,
  isPending,
  error,
  onResetError,
  onEraseNow,
}: {
  mode: 'visible' | 'anyway';
  value: string;
  confirming: boolean;
  onConfirmChange: (next: boolean) => void;
  convLoading: boolean;
  convFailed: boolean;
  linkedConversationsCount: number;
  isPending: boolean;
  error: unknown;
  onResetError: () => void;
  onEraseNow: () => void;
}) {
  const t = useTranslations('personalData');
  const hintId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const moveFocusToCancelRef = useRef(false);
  const returnFocusToTriggerRef = useRef(false);

  useEffect(() => {
    if (confirming && moveFocusToCancelRef.current) {
      moveFocusToCancelRef.current = false;
      cancelRef.current?.focus();
    } else if (!confirming && returnFocusToTriggerRef.current) {
      returnFocusToTriggerRef.current = false;
      triggerRef.current?.focus();
    }
  }, [confirming]);

  const openConfirm = () => {
    moveFocusToCancelRef.current = true;
    onConfirmChange(true);
  };

  const closeConfirm = () => {
    returnFocusToTriggerRef.current = true;
    onResetError();
    onConfirmChange(false);
  };

  const isAnyway = mode === 'anyway';

  return (
    <div
      className={
        isAnyway
          ? 'mt-4 mb-4 max-w-3xl space-y-2 rounded-lg border border-border bg-muted/30 p-3'
          : 'mb-4 max-w-3xl space-y-2'
      }
      data-testid={isAnyway ? 'personal-data-erase-anyway' : 'personal-data-erase-section'}
    >
      {isAnyway && (
        <p id={hintId} className="text-xs text-muted-foreground" data-testid="personal-data-erase-anyway-hint">
          {t('eraseAnywayHint', { value })}
        </p>
      )}
      {!confirming ? (
        <Button
          ref={triggerRef}
          type="button"
          variant="destructive"
          className="max-md:min-h-11"
          disabled={convLoading}
          {...(isAnyway ? { 'aria-describedby': hintId } : {})}
          data-testid={isAnyway ? 'personal-data-erase-anyway-button' : 'personal-data-erase-button'}
          onClick={openConfirm}
        >
          {t(isAnyway ? 'eraseAnyway' : 'erase')}
        </Button>
      ) : (
        <div
          role="region"
          aria-label={t(isAnyway ? 'eraseAnyway' : 'erase')}
          className="space-y-2 rounded-lg border border-destructive bg-background p-3"
          data-testid="personal-data-erase-confirm"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !isPending) {
              event.stopPropagation();
              closeConfirm();
            }
          }}
        >
          <p className="text-sm text-foreground">{t(isAnyway ? 'eraseAnywayConfirm' : 'eraseConfirm', { value })}</p>
          {convFailed && (
            <p className="text-xs font-medium text-warning" data-testid="personal-data-conv-unchecked-warning">
              {t('eraseConversationsUncheckedWarning')}
            </p>
          )}
          {linkedConversationsCount > 0 && (
            <p className="text-xs font-medium text-warning" data-testid="personal-data-linked-erase-warning">
              {t('eraseLinkedConversationsWarning', { count: linkedConversationsCount })}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              loading={isPending}
              type="button"
              variant="destructive"
              className="max-md:min-h-11"
              data-testid="personal-data-erase-confirm-button"
              onClick={onEraseNow}
            >
              {t('eraseNow')}
            </Button>
            <Button
              ref={cancelRef}
              type="button"
              variant="ghost"
              className="max-md:min-h-11"
              disabled={isPending}
              data-testid="personal-data-erase-cancel-button"
              onClick={closeConfirm}
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}
      {error ? (
        isStepUpRequired(error) ? (
          <StepUpPrompt
            action={t('stepUpErase')}
            onVerified={onEraseNow}
            onCancel={() => {
              onResetError();
              cancelRef.current?.focus();
            }}
          />
        ) : (
          <ErrorText>{errorMessage(error)}</ErrorText>
        )
      ) : null}
    </div>
  );
}

export function PersonalDataPage() {
  useModulesVersion(); // the apps of the org can change while this screen is open
  const t = useTranslations('personalData');
  const org = useQuery(orpc.org.get.queryOptions());
  const canRead = org.data?.role === 'owner' || org.data?.role === 'admin';
  const socialInstalled = installedModules().includes('social');
  const [draft, setDraft] = useState('');
  const [value, setValue] = useState('');
  const [searchRun, setSearchRun] = useState(0);
  // Each search is a command that leaves an audit row (#1678): run on each submit, not again on focus; an erasure, an
  // access change or a resync of the stream runs it again, which leaves another row. An answer no longer shown is
  // dropped (gcTime 0), so searching a value again asks the server again.
  const found = useQuery({
    ...orpc.org.personalData.queryOptions({ input: { value } }),
    enabled: canRead && value.length >= 3,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const conversations = useQuery({
    ...orpc.conversations.personalDataFind.queryOptions({ input: { value } }),
    enabled: canRead && socialInstalled && value.length >= 3,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const isOwner = org.data?.role === 'owner';
  const meetingsDeployed = meetingsModuleDeployed();
  const orgApps = useQuery({
    ...orpc.org.apps.queryOptions(),
    enabled: isOwner && meetingsDeployed,
    retry: false,
  });
  const meetingsApp = orgApps.data?.apps.find((app) => app.id === 'meetings');
  // The owner's compliance deletion stays available while Meetings is switched off in apps_off (#3507), as long as the deployment runs it and the org holds it.
  const meetingsDeletionAvailable =
    isOwner &&
    meetingsDeployed &&
    (meetingsApp ? meetingsApp.deployment && meetingsApp.entitled : installedModules().includes('meetings'));
  const [confirming, setConfirming] = useState(false);
  // One key per confirmed erasure: a retry after the second factor returns the same result.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const erase = useMutation(
    orpc.org.personalDataErase.mutationOptions({
      onSuccess: () => {
        setConfirming(false);
        void queryClient.invalidateQueries();
      },
    }),
  );
  const eraseNow = () => erase.mutate({ value, idempotencyKey });
  // The notice to the authors of private items, with a key of its own: a retry tells nobody twice.
  const [noticeKey, setNoticeKey] = useState(() => crypto.randomUUID());
  const notify = useMutation(orpc.org.personalDataNotify.mutationOptions());
  const privateItems = found.data?.privateItems ?? [];
  const hasPrivate = privateItems.length > 0;
  const meetingText = found.data?.meetingText ?? [];
  // Invoice reads, proposals and file names that copy the value (#6389): counted, never listed.
  const documentReads = found.data?.documentReads ?? [];
  const convLoading = socialInstalled && conversations.isFetching;
  const convFailed = socialInstalled && !convLoading && Boolean(conversations.error);
  const linkedConversationsCount = socialInstalled ? (conversations.data?.items.filter((item) => item.matchSource === 'linked_contact').length ?? 0) : 0;
  const hasConversations = socialInstalled && (conversations.data?.items.length ?? 0) > 0;
  // Hide duplicate 422 PERSONAL_DATA_QUERY error when the main personal-data query already shows the exact same validation text.
  const convError = conversations.error && (!found.error || errorMessage(conversations.error) !== errorMessage(found.error)) ? conversations.error : null;
  // Meeting text the owner reads is redacted in place by the erasure; the rest waits for the notice (#2594).
  const hasErasable = (found.data?.matches.some((m) => m.handling === 'erase') ?? false) || hasPrivate || meetingText.length > 0;
  const searchCompleted = value.length >= 3 && !found.isFetching && !found.error && found.data !== undefined;
  const hasAny = (found.data?.matches.length ?? 0) > 0 || hasPrivate || meetingText.length > 0 || documentReads.length > 0 || hasConversations;
  const nameOf = (userId: string) => {
    const member = org.data?.members.find((m) => m.userId === userId);
    return member ? (member.displayName ?? member.email) : t('formerMember');
  };
  const items = (notes: number, todos: number) =>
    [notes > 0 ? t('privateNotes', { count: notes }) : null, todos > 0 ? t('privateTodos', { count: todos }) : null].filter(Boolean).join(` ${t('and')} `);

  // The owner's notice to the authors of private items and the recorders of meetings (one action): shown once, in the first box that needs it.
  const noticeControls = (
    <>
      {isOwner && !erase.data && (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <Button loading={notify.isPending} variant="outline" size="sm" disabled={notify.isPending || notify.isSuccess} onClick={() => notify.mutate({ value, idempotencyKey: noticeKey })}>
            {t('notify')}
          </Button>
          {notify.data && <span className="text-xs text-foreground">{t('notified', { authors: notify.data.told })}</span>}
          {notify.error && <ErrorText>{errorMessage(notify.error)}</ErrorText>}
        </div>
      )}
      {isOwner && <p className="text-xs text-muted-foreground">{t('notifyHint')}</p>}
    </>
  );

  if (org.isLoading) return <PageSkeleton />;
  if (org.error) return <ErrorText>{errorMessage(org.error)}</ErrorText>;
  if (!canRead) return <Empty title={t('forbidden')} />;

  return (
    <PageCanvas>
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <form
        className="mb-4 flex max-w-xl flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          // The same value again: search again (the key does not change, so the query would not run).
          if (draft.trim() === value) {
            void found.refetch();
            if (socialInstalled) void conversations.refetch();
          }
          setValue(draft.trim());
          setSearchRun((n) => n + 1);
          erase.reset();
          notify.reset();
          setConfirming(false);
          setIdempotencyKey(crypto.randomUUID());
          setNoticeKey(crypto.randomUUID());
        }}
      >
        <Input className="min-w-64 flex-1" placeholder={t('placeholder')} aria-label={t('placeholder')} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <Button type="submit" disabled={draft.trim().length < 3}>
          {t('search')}
        </Button>
        {!found.isFetching && found.data && (found.data.matches.length > 0 || documentReads.length > 0) && (
          <Button type="button" variant="outline" onClick={() => download(value, found.data)}>
            {t('download')}
          </Button>
        )}
      </form>
      <p className="mb-4 max-w-3xl text-xs text-muted-foreground">{t('hint')}</p>
      {/* Customer conversation lookup by typed email/phone or linked contact (#3669), plus Inbox pointer for unlinked social channels (#3635). */}
      {socialInstalled && org.data && (
        <p className="mb-4 max-w-3xl text-xs text-muted-foreground" data-testid="personal-data-conversations">
          {t('conversations')}{' '}
          <Link to="/o/$slug/social/inbox" params={{ slug: org.data.slug }} className="text-link underline">
            {t('conversationsLink')}
          </Link>
        </p>
      )}
      {erase.data && <PersonalDataEraseResult result={erase.data} nameOf={nameOf} />}
      {isOwner && hasErasable && !erase.data && (
        <PersonalDataEraseSection
          mode="visible"
          value={value}
          confirming={confirming}
          onConfirmChange={setConfirming}
          convLoading={convLoading}
          convFailed={convFailed}
          linkedConversationsCount={linkedConversationsCount}
          isPending={erase.isPending}
          error={erase.error}
          onResetError={() => erase.reset()}
          onEraseNow={eraseNow}
        />
      )}
      {found.isFetching ? (
        <TableSkeleton columns={4} />
      ) : found.error ? (
        <ErrorText>{errorMessage(found.error)}</ErrorText>
      ) : !found.data ? null : (
        <>
          <PersonalDataSearchWarnings result={found.data} />
          {!hasAny && (!socialInstalled || (!conversations.isFetching && !conversations.error && conversations.data !== undefined)) ? (
            <PersonalDataEmptyState result={found.data} />
          ) : !hasAny ? null : (
            <>
              {found.data.privateItems === null && <p className="mb-4 max-w-3xl text-xs text-muted-foreground">{t('privateOwnersOnly')}</p>}
              {privateItems.length > 0 && (
                <div className="mb-4 max-w-3xl space-y-1 rounded-lg border p-3 text-sm" data-testid="private-items">
                  <p className="font-medium text-foreground">
                    {t('privateSummary', {
                      items: items(
                        privateItems.reduce((sum, p) => sum + p.notes, 0),
                        privateItems.reduce((sum, p) => sum + p.todos, 0),
                      ),
                      authors: privateItems.length,
                    })}
                  </p>
                  {privateItems.map((p) => (
                    <p key={p.authorUserId} className="text-xs text-muted-foreground">
                      {t('privateAuthor', { name: nameOf(p.authorUserId), items: items(p.notes, p.todos) })}
                    </p>
                  ))}
                  <p className="pt-1 text-xs text-muted-foreground">{t('privateHint')}</p>
                  {noticeControls}
                </div>
              )}
              {meetingText.length > 0 && (
                <div className="mb-4 max-w-3xl space-y-1 rounded-lg border p-3 text-sm" data-testid="meeting-text">
                  <p className="font-medium text-foreground">{t('meetingTextSummary', { meetings: meetingText.reduce((sum, m) => sum + m.meetings, 0), recorders: meetingText.length })}</p>
                  {meetingText.map((m) => (
                    <p key={m.recorderUserId} className="text-xs text-muted-foreground">
                      {t('meetingTextRecorder', { name: nameOf(m.recorderUserId), meetings: m.meetings, lines: m.lines, results: m.results, items: m.items, titles: m.titles })}
                      {m.notes ? t('meetingTextNotes', { notes: m.notes }) : null}
                    </p>
                  ))}
                  <div className="flex items-center gap-1 pt-1 text-xs text-muted-foreground">
                    <span>{t('meetingTextShortHint')}</span>
                    <InfoPopover label={t('meetingTextInfoLabel')} side="top" align="start">
                      <p>{t('meetingTextHint')}</p>
                    </InfoPopover>
                  </div>
                  {privateItems.length === 0 && noticeControls}
                </div>
              )}
              <PersonalDataDocumentReads reads={documentReads} />
              {found.data.matches.length > 0 && (
                <DataTable head={[t('columns.where'), t('columns.handling'), t('columns.reason'), t('columns.row')]}>
                  {found.data.matches.map((m, i) => (
                    <TableRow key={`${m.column}-${m.rowId ?? i}`}>
                      <TableCell className="font-mono text-xs text-foreground">{m.column}</TableCell>
                      <TableCell>
                        <Badge variant={HANDLING_BADGE[m.handling]}>{t(`handling.${m.handling}`)}</Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{m.reason}</TableCell>
                      <TableCell className="font-mono text-xs text-subtle-foreground">{m.rowId ?? '-'}</TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              )}
            </>
          )}
          {isOwner && searchCompleted && !hasErasable && !erase.data && (
            <PersonalDataEraseSection
              mode="anyway"
              value={value}
              confirming={confirming}
              onConfirmChange={setConfirming}
              convLoading={convLoading}
              convFailed={convFailed}
              linkedConversationsCount={linkedConversationsCount}
              isPending={erase.isPending}
              error={erase.error}
              onResetError={() => erase.reset()}
              onEraseNow={eraseNow}
            />
          )}
        </>
      )}
      {socialInstalled && value.length >= 3 && (
        <PersonalDataConversations key={searchRun} data={conversations.data} isFetching={conversations.isFetching} error={convError} />
      )}
      {/* A separate section: the owner's compliance deletion of meetings, which never shows a meeting's title or text. */}
      {meetingsDeletionAvailable && <MeetingOwnerDeletion nameOf={nameOf} />}
    </PageCanvas>
  );
}
