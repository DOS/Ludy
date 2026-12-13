// SPDX-License-Identifier: AGPL-3.0-only
// Unified connection shell shared by Ludy Desktop, Chrome Extension (/connect), OAuth/MCP consent (/oauth/interaction/$uid),
// and the post-connect confirmation page (/connect/done) (#8612).
import type { ReactNode } from 'react';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { ScreenTitle } from './ui.tsx';

export interface UnifiedConnectShellProps {
  title: string;
  clientLabel: string;
  subtitle?: string | undefined;
  testId?: string | undefined;
  children: ReactNode;
}

export function UnifiedConnectShell({
  title,
  clientLabel,
  subtitle,
  testId,
  children,
}: UnifiedConnectShellProps) {
  return (
    <main className="flex min-h-screen w-full items-center justify-center bg-background px-4 py-8">
      <Card
        className="mx-auto w-full max-w-md gap-5 p-6 shadow-sm"
        {...(testId ? { 'data-testid': testId } : {})}
      >
        <ScreenTitle name={title} />
        <header className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <img src="/favicon.svg" alt="" className="size-7 rounded-md" aria-hidden="true" />
            <Badge variant="secondary" data-testid="connect-client-badge">
              {clientLabel}
            </Badge>
          </div>
          <div className="space-y-1">
            <h1 className="text-lg font-semibold tracking-tight text-foreground">{title}</h1>
            {subtitle ? <p className="text-sm text-muted-foreground">{subtitle}</p> : null}
          </div>
        </header>
        {children}
      </Card>
    </main>
  );
}
