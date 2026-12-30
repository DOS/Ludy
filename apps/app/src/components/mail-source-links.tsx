// SPDX-License-Identifier: AGPL-3.0-only
// "Open email" links under text that carries an email address written by Ludy Mail (#14028). Mail itself
// still decides who may read the email.

import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { findMailSourceRefs } from '../lib/mail-source-links.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function MailSourceLinks({ text, slug }: { text: string | null | undefined; slug: string }) {
  const t = useTranslations('mailSourceLinks');
  const refs = findMailSourceRefs(text ?? '', slug);
  if (refs.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
      {refs.map((ref, index) => (
        <Link
          key={`${ref.mailbox}/${ref.thread}`}
          to="/$slug/mail"
          params={{ slug }}
          search={{ mailbox: ref.mailbox, thread: ref.thread }}
          className={`font-medium text-link underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${PHONE_TARGET}`}
          data-testid="mail-source-link"
        >
          {refs.length === 1 ? t('open') : t('openNumbered', { number: String(index + 1) })}
        </Link>
      ))}
    </div>
  );
}
