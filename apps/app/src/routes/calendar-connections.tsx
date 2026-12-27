// SPDX-License-Identifier: AGPL-3.0-only
// The member's outside calendars in Settings (issue #2123, part of #1374): connect Google Calendar, see when each last
// synced, disconnect. The busy times of a connected calendar block booking slots; only start and end are read. With no
// OAuth app configured no connect button is shown and the card says so in a line. A viewer has no
// calendar of their own to connect.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { CalendarConnectionView, CalendarOAuthProvider } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { FormDialog } from '../components/form-dialog.tsx';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import { TodoFeedDialog } from '../components/todo-feed-dialog.tsx';
import { ErrorText, Field } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { adminConsentLink, oauthProviderOf, offersWriteBack, rememberAdminLink } from '../lib/calendar-oauth.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';

// The longer words of an option, tucked into InfoPopover (#3650, Wave 1C-finish): one short line shows, permissions and details stay one click away.
function More({ children }: { children: React.ReactNode }) {
  const t = useTranslations('workingHours');
  return (
    <InfoPopover label={t('externalMore')} align="start">
      <div className="space-y-1 text-xs">{children}</div>
    </InfoPopover>
  );
}

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.calendar.connections.key() });
// The member's own meetings list (B1) follows the switch: it is shown or emptied as soon as the switch changes.
const refreshAgenda = () => Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: orpc.meetings.agenda.key() }), queryClient.invalidateQueries({ queryKey: orpc.meetings.today.key() })]);

function ConnectionRow({
  connection,
  canEdit,
  onAllowWriteBack,
  onAllowReadEvents,
}: {
  connection: CalendarConnectionView;
  canEdit: boolean;
  onAllowWriteBack: () => void;
  onAllowReadEvents: () => void;
}) {
  const t = useTranslations('workingHours');
  const f = useFormat();
  const disconnect = useMutation(orpc.calendar.disconnect.mutationOptions({ onSuccess: refresh }));
  const writeBack = useMutation(orpc.calendar.setWriteBack.mutationOptions({ onSuccess: refresh }));
  const writeBackTodos = useMutation(orpc.calendar.setWriteBackTodos.mutationOptions({ onSuccess: refresh }));
  const readEvents = useMutation(orpc.meetings.agenda.setReadEvents.mutationOptions({ onSuccess: refreshAgenda }));
  // Writing appointments: for a member who edits, on a connection that works; a CalDAV one only when it may write (it has no grant to reconnect for).
  const offerWriteBack = offersWriteBack(connection, canEdit);
  // Reading the names and times of the member's own meetings (B1, B3): offered with the meetings module, for a Google or Microsoft connection that works. Off until the member ticks it; Google
  // asks its own consent for it, Microsoft's carries it from the connect.
  const offerReadEvents = canEdit && oauthProviderOf(connection.provider) !== null && connection.status === 'active' && meetingsInstalled();
  const microsoft = connection.provider === 'microsoft';
  const caldav = connection.provider === 'caldav';
  const writeBackHint = caldav ? t('externalWriteBackHintCaldav') : microsoft ? t('externalWriteBackHintMicrosoft') : t('externalWriteBackHint');
  const writeBackTodosHint = caldav ? t('externalWriteBackTodosHintCaldav') : t('externalWriteBackTodosHint');
  const note =
    connection.status === 'expired'
      ? t('externalExpired')
      : connection.statusReason
        ? t('externalFailed')
        : connection.lastSyncedAt
          ? t('externalSynced', { time: f.dateTime(connection.lastSyncedAt) })
          : t('externalNeverSynced');
  return (
    <li className="py-2 text-sm">
      <div className="flex items-center justify-between gap-3">
      <span className="min-w-0">
        <span className="block truncate font-medium">
          {t(`externalProviders.${connection.provider}`)}: {connection.displayName}
        </span>
        <span className={connection.status === 'expired' || connection.statusReason ? 'block text-xs text-destructive' : 'block text-xs text-subtle-foreground'}>{note}</span>
      </span>
      <ConfirmDialog
        render={<Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" aria-label={t('externalDisconnectOf', { name: connection.displayName })} />}
        disabled={disconnect.isPending}
        title={t('externalDisconnectTitle', { name: connection.displayName })}
        description={t('externalDisconnectDescription')}
        confirm={t('externalDisconnect')}
        destructive
        onConfirm={() => disconnect.mutate({ connectionId: connection.id })}
      >
        {t('externalDisconnect')}
      </ConfirmDialog>
      </div>
      {offerWriteBack &&
        (connection.canWriteBack ? (
          <>
            <div className="mt-1">
              <label className="flex items-start gap-2 text-xs text-muted-foreground max-md:min-h-11 max-md:items-center">
                <Checkbox checked={connection.writeBack} disabled={writeBack.isPending} onCheckedChange={(on) => writeBack.mutate({ connectionId: connection.id, enabled: on === true })} />
                <span className="font-medium text-foreground">{t('externalWriteBack')}</span>
              </label>
              {/* Outside the label, so opening the words never ticks the box. */}
              <div className="ml-6">
                <More>
                  <p>{writeBackHint}</p>
                </More>
              </div>
            </div>
            <div className="mt-1" data-testid="calendar-todo-write-back-section">
              <label className="flex items-start gap-2 text-xs text-muted-foreground max-md:min-h-11 max-md:items-center">
                <Checkbox
                  checked={connection.writeBackTodos}
                  disabled={writeBackTodos.isPending}
                  onCheckedChange={(on) => writeBackTodos.mutate({ connectionId: connection.id, writeBackTodos: on === true })}
                  data-testid="calendar-write-back-todos"
                />
                <span className="font-medium text-foreground">{t('externalWriteBackTodos')}</span>
              </label>
              <div className="ml-6">
                <More>
                  <p>{writeBackTodosHint}</p>
                </More>
                <label className="mt-1 flex items-start gap-2 text-xs text-muted-foreground max-md:min-h-11 max-md:items-center">
                  <Checkbox
                    checked={connection.todoWriteBackTitles}
                    disabled={!connection.writeBackTodos || writeBackTodos.isPending}
                    onCheckedChange={(on) => writeBackTodos.mutate({ connectionId: connection.id, todoWriteBackTitles: on === true })}
                    data-testid="calendar-todo-write-back-titles"
                  />
                  <span className={connection.writeBackTodos ? 'font-medium text-foreground' : 'font-medium text-muted-foreground'}>{t('externalTodoWriteBackTitles')}</span>
                </label>
                <p className="ml-6 text-xs text-subtle-foreground" data-testid="calendar-todo-write-back-disclosure">
                  {t('externalTodoWriteBackTitlesDisclosure')}
                </p>
              </div>
            </div>
          </>
        ) : (
          <div className="mt-1 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{t('externalWriteBack')}</p>
            <More>
              <p>{writeBackHint}</p>
            </More>
            <p className="mt-1 font-medium text-foreground">{t('externalWriteBackTodos')}</p>
            <More>
              <p>{writeBackTodosHint}</p>
            </More>
            <Button type="button" variant="outline" size="sm" className="mt-1 max-md:min-h-11" onClick={onAllowWriteBack}>
              {t('externalAllowWriteBack')}
            </Button>
          </div>
        ))}
      {writeBack.error && <ErrorText>{errorMessage(writeBack.error)}</ErrorText>}
      {writeBackTodos.error && <ErrorText>{errorMessage(writeBackTodos.error)}</ErrorText>}
      {offerReadEvents &&
        (connection.canReadEvents ? (
          <div className="mt-1 flex items-center gap-1">
            <label className="flex items-start gap-2 text-xs text-muted-foreground max-md:min-h-11 max-md:items-center">
              <Checkbox checked={connection.readEvents} disabled={readEvents.isPending} onCheckedChange={(on) => readEvents.mutate({ connectionId: connection.id, enabled: on === true })} data-testid="calendar-read-events" />
              <span className="font-medium text-foreground">{t('externalReadEvents')}</span>
            </label>
            <More>
              <p>{microsoft ? t('externalReadEventsHintMicrosoft') : t('externalReadEventsHint')}</p>
              <p>{microsoft ? t('externalReadEventsDetailMicrosoft') : t('externalReadEventsDetail')}</p>
            </More>
          </div>
        ) : (
          <div className="mt-1 space-y-1 text-xs text-muted-foreground">
            <div className="flex items-center gap-1">
              <p className="font-medium text-foreground">{t('externalReadEvents')}</p>
              <More>
                <p>{microsoft ? t('externalReadEventsHintMicrosoft') : t('externalReadEventsHint')}</p>
                <p>{microsoft ? t('externalReadEventsDetailMicrosoft') : t('externalReadEventsDetail')}</p>
              </More>
            </div>
            <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" onClick={onAllowReadEvents} data-testid="calendar-allow-read-events">
              {t('externalAllowReadEvents')}
            </Button>
          </div>
        ))}
      {readEvents.error && <ErrorText>{errorMessage(readEvents.error)}</ErrorText>}
      {caldav && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="calendar-caldav-note">
          {t('externalCaldavNote')}
        </p>
      )}
      {microsoft && (
        <div data-testid="calendar-microsoft-note">
          <More>
            <p>{t('externalMicrosoftNote')}</p>
          </More>
        </div>
      )}
    </li>
  );
}

// Connecting again grants exactly what is asked, so the plain button asks for the capabilities the member's Google connection already has (it must not drop write-back or the read of meetings).
export function keepOf(rows: readonly CalendarConnectionView[], provider: 'google' | 'microsoft'): { writeBack?: boolean; readEvents?: boolean } {
  const own = rows.find((c) => c.provider === provider);
  return { ...(own?.canWriteBack ? { writeBack: true } : {}), ...(own?.canReadEvents ? { readEvents: true } : {}) };
}

// Connecting a CalDAV calendar (C6d, #2126): no OAuth dialog, so the member types the address of the calendar (or of the server), the account's user name and an app password. The password
// lives in this form's state until the request and is cleared right after it; the server checks it, seals it and never reads it back.
function CaldavDialog({ onClose }: { onClose: () => void }) {
  const t = useTranslations('workingHours');
  const [serverUrl, setServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const connect = useMutation({
    mutationFn: (v: { serverUrl: string; username: string; password: string }) => client.calendar.connectCaldav(v),
    onSuccess: async () => {
      setPassword('');
      await refresh();
      onClose();
    },
    onError: () => setPassword(''),
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!serverUrl.trim() || !username.trim() || !password) return;
    connect.mutate({ serverUrl: serverUrl.trim(), username: username.trim(), password });
  }
  return (
    <FormDialog
      title={t('caldavTitle')}
      description={t('caldavHint')}
      testId="calendar-caldav-dialog"
      busy={connect.isPending}
      dirty={serverUrl.trim() !== '' || username.trim() !== '' || password !== ''}
      submitLabel={t('caldavSubmit')}
      submitDisabled={!serverUrl.trim() || !username.trim() || !password}
      onClose={onClose}
      onSubmit={submit}
    >
      <Field label={t('caldavUrl')}>
        {(control) => <Input {...control} required type="url" inputMode="url" maxLength={500} autoComplete="off" placeholder="https://cloud.example.com/remote.php/dav/calendars/ten/lich/" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} />}
      </Field>
      <Field label={t('caldavUsername')}>
        {(control) => <Input {...control} required maxLength={200} autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />}
      </Field>
      <Field label={t('caldavPassword')}>
        {(control) => <Input {...control} required type="password" maxLength={500} autoComplete="off" data-1p-ignore data-lpignore="true" name="caldav-app-secret" value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
      <p className="text-xs text-subtle-foreground" data-testid="calendar-caldav-icloud-tip">
        {t('caldavIcloudTip')}
      </p>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </FormDialog>
  );
}

function AppleCalendarGuide({
  canEdit,
  caldavOn,
  busy,
  onOpenFeed,
  onOpenCaldav,
}: {
  canEdit: boolean;
  caldavOn: boolean;
  busy: boolean;
  onOpenFeed: () => void;
  onOpenCaldav: () => void;
}) {
  const t = useTranslations('workingHours');
  return (
    <section
      aria-label={t('appleCalendarTitle')}
      data-testid="apple-calendar-guidance"
      className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">{t('appleCalendarTitle')}</h3>
        <Badge variant="outline" className="text-xs">
          {t('appleCalendarBadge')}
        </Badge>
      </div>
      <div className="space-y-1.5" data-testid="apple-calendar-webcal-option">
        <p className="text-xs font-medium text-foreground">{t('appleCalendarFastTitle')}</p>
        <p className="text-xs text-subtle-foreground">{t('appleCalendarFastBody')}</p>
        {canEdit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            data-testid="apple-calendar-open-feed"
            className="max-md:min-h-11"
            onClick={onOpenFeed}
          >
            {t('appleCalendarOpenFeed')}
          </Button>
        )}
      </div>
      <div className="space-y-1.5 border-t border-border/70 pt-2.5" data-testid="apple-calendar-caldav-option">
        <p className="text-xs font-medium text-foreground">{t('appleCalendarCaldavTitle')}</p>
        <p className="text-xs text-subtle-foreground">{t('appleCalendarCaldavBody')}</p>
        {canEdit && caldavOn && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            data-testid="apple-calendar-open-caldav"
            className="max-md:min-h-11"
            onClick={onOpenCaldav}
          >
            {t('appleCalendarOpenCaldav')}
          </Button>
        )}
      </div>
    </section>
  );
}

export function ExternalCalendars({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('workingHours');
  const providers = useQuery(orpc.calendar.providers.queryOptions());
  const caldavAvailable = useQuery(orpc.calendar.caldavAvailable.queryOptions());
  const connections = useQuery(orpc.calendar.connections.queryOptions());
  const [caldavOpen, setCaldavOpen] = useState(false);
  const [feedDialogOpen, setFeedDialogOpen] = useState(false);
  const caldavOn = caldavAvailable.data === true;
  const start = useMutation({
    // A connect again grants exactly the scopes asked that time, so asking for one capability keeps the other the connection already has.
    mutationFn: (v: { provider: CalendarOAuthProvider; writeBack?: boolean; readEvents?: boolean }) =>
      client.calendar.connectStart({ provider: v.provider, ...(v.writeBack ? { writeBack: true } : {}), ...(v.readEvents ? { readEvents: true } : {}) }),
    onSuccess: (attempt) => {
      // The org the screen is showing: the provider sends the browser back to one address for every org.
      const slug = getCurrentOrg();
      if (slug) rememberOAuthAttempt(attempt.state, slug);
      // For a Microsoft tenant that turns out to need its administrator: the address to hand them, kept for the callback page.
      const link = adminConsentLink(attempt.authorizeUrl);
      if (link) rememberAdminLink(attempt.state, link);
      window.location.assign(attempt.authorizeUrl);
    },
  });
  const offered: readonly CalendarOAuthProvider[] = providers.data ?? [];
  const rows = connections.data ?? [];
  // Nothing to connect and nothing connected: the feature is not on here, which the card says in one line instead of vanishing (#3650).
  // While the two reads are on their way, or one failed, the card does not claim the feature is off.
  if (providers.isPending || connections.isPending || caldavAvailable.isPending) return null;
  if (offered.length === 0 && !caldavOn && rows.length === 0 && !providers.error && !connections.error) {
    return (
      <div className="mt-4" aria-label={t('externalTitle')}>
        <p className="text-xs font-medium text-muted-foreground">{t('externalTitle')}</p>
        <p className="mt-1 text-xs text-subtle-foreground">{t('externalNotOn')}</p>
        <AppleCalendarGuide
          canEdit={canEdit}
          caldavOn={false}
          busy={start.isPending}
          onOpenFeed={() => setFeedDialogOpen(true)}
          onOpenCaldav={() => setCaldavOpen(true)}
        />
        {canEdit && <TodoFeedDialog open={feedDialogOpen} onOpenChange={setFeedDialogOpen} />}
      </div>
    );
  }
  return (
    <div className="mt-4" aria-label={t('externalTitle')}>
      <p className="text-xs font-medium text-muted-foreground">{t('externalTitle')}</p>
      <p className="mt-1 text-xs text-subtle-foreground">{t('externalIntro')}</p>
      <More>
        <p>{t('externalIntroDetail')}</p>
        {(offered.includes('microsoft_calendar') || rows.some((c) => c.provider === 'microsoft')) && <p>{t('externalIntroMicrosoft')}</p>}
      </More>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-subtle-foreground">{t('externalNone')}</p>
      ) : (
        <ul className="mt-2 divide-y">
          {rows.map((c) => (
            <ConnectionRow
              key={c.id}
              connection={c}
              canEdit={canEdit}
              onAllowWriteBack={() => start.mutate({ provider: oauthProviderOf(c.provider) ?? 'google_calendar', writeBack: true, readEvents: c.canReadEvents })}
              onAllowReadEvents={() => start.mutate({ provider: oauthProviderOf(c.provider) ?? 'google_calendar', readEvents: true, writeBack: c.canWriteBack })}
            />
          ))}
        </ul>
      )}
      {canEdit && (offered.length > 0 || caldavOn) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {offered.map((p) => (
            <Button key={p} loading={start.isPending && start.variables?.provider === p} type="button" variant="outline" size="sm" className="max-md:min-h-11" disabled={start.isPending} onClick={() => start.mutate({ provider: p, ...keepOf(rows, p === 'google_calendar' ? 'google' : 'microsoft') })}>
              {t('externalConnect', { provider: t(`externalProviders.${p}`) })}
            </Button>
          ))}
          {caldavOn && (
            <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" disabled={start.isPending} onClick={() => setCaldavOpen(true)}>
              {t('externalConnect', { provider: t('externalProviders.caldav') })}
            </Button>
          )}
        </div>
      )}
      <AppleCalendarGuide
        canEdit={canEdit}
        caldavOn={caldavOn}
        busy={start.isPending}
        onOpenFeed={() => setFeedDialogOpen(true)}
        onOpenCaldav={() => setCaldavOpen(true)}
      />
      {caldavOpen && <CaldavDialog onClose={() => setCaldavOpen(false)} />}
      {canEdit && <TodoFeedDialog open={feedDialogOpen} onOpenChange={setFeedDialogOpen} />}
      {(start.error ?? connections.error) && <ErrorText>{errorMessage(start.error ?? connections.error)}</ErrorText>}
    </div>
  );
}
