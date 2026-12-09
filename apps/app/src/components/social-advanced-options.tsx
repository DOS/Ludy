// SPDX-License-Identifier: AGPL-3.0-only
// One closed disclosure for a channel's optional automations (#3656): remove at, auto-reply, first comment, thread and
// repost rule. Closed by default so the settings and the preview come first; open from the start when one is already set,
// so a rule that is on is never hidden.
import { useEffect, useState, type ReactNode } from 'react';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';

export function AdvancedOptions({ title, filled, children }: { title: string; filled: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(filled);
  // A rule that turns on after the first draw (a time applied to every channel, a restored draft, the latest version) opens the group.
  useEffect(() => {
    if (filled) setOpen(true);
  }, [filled]);
  return (
    <DisclosureCard title={title} open={open} onOpenChange={setOpen} data-testid="advanced-options">
      <div className="space-y-3">{children}</div>
    </DisclosureCard>
  );
}
