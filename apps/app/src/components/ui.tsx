// App-level building blocks composed from the @ludy/ui design system. Screens import primitives (Button, Input,
// Card, Badge, ...) from @ludy/ui directly and these composites from here.
import { Alert } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Empty as EmptyRoot, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@ludy/ui/components/empty';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Label } from '@ludy/ui/components/label';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Spinner as SpinnerIcon } from '@ludy/ui/components/spinner';
import { Table, TableBody, TableFooter, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { brandName } from '../i18n/brand.ts';
import { errorMessage, takeOrgLeftNotice } from '../lib/api.ts';
import { SM_UP, useMediaQuery } from '../lib/media.ts';
import { useScrollRoom } from '../lib/scroll-room.ts';
import { useScreenTitle } from '../lib/screen-title.ts';

const PAGE_CANVAS_VARIANTS = {
  default: 'w-full space-y-6',
  narrow: 'w-full max-w-3xl space-y-6',
  readable: 'w-full max-w-5xl space-y-6',
  wide: 'w-full max-w-7xl space-y-6',
  full: 'h-full w-full',
} as const;

export type PageCanvasVariant = keyof typeof PAGE_CANVAS_VARIANTS;

// Standardizes outer vertical rhythm and container width without adding double padding on top of org-layout (#7771).
export function PageCanvas({
  variant = 'default',
  className,
  children,
}: {
  variant?: PageCanvasVariant;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div data-slot="page-canvas" data-variant={variant} className={cn('min-w-0', PAGE_CANVAS_VARIANTS[variant], className)}>
      {children}
    </div>
  );
}

// titleId: the title can take the focus by this id (a page that moves the focus there when it opens, #1230).
// The title is also the screen's name: the tab's title and what the shell announces on a navigation (#2115).
// Static explanatory `subtitle` collapses into the `(i)` InfoPopover (preferring explicit `info` when both are
// passed) so page headers stay a single clean row; only dynamic per-record / live status metadata opts into
// `inlineSubtitle` (#13506).
export function PageHeader({
  title,
  subtitle,
  inlineSubtitle,
  actions,
  titleId,
  info,
  infoLabel,
  breadcrumb,
}: {
  title: string;
  subtitle?: string | undefined;
  inlineSubtitle?: string | undefined;
  actions?: ReactNode;
  titleId?: string;
  info?: ReactNode;
  infoLabel?: string;
  breadcrumb?: ReactNode;
}) {
  useScreenTitle(title);
  const tCommon = useTranslations('common');
  const hasInfo = info !== undefined && info !== null && info !== false && (typeof info !== 'string' || info.trim() !== '');
  const popoverContent = hasInfo ? info : subtitle?.trim() ? subtitle : undefined;
  const trimmedInlineSubtitle = typeof inlineSubtitle === 'string' && inlineSubtitle.trim() ? inlineSubtitle : undefined;
  return (
    <div className="mb-6">
      {breadcrumb && <div className="mb-1.5 text-xs text-muted-foreground">{breadcrumb}</div>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h1 id={titleId} tabIndex={titleId ? -1 : undefined} className="text-xl font-semibold tracking-tight text-foreground outline-none">
              {title}
            </h1>
            {popoverContent && (
              <InfoPopover label={infoLabel ?? tCommon('infoAbout', { title })} side="bottom" align="start">
                {popoverContent}
              </InfoPopover>
            )}
          </div>
          {trimmedInlineSubtitle && <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{trimmedInlineSubtitle}</p>}
        </div>
        {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  );
}

/** Names the screen where the page has no PageHeader (sign-in, an invite, not found): its tab title and announcement. */
export function ScreenTitle({ name }: { name: string }) {
  useScreenTitle(name);
  return null;
}

export function Empty({
  title,
  hint,
  action,
  icon,
  compact = false,
  className,
}: {
  title: string;
  hint?: string | undefined;
  action?: ReactNode;
  icon?: ReactNode;
  compact?: boolean;
  className?: string | undefined;
}) {
  return (
    <EmptyRoot className={cn('border border-border/60 bg-muted/25', compact ? 'px-4 py-6' : 'px-6 py-12', className)}>
      <EmptyHeader>
        {icon ? <EmptyMedia variant="icon">{icon}</EmptyMedia> : null}
        <EmptyTitle className="text-foreground">{title}</EmptyTitle>
        {hint && <EmptyDescription className="text-subtle-foreground">{hint}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </EmptyRoot>
  );
}

// `id`: a field whose problem this text explains names it in its aria-describedby.
export function ErrorText({ id, children }: { id?: string | undefined; children: ReactNode }) {
  return (
    <Alert id={id} variant="destructive" className="border-destructive/30 bg-destructive/10">
      {children}
    </Alert>
  );
}

// The focus of a retry (#6193). A list with no data goes back to its skeleton while it retries, so the alert and its button are unmounted and a new one mounts if the retry fails again; an alert that stays (a refresh that
// failed under rows already shown) has its button disabled while it refetches, and a disabled button cannot take the focus. So the click only marks that a retry is under way, and the alert that is on screen once the refetch has
// settled (the same one, enabled again, or the new one) takes the focus. The mark lapses after a moment: a retry that succeeds leaves no alert to take it.
export const retryFocus = { pending: false };
export async function retryLoad(refetch: () => unknown, lapseMs = 1500): Promise<void> {
  retryFocus.pending = true;
  try {
    await refetch();
  } finally {
    setTimeout(() => {
      retryFocus.pending = false;
    }, lapseMs);
  }
}

// A list or a card that failed to load (follow-up #6193; DESIGN.md 4.3 and 5.3): the same destructive alert as `ErrorText`, the message worded in the catalog (`errorMessage`, so a network failure and a kernel code read in the
// product's words and never as server internals), and the one action that fixes it, "Thử lại", which only re-reads the query (`refetch`): nothing typed or selected is lost. The button is busy while it refetches, is 44 px on a phone
// and the alert gets the focus back after a failed retry (see `retryFocus`). Not for a form's submit error: a mutation keeps its own handling.
export function LoadError({ error, refetch, isFetching = false }: { error: unknown; refetch: () => unknown; isFetching?: boolean }) {
  const t = useTranslations('common');
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (retryFocus.pending && !isFetching) {
      retryFocus.pending = false;
      button.current?.focus();
    }
  }, [isFetching]);
  return (
    <Alert variant="destructive" className="border-destructive/30 bg-destructive/10" data-testid="load-error">
      <p>{errorMessage(error)}</p>
      <Button ref={button} type="button" variant="outline" size="sm" loading={isFetching} className="mt-2 min-h-11 md:min-h-8" onClick={() => void retryLoad(refetch)} data-testid="load-error-retry">
        {t('retry')}
      </Button>
    </Alert>
  );
}

// A form field's error sits under it and is linked to it (DESIGN.md §4.2, #1515): the control has an id, aria-invalid
// while it shows an error, and aria-describedby naming its hint and its error, so a screen reader reads them with it.
export interface FieldControl {
  id: string;
  'aria-invalid': true | undefined;
  'aria-describedby': string | undefined;
}

export const fieldHintId = (id: string) => `${id}-hint`;
export const fieldErrorId = (id: string) => `${id}-error`;

// The attributes of a control whose hint and error are rendered with the ids above.
export function fieldControl(id: string, { hint = false, error = false }: { hint?: boolean; error?: boolean } = {}): FieldControl {
  const describedBy = [hint && fieldHintId(id), error && fieldErrorId(id)].filter(Boolean).join(' ');
  return { id, 'aria-invalid': error || undefined, 'aria-describedby': describedBy || undefined };
}

// The error under a field whose layout is its own; nothing while the field is valid.
export function FieldError({ id, className, children }: { id: string; className?: string; children?: ReactNode }) {
  if (!children) return null;
  return (
    <p id={fieldErrorId(id)} className={cn('text-xs text-destructive', className)}>
      {children}
    </p>
  );
}

// A label above its control, then the hint and the error under it. The control is rendered by `children` with the
// attributes that link it to them; `label` may be left out when the control is named by aria-label.
export function Field({
  id: given,
  label,
  hint,
  error,
  className,
  children,
}: {
  id?: string;
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: (control: FieldControl) => ReactNode;
}) {
  const generated = useId();
  const id = given ?? generated;
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      {label != null && (
        <Label htmlFor={id} className="font-normal text-muted-foreground">
          {label}
        </Label>
      )}
      {children(fieldControl(id, { hint: Boolean(hint), error: Boolean(error) }))}
      {hint && (
        <p id={fieldHintId(id)} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      <FieldError id={id}>{error}</FieldError>
    </div>
  );
}

const FOCUSABLE = ':is(input:not([type="hidden"]), select, textarea, button, [tabindex]):not([tabindex="-1"], :disabled)';

// On a refused submit: the focus goes to the first field marked invalid, or into it when it is a group (a fieldset of
// checkboxes), so the user lands on the problem and hears its error. False when no field is marked.
export function focusFirstInvalid(form: ParentNode | null | undefined): boolean {
  const first = form?.querySelector<HTMLElement>('[aria-invalid="true"]');
  const target = first?.matches(FOCUSABLE) ? first : first?.querySelector<HTMLElement>(FOCUSABLE);
  target?.focus();
  return Boolean(target);
}

// Roughly what a browser's type="email" field accepts (the HTML standard's pattern), for forms that word their own errors.
const EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
export const isEmailAddress = (value: string) => EMAIL.test(value.trim());

// The errors a form shows under its fields (DESIGN.md §4.2: on blur and on submit, not on every keystroke). `check`
// words the problem of a field's current value, or returns null. Leaving a field with something in it checks it (an
// empty required field waits for the submit); editing a field hides its error until it is checked again; checkAll, on
// submit, checks the fields given and shows their errors at once, so focusFirstInvalid finds them right after.
export function useFieldErrors<K extends string>(check: (field: K) => string | null) {
  const [errors, setErrors] = useState<Partial<Record<K, string | null>>>({});
  const show = (field: K, error: string | null) => setErrors((current) => ({ ...current, [field]: error }));
  return {
    of: (field: K): string | undefined => errors[field] ?? undefined,
    check: (field: K): boolean => {
      const error = check(field);
      show(field, error);
      return error === null;
    },
    blur: (field: K, value: string) => {
      if (value.trim()) show(field, check(field));
    },
    edit: (field: K) => {
      if (errors[field]) show(field, null);
    },
    reset: () => setErrors({}),
    checkAll: (fields: readonly K[]): boolean => {
      const next: Partial<Record<K, string | null>> = {};
      for (const field of fields) next[field] = check(field);
      flushSync(() => setErrors(next));
      return fields.every((field) => !next[field]);
    },
  };
}

// Read from storage once per page load, so a second render (or React StrictMode's double initializer) still sees it.
let orgLeftNotice: ReturnType<typeof takeOrgLeftNotice> | undefined;
function orgLeftOnce() {
  if (orgLeftNotice === undefined) orgLeftNotice = takeOrgLeftNotice();
  return orgLeftNotice;
}

// Shown once after this tab left an org whose owner revoked this session there (issue #247).
export function OrgLeftNotice() {
  const t = useTranslations('common');
  const [left, setLeft] = useState(orgLeftOnce);
  if (!left) return null;
  return (
    <Alert role="status" className="mb-4 flex items-start justify-between gap-3">
      <span>{t('orgLeft', { org: left.name })}</span>
      <button type="button" className="shrink-0 text-subtle-foreground hover:text-muted-foreground" onClick={() => {
          orgLeftNotice = null;
          setLeft(null);
        }}>
        {t('close')}
      </button>
    </Alert>
  );
}

// Something that worked and the user should read (an email link confirmed, a setting saved); a status, not an alert.
export function Notice({ children, id }: { children: ReactNode; id?: string | undefined }) {
  return (
    <Alert id={id} role="status" className="border-success/30 bg-success/10 text-success">
      {children}
    </Alert>
  );
}

export function Spinner({
  className,
  label,
  'aria-label': ariaLabel,
  role,
  'aria-hidden': ariaHidden,
}: {
  className?: string | undefined;
  label?: string | undefined;
  'aria-label'?: string | undefined;
  role?: ComponentPropsWithoutRef<'svg'>['role'];
  'aria-hidden'?: ComponentPropsWithoutRef<'svg'>['aria-hidden'];
}) {
  const t = useTranslations('common');
  const isHidden = ariaHidden === true || ariaHidden === 'true';
  const resolvedLabel = label ?? ariaLabel ?? t('loading');
  return (
    <SpinnerIcon
      className={cn('text-ring', className)}
      {...(label !== undefined ? { label } : {})}
      {...(isHidden ? {} : { 'aria-label': resolvedLabel })}
      {...(role !== undefined ? { role } : {})}
      {...(ariaHidden !== undefined ? { 'aria-hidden': ariaHidden } : {})}
    />
  );
}

// While a table loads (DESIGN.md §4.3 and §5.3, #1379): the table's card, its header strip and rows of its own height,
// so the page does not jump when the rows arrive. The region says it is busy; the bars say nothing to screen readers.
export function TableSkeleton({
  columns = 4,
  rows = 5,
  className,
  rowClassName,
}: {
  columns?: number;
  rows?: number;
  className?: string;
  rowClassName?: string;
}) {
  const t = useTranslations('common');
  const cells = Array.from({ length: columns }, (_, i) => i);
  return (
    <div aria-busy="true" className={cn('overflow-hidden rounded-xl border bg-card', className)}>
      <span className="sr-only">{t('loading')}</span>
      <div className="flex h-9 items-center gap-6 bg-muted px-3">
        {cells.map((i) => (
          <Skeleton key={i} className="h-3 flex-1 bg-background/70" />
        ))}
      </div>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className={cn('flex items-center gap-6 border-t px-3', rowClassName ?? 'h-9')}>
          {cells.map((i) => (
            // The first column holds a name, the others shorter values: the bars follow that shape.
            <Skeleton key={i} className={cn('h-3.5', i === 0 ? 'flex-[2]' : 'flex-1')} />
          ))}
        </div>
      ))}
    </div>
  );
}

// While a list of cards loads (journal entries, tasks, notifications): cards of the list's height, as above.
export function ListSkeleton({ rows = 3 }: { rows?: number }) {
  const t = useTranslations('common');
  return (
    <div aria-busy="true" className="space-y-3">
      <span className="sr-only">{t('loading')}</span>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="space-y-2.5 rounded-xl border bg-card p-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-3 w-2/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}

// A page's title and subtitle while it loads, where PageHeader puts them.
function HeaderSkeleton() {
  return (
    <div className="mb-6 space-y-2">
      <Skeleton className="h-6 w-56 max-w-full" />
      <Skeleton className="h-4 w-80 max-w-full" />
    </div>
  );
}

// While a whole page loads (DESIGN.md §5.3, #2005, #11741): its header and, below it, a table, a list of cards or a
// single-column stack of settings cards matching SettingsFrame's `max-w-4xl` rhythm so loading never shifts tracks.
export function PageSkeleton({ body = 'table', columns }: { body?: 'table' | 'list' | 'cards'; columns?: number }) {
  return (
    <PageCanvas>
      <HeaderSkeleton />
      {body === 'table' ? (
        <TableSkeleton {...(columns ? { columns } : {})} />
      ) : body === 'list' ? (
        <ListSkeleton />
      ) : (
        <div className="grid max-w-4xl gap-6">
          {[0, 1, 2].map((i) => (
            <CardSkeleton key={i} className="min-h-36" />
          ))}
        </div>
      )}
    </PageCanvas>
  );
}

// While the rows of a settings card load: the card's divided rows, a name on the left and a value on the right.
export function RowsSkeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  const t = useTranslations('common');
  return (
    <div aria-busy="true" className={cn('mt-3 divide-y', className)}>
      <span className="sr-only">{t('loading')}</span>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="flex min-h-11 items-center gap-6 py-3">
          <Skeleton className="h-3.5 w-1/3" />
          <Skeleton className="ml-auto h-3 w-1/5" />
        </div>
      ))}
    </div>
  );
}

// While a card loads: its title and a few lines of text.
export function CardSkeleton({ className }: { className?: string }) {
  const t = useTranslations('common');
  return (
    <div aria-busy="true" className={cn('space-y-2.5 rounded-xl border bg-card p-4 accounting-shimmer', className)}>
      <span className="sr-only">{t('loading')}</span>
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

// While a source document loads: a page-shaped block where an image appears, a short box where a PDF or an XML file's
// link does.
export function DocumentSkeleton({ image }: { image: boolean }) {
  const t = useTranslations('common');
  return (
    <div aria-busy="true">
      <span className="sr-only">{t('loading')}</span>
      <Skeleton className={cn('w-full rounded-lg', image ? 'aspect-[3/4]' : 'h-20')} />
    </div>
  );
}

// While a proposal loads: its header, the parties card and the lines on the left, the document panel on the right, as
// the proposal page lays them out.
export function ProposalSkeleton() {
  // The lines' table skeleton says it is loading; the rest are bars.
  return (
    <div aria-busy="true">
      <Skeleton className="h-4 w-24" />
      <div className="mt-3">
        <HeaderSkeleton />
      </div>
      <div className="grid gap-6 lg:grid-cols-5">
        <div className="min-w-0 space-y-6 lg:col-span-3">
          <div className="grid gap-4 rounded-xl border bg-card p-4 sm:grid-cols-2">
            {[0, 1].map((i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="h-3 w-1/4" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
          <TableSkeleton columns={4} rows={4} />
        </div>
        <div className="min-w-0 rounded-xl border bg-card p-4 lg:col-span-2">
          <Skeleton className="mb-3 h-4 w-1/4" />
          <Skeleton className="aspect-[3/4] w-full rounded-lg" />
        </div>
      </div>
    </div>
  );
}

// A table with one header row; the body rows are TableRow/TableCell from @ludy/ui. `numeric` lists the columns that
// hold amounts: their headers are right-aligned like the amounts (DESIGN.md 4.3).
// A list's table (DESIGN.md §4.3). Its header stays in view (#1444): a table taller than the window scrolls inside its
// card, under a pinned header, and only then becomes a tab stop, so the keyboard can scroll it too. The same when it
// scrolls sideways, as on a phone, where the table is wider than the screen (#1517).
// A total's top rule: twice the hairline between rows and darker, so a total is set apart by more than its weight or a
// color (DESIGN.md §4.3, #2002). The foreground token keeps it visible in both themes.
export const TOTAL_RULE = 'border-t-2 border-t-foreground/40';

// `foot` holds the table's totals rows: a <tfoot>, which screen readers announce as the table's footer, under the rule.
// `stacked` (#3649): below `sm` the rows are cards, one cell under another with the header row left out, so a phone reaches every cell and button without scrolling sideways; from `sm` up it is the
// table. A cell with `data-label` prints it before its value on a phone, where the header that named the column is gone. Buttons and selects in a card are 44 px high. Only a list whose cells read
// well one under another opts in.
const STACKED =
  'max-sm:min-w-0 max-sm:[&_thead]:hidden max-sm:[&_tbody]:block max-sm:[&_tbody]:space-y-2 max-sm:[&_tbody]:p-2 ' +
  'max-sm:[&_tr]:block max-sm:[&_tr]:rounded-lg max-sm:[&_tr]:border max-sm:[&_tbody_tr:last-child]:border-b ' +
  'max-sm:[&_td]:block max-sm:[&_td]:px-0 max-sm:[&_td]:py-1 max-sm:[&_td]:text-left max-sm:[&_td:empty]:hidden max-sm:[&_tr]:p-3 ' +
  'max-sm:[&_th:first-child:not([colspan])]:static! max-sm:[&_td:first-child:not([colspan])]:static! max-sm:[&_td:first-child:not([colspan])]:bg-transparent! max-sm:[&_td:first-child:not([colspan])]:shadow-none! ' +
  'max-sm:[&_td[data-label]:not(:empty)]:before:mr-1 max-sm:[&_td[data-label]:not(:empty)]:before:text-xs max-sm:[&_td[data-label]:not(:empty)]:before:text-subtle-foreground max-sm:[&_td[data-label]:not(:empty)]:before:content-[attr(data-label)] ' +
  'max-sm:[&_td:not([colspan])_button]:min-h-11 max-sm:[&_td:not([colspan])_select]:min-h-11 max-sm:[&_td:not([colspan])>a]:inline-flex max-sm:[&_td:not([colspan])>a]:min-h-11 max-sm:[&_td:not([colspan])>a]:items-center';

export function DataTable({ head, numeric = [], foot, stacked = false, stickyFirstCol = false, fit = false, scrollFade = false, children }: { head: ReactNode[]; numeric?: number[]; foot?: ReactNode; stacked?: boolean; stickyFirstCol?: boolean; fit?: boolean; scrollFade?: boolean; children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  // The header row is pinned inside the scroll box: a row the keyboard focuses stops below it (#1575).
  const header = useRef<HTMLTableSectionElement>(null);
  useScrollRoom(header, 'top', scroller);
  const [scrolls, setScrolls] = useState(false);
  const [scrolledToEnd, setScrolledToEnd] = useState(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      setScrolls(el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);
      setScrolledToEnd(el.scrollWidth <= el.clientWidth + 1 || el.scrollLeft + el.clientWidth >= el.scrollWidth - 1);
    };
    measure();
    el.addEventListener('scroll', measure);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', measure);
      observer.disconnect();
    };
  }, []);
  return (
    <div className={cn('overflow-hidden rounded-xl border bg-card print:overflow-visible', stacked && 'max-sm:border-0 max-sm:bg-transparent')}>
      <Table
        stickyFirstCol={stickyFirstCol}
        className={cn(fit ? 'min-w-0' : 'min-w-[640px]', '[&_td]:whitespace-normal print:min-w-0', stacked && STACKED)}
        container={{ ref: scroller, className: cn('app-shell-scroll max-h-[max(24rem,calc(100dvh-10rem))] overflow-y-auto print:max-h-none print:overflow-visible', stacked && 'max-sm:max-h-none max-sm:overflow-visible', scrollFade && !scrolledToEnd && 'accounting-table-scroll-fade'), tabIndex: scrolls ? 0 : undefined }}
      >
        {/* The rule under the header is a shadow: a collapsed border does not move with a sticky row. */}
        <TableHeader ref={header} className="sticky top-0 z-10 bg-muted [&_th]:bg-muted [&_th]:shadow-[inset_0_-1px_0_var(--color-border)] [&_tr]:border-b-0">
          <TableRow className="hover:bg-transparent">
            {head.map((h, i) => (
              <TableHead key={i} className={cn('text-subtle-foreground', numeric.includes(i) && 'text-right')}>
                {h}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>{children}</TableBody>
        {foot && <TableFooter className={cn(TOTAL_RULE, '[&_tr]:hover:bg-transparent')}>{foot}</TableFooter>}
      </Table>
    </div>
  );
}

// The Ludy mark (four keys that spell L, U, D and Y, the Y key teal), the same as on the marketing site.
export function LogoMark({ className = 'size-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 92 92" className={className} aria-hidden="true">
      <path className="fill-brand-lip" d="M0 15A11 11 0 0 1 11 4H32A11 11 0 0 1 43 15V32A11 11 0 0 1 32 43H11A11 11 0 0 1 0 32ZM49 15A11 11 0 0 1 60 4H81A11 11 0 0 1 92 15V32A11 11 0 0 1 81 43H60A11 11 0 0 1 49 32ZM0 64A11 11 0 0 1 11 53H32A11 11 0 0 1 43 64V81A11 11 0 0 1 32 92H11A11 11 0 0 1 0 81Z" />
      <path className="fill-brand-spark-lip" d="M49 64A11 11 0 0 1 60 53H81A11 11 0 0 1 92 64V81A11 11 0 0 1 81 92H60A11 11 0 0 1 49 81Z" />
      <path className="fill-brand" d="M0 11A11 11 0 0 1 11 0H32A11 11 0 0 1 43 11V28A11 11 0 0 1 32 39H11A11 11 0 0 1 0 28ZM49 11A11 11 0 0 1 60 0H81A11 11 0 0 1 92 11V28A11 11 0 0 1 81 39H60A11 11 0 0 1 49 28ZM0 60A11 11 0 0 1 11 49H32A11 11 0 0 1 43 60V77A11 11 0 0 1 32 88H11A11 11 0 0 1 0 77Z" />
      <path className="fill-brand-spark" d="M49 60A11 11 0 0 1 60 49H81A11 11 0 0 1 92 60V77A11 11 0 0 1 81 88H60A11 11 0 0 1 49 77Z" />
      <path className="fill-none stroke-brand-ink" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" d="M14.85 8.1V30.9H28.15M61.95 8.1V22.35A8.55 8.55 0 0 0 79.05 22.35V8.1M12 57.1H19.6A11.4 11.4 0 0 1 19.6 79.9H12Z" />
      <path className="fill-none stroke-brand-spark-ink" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" d="M61.95 57.1L70.5 69.1L79.05 57.1M70.5 69.1V79.9" />
    </svg>
  );
}

export function Logo() {
  return (
    <span className="inline-flex items-center gap-2 font-semibold tracking-tight text-foreground">
      <LogoMark className="h-6 w-6" />
      {brandName()}
    </span>
  );
}

export interface PhoneActionBarProps {
  children: ReactNode;
  className?: string | undefined;
  placement?: 'fixed' | 'sticky' | undefined;
  scrollContainer?: RefObject<HTMLElement | null> | undefined;
  'data-testid'?: string | undefined;
  'aria-label'?: string | undefined;
}

// Thumb-zone action bar fixed or sticky to the bottom on phones (< 640px, sm:hidden). A control focused by the
// keyboard stops above it (#1575, WCAG 2.4.11) and interactive links/buttons keep >= 44px touch height. It is a labelled
// group (a bare label on a div is not announced), and it sits last in the DOM, so the keyboard reaches it after the record.
export function PhoneActionBar({
  children,
  className,
  placement = 'fixed',
  scrollContainer,
  'data-testid': testId = 'phone-action-bar',
  'aria-label': ariaLabel,
}: PhoneActionBarProps) {
  const t = useTranslations('common');
  const bar = useRef<HTMLDivElement>(null);
  useScrollRoom(bar, 'bottom', scrollContainer);
  return (
    <div
      ref={bar}
      role="group"
      data-testid={testId}
      aria-label={ariaLabel ?? t('phoneActions')}
      className={cn(
        placement === 'sticky' ? 'sticky bottom-0 z-20 mt-auto shrink-0' : 'fixed inset-x-0 bottom-0 z-20',
        'flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:hidden',
        '[&_button]:max-md:min-h-11 [&_a]:max-md:inline-flex [&_a]:max-md:min-h-11 [&_a]:max-md:items-center',
        className,
      )}
    >
      {children}
    </div>
  );
}

// Displays formatted monetary amounts in Be Vietnam Pro with tabular numerals and no line wrap (#7905).
export function MoneyText({ className, children, ...props }: ComponentPropsWithoutRef<'span'>) {
  return (
    <span data-slot="money-text" className={cn('font-sans tabular-nums whitespace-nowrap', className)} {...props}>
      {children}
    </span>
  );
}

// Displays codes, tax IDs, account numbers and document references in monospace with tabular numerals (#7905).
export function CodeText({ className, children, ...props }: ComponentPropsWithoutRef<'span'>) {
  return (
    <span data-slot="code-text" className={cn('font-mono tabular-nums', className)} {...props}>
      {children}
    </span>
  );
}

const PEEK_SHEET_SIZES = {
  default: 'sm:max-w-lg',
  wide: 'sm:max-w-2xl lg:max-w-3xl',
} as const;

export type PeekSheetSize = keyof typeof PEEK_SHEET_SIZES;

export interface PeekSheetProps {
  open: boolean;
  onClose: () => void;
  peekId: string;
  title: ReactNode;
  description?: ReactNode | undefined;
  badges?: ReactNode | undefined;
  closeLabel?: string | undefined;
  finalFocus?: ComponentProps<typeof SheetContent>['finalFocus'] | undefined;
  positionLabel?: string | undefined;
  canPrevious?: boolean | undefined;
  canNext?: boolean | undefined;
  previousLabel?: string | undefined;
  nextLabel?: string | undefined;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  actions?: ReactNode | undefined;
  size?: PeekSheetSize | undefined;
  children: ReactNode;
  'data-testid'?: string | undefined;
  className?: string | undefined;
}

// Right-hand inspection drawer for list rows (#4645): full screen on phones with primary actions in PhoneActionBar,
// column on desktop with SheetFooter, and K/J stepping controls in the header. Keeps the shared Sheet z-50 layer
// so VyDrawer and PeekSheet coordinate cleanly without z-index occlusion (#7905).
export function PeekSheet({
  open,
  onClose,
  peekId,
  title,
  description,
  badges,
  closeLabel,
  finalFocus,
  positionLabel,
  canPrevious = false,
  canNext = false,
  previousLabel,
  nextLabel,
  onPrevious,
  onNext,
  actions,
  size = 'default',
  children,
  'data-testid': testId = 'peek-sheet',
  className,
}: PeekSheetProps) {
  const t = useTranslations('common');
  const wide = useMediaQuery(SM_UP);
  const bodyRef = useRef<HTMLDivElement>(null);
  const resolvedClose = closeLabel ?? t('close');
  const resolvedPrevious = previousLabel ?? t('peek.previous');
  const resolvedNext = nextLabel ?? t('peek.next');
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        closeLabel={resolvedClose}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        data-peek-sheet={peekId}
        data-size={size}
        data-testid={testId}
        className={cn(PEEK_SHEET_SIZES[size], className)}
      >
        <SheetHeader>
          {(badges || onPrevious || onNext || positionLabel) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {badges ? <div className="flex flex-wrap items-center gap-1.5">{badges}</div> : <span />}
              {(onPrevious || onNext || positionLabel) && (
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  {positionLabel && <span className="mr-1 tabular-nums">{positionLabel}</span>}
                  {onPrevious && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={!canPrevious}
                      onClick={onPrevious}
                      aria-label={resolvedPrevious}
                      data-testid="peek-prev-btn"
                    >
                      {resolvedPrevious}
                    </Button>
                  )}
                  {onNext && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={!canNext}
                      onClick={onNext}
                      aria-label={resolvedNext}
                      data-testid="peek-next-btn"
                    >
                      {resolvedNext}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          <SheetTitle>{title}</SheetTitle>
          {description ? <SheetDescription>{description}</SheetDescription> : null}
        </SheetHeader>
        <SheetBody ref={bodyRef} className="space-y-4">
          {children}
        </SheetBody>
        {actions ? (
          wide ? (
            <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2">{actions}</SheetFooter>
          ) : (
            <PhoneActionBar placement="sticky" scrollContainer={bodyRef}>
              {actions}
            </PhoneActionBar>
          )
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
