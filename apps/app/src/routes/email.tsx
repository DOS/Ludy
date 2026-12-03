// SPDX-License-Identifier: AGPL-3.0-only
// The Email screen (email plan docs/plan/email.md section 3.4, issue #540), an item of the Marketing group of the Engage app, with the email module: the
// domains the org sends from. An owner or admin adds a domain, publishes the four DNS records the screen shows (proof of control, SPF, the DKIM key Ludy made,
// DMARC), and the worker's check turns it verified. A verified domain whose records go away turns failing and stops marketing from it. Owners and admins read
// and change the list; a member is told so. The server and the row policies decide who writes, the screen only offers what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { EmailSenderDomain } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { EmailMessagesPanel } from '../components/email-messages-panel.tsx';
import { EmailTemplatesPanel } from '../components/email-templates-panel.tsx';
import { CardSkeleton, Empty, ErrorText, Field, PageHeader, focusFirstInvalid, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.email.domains.key() });

const STATUS_VARIANT = { pending: 'outline', verified: 'secondary', failing: 'destructive' } as const;

// A domain waiting for its first check, or for the check the person asked for, is read again soon; one that is settled is not polled.
const POLL_MS = 15_000;
// How long the list is read again after a person asks for a check (the worker's sweep runs every minute).
const WATCH_MS = 90_000;

function DomainCard({ domain, onChecked }: { domain: EmailSenderDomain; onChecked: () => void }) {
  const t = useTranslations('email');
  const { dateTime } = useFormat();
  const check = useMutation(
    orpc.email.checkDomain.mutationOptions({
      onSuccess: async () => {
        toast(t('checkQueued'));
        onChecked();
        await refresh();
      },
    }),
  );
  const remove = useMutation(
    orpc.email.removeDomain.mutationOptions({
      onSuccess: async () => {
        toast(t('removedToast'));
        await refresh();
      },
    }),
  );
  return (
    <Card className="space-y-3 p-4" data-testid="email-domain">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-medium text-foreground">{domain.domain}</h2>
          <Badge variant={STATUS_VARIANT[domain.status]}>{t(`status.${domain.status}`)}</Badge>
          {domain.marketingReady && <Badge variant="outline">{t('marketingReady')}</Badge>}
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" className={TOUCH_BUTTON} aria-label={t('checkNowFor', { domain: domain.domain })} disabled={check.isPending} onClick={() => check.mutate({ id: domain.id, idempotencyKey: crypto.randomUUID() })}>
            {t('checkNow')}
          </Button>
          <ConfirmDialog
            render={<Button type="button" variant="outline" className={TOUCH_BUTTON} aria-label={t('removeFor', { domain: domain.domain })} />}
            disabled={remove.isPending}
            title={t('removeTitle', { domain: domain.domain })}
            description={t('removeBody')}
            confirm={t('removeConfirm')}
            cancel={t('keep')}
            destructive
            onConfirm={() => remove.mutate({ id: domain.id, idempotencyKey: crypto.randomUUID() })}
          >
            {t('remove')}
          </ConfirmDialog>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">{t(`explain.${domain.status}`)}</p>
      {domain.heldElsewhere && <ErrorText>{t('heldElsewhere')}</ErrorText>}
      {domain.checkError && <p className="text-sm text-muted-foreground">{t(domain.status === 'failing' ? 'dnsUnavailableFailing' : 'dnsUnavailable')}</p>}
      {domain.status === 'failing' && domain.failingSince && <ErrorText>{t('failingBody', { since: dateTime(domain.failingSince) })}</ErrorText>}
      <p className="text-xs text-subtle-foreground">{domain.checkedAt ? t('checkedAt', { at: dateTime(domain.checkedAt) }) : t('notCheckedYet')}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{t('recordsCaption', { domain: domain.domain })}</caption>
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th scope="col" className="py-1 pe-3 font-normal">{t('recordPurpose')}</th>
              <th scope="col" className="py-1 pe-3 font-normal">{t('recordName')}</th>
              <th scope="col" className="py-1 pe-3 font-normal">{t('recordValue')}</th>
              <th scope="col" className="py-1 font-normal">{t('recordFound')}</th>
            </tr>
          </thead>
          <tbody>
            {domain.records.map((record) => (
              <tr key={record.purpose} className="border-t align-top">
                <th scope="row" className="py-2 pe-3 font-normal">
                  {t(`purpose.${record.purpose}`)}
                </th>
                <td className="py-2 pe-3 font-mono text-xs break-all">{record.name}</td>
                <td className="py-2 pe-3 font-mono text-xs break-all">{record.value}</td>
                <td className="py-2">{record.ok === null ? t('foundUnknown') : record.ok ? t('foundYes') : t('foundNo')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {check.error && <ErrorText>{errorMessage(check.error)}</ErrorText>}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </Card>
  );
}

function AddDomain() {
  const t = useTranslations('email');
  const [domain, setDomain] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const fields = useFieldErrors<'domain'>(() => (domain.trim() ? null : t('domainNeeded')));
  const add = useMutation(
    orpc.email.addDomain.mutationOptions({
      onSuccess: async () => {
        setDomain('');
        fields.reset();
        toast(t('addedToast'));
        await refresh();
      },
    }),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['domain'])) {
      focusFirstInvalid(form.current);
      return;
    }
    add.mutate({ domain: domain.trim() });
  };
  return (
    <form ref={form} className="space-y-3" onSubmit={submit} noValidate>
      <h2 className="text-sm font-medium text-muted-foreground">{t('addTitle')}</h2>
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('domainLabel')} hint={t('domainHint')} error={fields.of('domain')} className="min-w-56 flex-1">
          {(control) => (
            <Input
              {...control}
              maxLength={253}
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="congty.vn"
              value={domain}
              onChange={(e) => {
                setDomain(e.target.value);
                fields.edit('domain');
              }}
            />
          )}
        </Field>
        <Button type="submit" className={TOUCH_BUTTON} disabled={add.isPending}>
          {t('add')}
        </Button>
      </div>
      {add.error && <ErrorText>{errorMessage(add.error)}</ErrorText>}
    </form>
  );
}

export function EmailPage() {
  const t = useTranslations('email');
  const { slug } = useParams({ strict: false });
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const [watchUntil, setWatchUntil] = useState(0);
  const domains = useQuery({
    ...orpc.email.domains.queryOptions(),
    enabled: canManage,
    refetchInterval: (query) => (query.state.data?.domains.some((d) => d.checkedAt === null) || Date.now() < watchUntil ? POLL_MS : false),
  });
  if (!me.data) return <CardSkeleton />;
  if (!canManage) {
    return (
      <div className="mx-auto max-w-4xl space-y-6">
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <p className="text-sm text-muted-foreground" role="status">
          {t('managersOnly')}
        </p>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title={t('title')} subtitle={t('subtitle')} />
      <Tabs defaultValue="templates" className="space-y-4">
        <TabsList>
          <TabsTrigger value="templates" className={TOUCH_BUTTON}>
            {t('tabs.templates')}
          </TabsTrigger>
          <TabsTrigger value="messages" className={TOUCH_BUTTON}>
            {t('tabs.messages')}
          </TabsTrigger>
          <TabsTrigger value="domains" className={TOUCH_BUTTON}>
            {t('tabs.domains')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="templates">
          <EmailTemplatesPanel />
        </TabsContent>
        <TabsContent value="messages">
          <EmailMessagesPanel />
        </TabsContent>
        <TabsContent value="domains" className="space-y-6">
          <Card className="p-4">
            <AddDomain />
          </Card>
          {domains.isError ? (
            <ErrorText>{t('loadError')}</ErrorText>
          ) : !domains.data ? (
            <CardSkeleton />
          ) : domains.data.domains.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <div className="space-y-4">
              {domains.data.domains.map((domain) => (
                <DomainCard key={domain.id} domain={domain} onChecked={() => setWatchUntil(Date.now() + WATCH_MS)} />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
