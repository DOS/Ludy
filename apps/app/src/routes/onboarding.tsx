import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { OrgKind } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { ErrorText, Field, Logo, OrgLeftNotice, ScreenTitle, focusFirstInvalid, useFieldErrors } from '../components/ui.tsx';
import { DEFAULT_ORG_KIND, OrgKindPicker } from '../components/org-kind-picker.tsx';
import { SupportLink } from '../components/support-link.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { signOut } from '../lib/session-actions.ts';

// A new org (#6923): only its name and organization kind are asked up front; tax code, address and invitations live in Settings.
export function OnboardingPage() {
  const navigate = useNavigate();
  const t = useTranslations('onboarding');
  const tc = useTranslations('common');
  const me = useQuery(orpc.me.get.queryOptions());
  const hasOrgs = (me.data?.orgs.length ?? 0) > 0;
  const [name, setName] = useState('');
  // The type of the company (ADR-0053 amendment, #4802): "Một mình tôi" unless the owner says there is staff.
  const [kind, setKind] = useState<OrgKind>(DEFAULT_ORG_KIND);
  // The field's problem sits under it (#1515): checked on submit.
  const fields = useFieldErrors<'name'>(() => (name.trim() ? null : t('nameRequired')));

  // One idempotency key per name: a retried submit returns the org the first one created instead of a second.
  const attempt = useRef<{ name: string; key: string } | null>(null);
  const create = useMutation({
    mutationFn: async (input: { name: string; kind: OrgKind }) => {
      // The type is part of the request, so a retry that changed it is a new one.
      const attemptName = `${input.kind}:${input.name}`;
      if (attempt.current?.name !== attemptName) attempt.current = { name: attemptName, key: crypto.randomUUID() };
      return client.org.create({ name: input.name, kind: input.kind, idempotencyKey: attempt.current.key });
    },
    onSuccess: async (org) => {
      await queryClient.invalidateQueries();
      await navigate({ to: '/o/$slug/overview', params: { slug: org.slug } });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!fields.checkAll(['name'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    // The server trims the name, so the key follows the trimmed name.
    create.mutate({ name: name.trim(), kind });
  }

  return (
    <main className="flex min-h-full flex-col items-center justify-center bg-background px-4 py-16">
      <Card className="block w-full max-w-md p-6">
        <OrgLeftNotice />
        <Logo />
        <ScreenTitle name={hasOrgs ? t('titleAnother') : t('title')} />
        <h1 className="mt-6 text-lg font-semibold text-foreground">{hasOrgs ? t('titleAnother') : t('title')}</h1>
        <form className="mt-6 space-y-3" noValidate onSubmit={submit}>
          <Field label={t('nameLabel')} error={fields.of('name')}>
            {(control) => (
              <Input
                {...control}
                required
                maxLength={200}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  fields.edit('name');
                }}
                placeholder={t('namePlaceholder')}
              />
            )}
          </Field>
          <OrgKindPicker value={kind} onChange={setKind} />
          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
          <Button type="submit" size="lg" className="w-full" loading={create.isPending}>
            {t('create')}
          </Button>
        </form>
        <div className="mt-4 flex items-center justify-between text-sm">
          {hasOrgs ? (
            <Link to="/" className="text-subtle-foreground hover:text-muted-foreground">
              {t('back')}
            </Link>
          ) : (
            <span />
          )}
          <button type="button" className="text-subtle-foreground hover:text-muted-foreground" onClick={() => void signOut()}>
            {tc('signOut')}
          </button>
        </div>
      </Card>
      {/* Help in the same place as on every screen of the app (DESIGN.md §7, 3.2.6; #1516). */}
      <SupportLink className="mt-4 text-sm text-link" />
    </main>
  );
}
