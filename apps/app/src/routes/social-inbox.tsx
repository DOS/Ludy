// SPDX-License-Identifier: AGPL-3.0-only
// The Inbox of the Social app (CV3, #2306, plan docs/plan/conversations.md section 11): the comments on the org's posts and the private messages of its
// channels, together, in a unified edge-to-edge split workspace inside the standard CRM app shell (#13449). The comment inbox of CV1 (#2303) redirects
// here; a post page keeps its own "Bình luận" tab, a second view of the same comment conversations. How long conversations are kept is an org setting,
// in Settings (#3582); saved replies and auto-draft live in the Inbox settings drawer (#3673).
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useRef, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { CollapsibleAlertBar } from '@ludy/ui/components/collapsible-alert-bar';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';
import { AutoAttachmentAiControl, AutoDraftControl, SavedRepliesPanel, useAutoAttachmentAiState, useAutoDraftState, useSavedRepliesState } from '../components/conversation-drafts.tsx';
import { EmailAddressCard } from '../components/conversation-email-address.tsx';
import { WebChatWidgetCard } from '../components/web-chat-widget-card.tsx';
import { useMe } from '../components/conversation-inbox.tsx';
import { AvailabilityControl, InboxScreen } from '../components/conversation-inbox-screen.tsx';
import { ScreenTitle } from '../components/ui.tsx';
import { orpc } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { parseConversationInboxSearch, type InboxSearch } from '../lib/conversation-inbox.ts';
import { INBOX_SPLIT_UP, useMediaQuery } from '../lib/media.ts';
import { withSearch } from '../lib/search.ts';

export function SocialInboxPage() {
  const t = useTranslations('conversations.inbox');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search: InboxSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const split = useMediaQuery(INBOX_SPLIT_UP);
  const { canWrite, isAdmin } = useMe();
  const aiOn = getConfig().aiEnabled === true;
  const settingsOpen = search.settings === true;
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const setSettingsOpen = (open: boolean) => {
    void navigate({
      to: '/$slug/social/inbox',
      params: { slug },
      search: (prev) => withSearch(parseConversationInboxSearch(prev), { settings: open ? true : undefined }),
      replace: true,
    });
  };
  return (
    // On desktop (>= xl, split=true), the standard CRM subsidebar stays visible on the left and the Inbox renders edge-to-edge
    // immediately under the 40px GlobalTopBar with Hộp thư filter header + Settings in the list header and Availability in the list
    // footer (#13300, #13449). On mobile/tablet (< xl), the compact header stays visible and gives way when reading a thread (`data-reading`).
    // When the compact Vy dock is active on desktop (#13287), reserve a 56px bottom gutter inside the workspace canvas so the bottom-right trigger never overlaps the reply composer or panes.
    <div className="flex flex-col bg-background xl:h-[max(34rem,calc(100dvh-var(--shell-topbar-h)))] group-data-[vy-dock-compact=true]/main:xl:pb-14 max-xl:[&:has([data-reading=true])_[data-inbox-intro]]:hidden">
      <ScreenTitle name={t('pageTitle')} />
      {!split && (
        <header
          data-inbox-intro
          className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 overflow-x-clip border-b border-border/60 bg-background px-4 py-1.5"
        >
          <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">{t('pageTitle')}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <AvailabilityControl paused={settingsOpen} />
            <Button
              ref={settingsTriggerRef}
              type="button"
              variant="ghost"
              size="sm"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen(true)}
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              data-testid="inbox-settings-trigger"
            >
              <NavIcon name="settings" className="mr-1.5 size-3.5" />
              {t('settingsTrigger')}
            </Button>
          </div>
        </header>
      )}
      <UrgentListeningStrip slug={slug} paused={settingsOpen} />
      <InboxScreen
        search={search}
        covered={settingsOpen}
        settingsOpen={settingsOpen}
        onOpenSettings={() => setSettingsOpen(true)}
        settingsTriggerRef={settingsTriggerRef}
        onSearch={(next) => void navigate({ to: '/$slug/social/inbox', params: { slug }, search: next, replace: true })}
      />
      <InboxSettingsDrawer
        key={slug}
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        canWrite={canWrite}
        isAdmin={isAdmin}
        aiOn={aiOn}
        triggerRef={settingsTriggerRef}
      />
    </div>
  );
}

// Lightweight collapsible urgent listening alert strip at the top of Inbox (#9894 Slice 2).
function UrgentListeningStrip({ slug, paused }: { slug: string; paused: boolean }) {
  const t = useTranslations('conversations.inbox');
  const summary = useQuery({
    ...orpc.social.listening.items.summary.queryOptions({ input: {} }),
    enabled: !paused,
    retry: false,
  });
  const urgentCount = summary.data?.urgentCount ?? 0;
  if (urgentCount <= 0) return null;
  return (
    <div data-inbox-intro className="shrink-0 border-b border-border/60 bg-background px-4 py-2">
      <CollapsibleAlertBar
        tone="warning"
        title={t('listeningUrgentTitle')}
        count={urgentCount}
        data-testid="inbox-listening-urgent-strip"
        actions={
          <Link
            to="/$slug/social/listening"
            params={{ slug }}
            search={{ sentiment: 'urgent_complaint' }}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'max-md:min-h-11')}
            data-testid="inbox-listening-urgent-link"
          >
            {t('listeningUrgentAction')}
          </Link>
        }
      >
        <p className="text-xs text-muted-foreground">{t('listeningUrgentBody', { count: urgentCount })}</p>
      </CollapsibleAlertBar>
    </div>
  );
}

// Holds form draft and toggle mutation state per org in a sibling shell (not SocialInboxPage) so typing does not re-render InboxScreen, errors/in-flight saves survive closing, and offline users are never trapped in the drawer.
function InboxSettingsDrawer({
  open,
  onOpenChange,
  canWrite,
  isAdmin,
  aiOn,
  triggerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canWrite: boolean;
  isAdmin: boolean;
  aiOn: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations('conversations.inbox');
  const savedReplies = useSavedRepliesState();
  const autoDraft = useAutoDraftState();
  const autoAttachmentAi = useAutoAttachmentAiState();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={t('settingsDrawer.close')}
        data-testid="inbox-settings-sheet"
        className="sm:max-w-lg"
        finalFocus={() => {
          const trigger = triggerRef.current;
          if (trigger && trigger.getClientRects().length > 0) return trigger;
          return document.getElementById('main-content') ?? true;
        }}
      >
        <SheetHeader>
          <SheetTitle>{t('settingsDrawer.title')}</SheetTitle>
          <SheetDescription>{t(aiOn ? 'settingsDrawer.description' : 'settingsDrawer.descriptionNoAi')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-6">
          {open && (
            <>
              <SavedRepliesPanel canWrite={canWrite} state={savedReplies} />
              {aiOn && (
                <div className="space-y-4 border-t border-border pt-4 empty:hidden">
                  <AutoDraftControl isAdmin={isAdmin} set={autoDraft} />
                  <AutoAttachmentAiControl isAdmin={isAdmin} set={autoAttachmentAi} />
                </div>
              )}
              <div className="border-t border-border pt-4 empty:hidden">
                <EmailAddressCard embedded />
              </div>
              <div className="border-t border-border pt-4 empty:hidden">
                <WebChatWidgetCard canEdit={isAdmin} embedded />
              </div>
            </>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
