import { useNavigate } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { MfaChallengeForm } from '../components/two-factor.tsx';
import { Card } from '@ludy/ui/components/card';
import { Logo, ScreenTitle } from '../components/ui.tsx';
import { SupportLink } from '../components/support-link.tsx';
import { oauthSignInConfig } from '../lib/auth.ts';
import { signOut } from '../lib/session-actions.ts';

export function MfaPage() {
  const navigate = useNavigate();
  const root = useTranslations();
  const t = useTranslations('twoFactor');
  const oauth = oauthSignInConfig();
  return (
    <main className="flex min-h-full flex-col items-center justify-center bg-background px-4 py-16">
      <Card className="relative block w-full max-w-sm p-6">
        <Logo />
        <ScreenTitle name={t('title')} />
        <h1 className="mt-6 text-lg font-semibold text-foreground">{t('title')}</h1>
        {!oauth && <p className="mt-1 text-sm text-muted-foreground">{t('signInIntro')}</p>}
        <div className="mt-6">
          <MfaChallengeForm onVerified={() => navigate({ to: '/' })} returnPath="/" autoRedirect />
        </div>
        <button className="mt-4 min-h-11 text-sm text-subtle-foreground hover:text-muted-foreground" onClick={() => void signOut()}>
          {root('common.signOut')}
        </button>
      </Card>
      {/* Help in the same place as on every screen of the app (DESIGN.md §7, 3.2.6; #1516). */}
      <SupportLink className="mt-4 text-sm text-link" />
    </main>
  );
}
