// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Accounting Partners management card (#11761, Refs #11267, ADR-0070):
// displays active and ended OAuth 2.1 partner grants with 1-click instant revoke,
// an immutable access audit log viewer filterable by grant, and configured directory
// partner cards when ACCOUNTING_PARTNER_DIRECTORY_JSON is set (strictly neutral when unset).
import { type QueryClient, useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isSafePartnerHttpsUrl,
  type AccountingPartnerDirectoryEntry,
  type PartnerAuditListItem,
  type PartnerGrantListItem,
  type PartnerScope,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { serverOrigin } from '../../lib/api-base.ts';
import { getConfig } from '../../lib/auth.ts';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface PartnerSettingsMember {
  userId: string;
  displayName: string | null;
  email: string;
}

const SCOPE_KEY: Record<PartnerScope, 'read' | 'dossier' | 'docRequest' | 'propose'> = {
  'finance:partner:read': 'read',
  'finance:partner:dossier': 'dossier',
  'finance:partner:doc-request': 'docRequest',
  'finance:partner:propose': 'propose',
};

export const PARTNER_GRANT_EXPIRY_WARN_DAYS = 7;
export const PARTNER_AUDIT_EXPORT_LIMIT = 200;
const MS_PER_DAY = 86_400_000;
const CSV_UTF8_BOM = '\uFEFF';
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
const EMPTY_GRANTS: readonly PartnerGrantListItem[] = [];
const EMPTY_PARTNERS: readonly AccountingPartnerDirectoryEntry[] = [];
const EMPTY_AUDIT_ROWS: readonly PartnerAuditListItem[] = [];

export const PARTNER_AUDIT_CSV_HEADERS = [
  'timestamp',
  'grantId',
  'clientId',
  'method',
  'endpoint',
  'httpStatus',
  'scopeUsed',
  'requestRef',
] as const;

export interface PartnerAuditExportResult {
  grantId: string;
  exportedCount: number;
  truncatedAtLimit: boolean;
  filename: string;
}

export function isPartnerGrantActive(grant: Pick<PartnerGrantListItem, 'revokedAt' | 'expiresAt'>, nowMs: number = Date.now()): boolean {
  if (grant.revokedAt !== null) return false;
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= nowMs) return false;
  return true;
}

export function daysUntilGrantExpiry(
  grant: Pick<PartnerGrantListItem, 'revokedAt' | 'expiresAt'>,
  nowMs: number = Date.now(),
): number | null {
  if (!Number.isFinite(nowMs) || grant.revokedAt !== null || grant.expiresAt === null) return null;
  const expiresMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) return null;
  return Math.ceil(remainingMs / MS_PER_DAY);
}

export function isPartnerGrantExpiringSoon(
  grant: Pick<PartnerGrantListItem, 'revokedAt' | 'expiresAt'>,
  nowMs: number = Date.now(),
  warnDays: number = PARTNER_GRANT_EXPIRY_WARN_DAYS,
): boolean {
  if (!Number.isFinite(nowMs) || grant.revokedAt !== null || grant.expiresAt === null) return false;
  if (!Number.isFinite(warnDays) || warnDays <= 0) return false;
  const expiresMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  const remainingMs = expiresMs - nowMs;
  return remainingMs > 0 && remainingMs <= warnDays * MS_PER_DAY;
}

export function escapePartnerAuditCsvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX_RE.test(raw) || FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildPartnerAuditCsv(rows: readonly PartnerAuditListItem[]): string {
  const lines: string[] = [PARTNER_AUDIT_CSV_HEADERS.map(escapePartnerAuditCsvCell).join(',')];
  for (const row of rows) {
    const cells = [
      row.createdAt,
      row.grantId,
      row.clientId,
      row.httpMethod,
      row.endpoint,
      String(row.httpStatus),
      row.scopeUsed ?? '',
      row.requestRef ?? '',
    ];
    lines.push(cells.map(escapePartnerAuditCsvCell).join(','));
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function partnerAuditCsvFilename(grantId?: string | undefined, now: Date = new Date()): string {
  const datePart = now.toISOString().slice(0, 10);
  const safeGrant = grantId ? grantId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 8) : '';
  return safeGrant
    ? `accounting-partner-audit-${safeGrant}-${datePart}.csv`
    : `accounting-partner-audit-${datePart}.csv`;
}

export function downloadPartnerAuditCsv(rows: readonly PartnerAuditListItem[], filename: string): void {
  const csv = buildPartnerAuditCsv(rows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  try {
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  } catch (err) {
    anchor.remove();
    URL.revokeObjectURL(url);
    throw err;
  }
}

export function fetchPartnerAuditForExport(
  qc: QueryClient,
  input: { grantId?: string; limit: number },
): Promise<PartnerAuditListItem[]> {
  return qc.fetchQuery({
    ...orpc.financePartnerConnect.partnerAuditList.queryOptions({ input }),
    staleTime: 0,
  });
}

export async function exportPartnerAuditCsvRows(opts: {
  grantId: string;
  fetchAudit: (input: { grantId?: string; limit: number }) => Promise<readonly PartnerAuditListItem[]>;
  download?: ((rows: readonly PartnerAuditListItem[], filename: string) => void) | undefined;
  now?: Date | undefined;
}): Promise<PartnerAuditExportResult> {
  const input = {
    ...(opts.grantId !== '' ? { grantId: opts.grantId } : {}),
    limit: PARTNER_AUDIT_EXPORT_LIMIT,
  };
  const rows = await opts.fetchAudit(input);
  const filename = partnerAuditCsvFilename(opts.grantId || undefined, opts.now);
  if (rows.length > 0) {
    (opts.download ?? downloadPartnerAuditCsv)(rows, filename);
  }
  return {
    grantId: opts.grantId,
    exportedCount: rows.length,
    truncatedAtLimit: rows.length >= PARTNER_AUDIT_EXPORT_LIMIT,
    filename,
  };
}

function partnerInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'AP';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
}

export function AccountingPartnerSettingsCard({
  canManage,
  members,
  defaultAuditOpen = false,
  nowMs,
}: {
  canManage: boolean;
  members: readonly PartnerSettingsMember[];
  defaultAuditOpen?: boolean | undefined;
  nowMs?: number | undefined;
}) {
  const t = useTranslations('accountingPartnerSettings');
  const f = useFormat();
  const auditFilterId = useId();
  const [revokeTarget, setRevokeTarget] = useState<PartnerGrantListItem | null>(null);
  const [auditOpen, setAuditOpen] = useState(defaultAuditOpen);
  const [auditGrantId, setAuditGrantId] = useState<string>('');
  const [auditLimit, setAuditLimit] = useState<number>(50);

  const directory = useQuery(orpc.financePartnerConnect.partnerDirectory.queryOptions({ input: {} }));
  const grants = useQuery({
    ...orpc.financePartnerConnect.partnerGrantList.queryOptions({ input: {} }),
    enabled: canManage,
  });
  const audit = useQuery({
    ...orpc.financePartnerConnect.partnerAuditList.queryOptions({
      input: {
        ...(auditGrantId !== '' ? { grantId: auditGrantId } : {}),
        limit: auditLimit,
      },
    }),
    enabled: canManage && auditOpen,
  });

  const revoke = useMutation(
    orpc.financePartnerConnect.partnerGrantRevoke.mutationOptions({
      onSuccess: () => {
        setRevokeTarget(null);
        void queryClient.invalidateQueries({ queryKey: orpc.financePartnerConnect.key() });
      },
      onError: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.financePartnerConnect.key() });
      },
    }),
  );

  const exportAudit = useMutation({
    mutationFn: (grantId: string) =>
      exportPartnerAuditCsvRows({
        grantId,
        fetchAudit: (input) => fetchPartnerAuditForExport(queryClient, input),
      }),
  });

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      map.set(member.userId, member.displayName?.trim() || member.email);
    }
    return map;
  }, [members]);

  const effectiveNowMs = nowMs ?? Date.now();
  const grantList = grants.data ?? EMPTY_GRANTS;
  const grantNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const grant of grantList) {
      map.set(grant.id, grant.clientName);
    }
    return map;
  }, [grantList]);
  const activeGrants = grantList.filter((grant) => isPartnerGrantActive(grant, effectiveNowMs));
  const endedGrants = grantList.filter((grant) => !isPartnerGrantActive(grant, effectiveNowMs));
  const expiringGrants = activeGrants.filter((grant) => isPartnerGrantExpiringSoon(grant, effectiveNowMs));
  const directoryPartners = directory.data?.partners ?? EMPTY_PARTNERS;
  const directoryPartnerById = useMemo(() => {
    const map = new Map<string, AccountingPartnerDirectoryEntry>();
    for (const partner of directoryPartners) {
      map.set(partner.id, partner);
    }
    return map;
  }, [directoryPartners]);
  const directoryPartnerByClientId = useMemo(() => {
    const map = new Map<string, AccountingPartnerDirectoryEntry>();
    for (const partner of directoryPartners) {
      map.set(partner.oauthClientId, partner);
    }
    return map;
  }, [directoryPartners]);
  let oauthEnabled = false;
  try {
    oauthEnabled = getConfig().mcpEnabled === true;
  } catch {
    oauthEnabled = false;
  }
  const discoveryOrigin = typeof window === 'undefined' ? '' : serverOrigin();
  const discoveryUrl = discoveryOrigin ? `${discoveryOrigin}/.well-known/oauth-protected-resource/partner` : '/.well-known/oauth-protected-resource/partner';
  const auditRows = audit.data ?? EMPTY_AUDIT_ROWS;

  return (
    <Card padding="md" className="block space-y-5" data-testid="accounting-partner-settings-card">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-subtle-foreground">{t('subtitle')}</p>
        {!canManage && <p className="text-xs text-muted-foreground">{t('ownerAdminOnly')}</p>}
      </div>

      {canManage && (
        <section className="space-y-3" aria-labelledby="accounting-partner-grants-heading" data-testid="accounting-partner-grants-section">
          <h3 id="accounting-partner-grants-heading" className="text-sm font-medium text-foreground">
            {t('grantsTitle')}
          </h3>
          {grants.isPending && <RowsSkeleton rows={2} />}
          {grants.error && <ErrorText>{errorMessage(grants.error)}</ErrorText>}
          {grants.data && activeGrants.length === 0 && (
            <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground" data-testid="accounting-partner-grants-empty">
              {t('noActiveGrants')}
            </p>
          )}
          {expiringGrants.length > 0 && (
            <Alert
              role="status"
              className="border-warning/40 bg-warning/10 text-foreground"
              data-testid="accounting-partner-expiring-banner"
            >
              <AlertTitle className="text-sm text-foreground">
                {t('expiringBannerTitle', { count: expiringGrants.length })}
              </AlertTitle>
              <AlertDescription className="text-xs text-subtle-foreground">
                {t('expiringBannerHint')}
              </AlertDescription>
            </Alert>
          )}
          {activeGrants.length > 0 && (
            <ul className="space-y-3" data-testid="accounting-partner-active-grants">
              {activeGrants.map((grant) => {
                const consentedByName = memberNameById.get(grant.consentedBy) ?? t('formerMember');
                const expiringSoon = isPartnerGrantExpiringSoon(grant, effectiveNowMs);
                const expiringDays = expiringSoon ? daysUntilGrantExpiry(grant, effectiveNowMs) : null;
                const matchedPartner =
                  (grant.directoryPartnerId ? directoryPartnerById.get(grant.directoryPartnerId) : undefined) ??
                  directoryPartnerByClientId.get(grant.clientId);
                const directReauthorizeUrl =
                  oauthEnabled && matchedPartner && isSafePartnerHttpsUrl(matchedPartner.authorizeInitiateUrl)
                    ? matchedPartner.authorizeInitiateUrl
                    : null;
                return (
                  <li
                    key={grant.id}
                    className="space-y-2.5 rounded-lg border p-3.5 text-sm"
                    data-testid="accounting-partner-grant-row"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{grant.clientName}</span>
                          <Badge variant={grant.directoryPartnerId ? 'secondary' : 'outline'}>
                            {grant.directoryPartnerId ? t('verifiedBadge') : t('selfDeclaredBadge')}
                          </Badge>
                          <Badge variant="outline">
                            {grant.expiresAt ? t('expiresBadge', { at: f.dateTime(grant.expiresAt) }) : t('continuousBadge')}
                          </Badge>
                          {expiringDays !== null && (
                            <Badge variant="warning" data-testid="accounting-partner-expiring-badge">
                              {t('expiringSoonBadge', { days: expiringDays })}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-subtle-foreground">
                          {t('grantMeta', {
                            by: consentedByName,
                            lastUsed: grant.lastUsedAt ? t('lastUsed', { at: f.dateTime(grant.lastUsedAt) }) : t('neverUsed'),
                          })}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        className="max-md:min-h-11"
                        aria-label={t('revokeOf', { name: grant.clientName })}
                        data-testid="accounting-partner-revoke-trigger"
                        onClick={() => {
                          revoke.reset();
                          setRevokeTarget(grant);
                        }}
                      >
                        {t('revoke')}
                      </Button>
                    </div>
                    {expiringDays !== null && (
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                        data-testid="accounting-partner-expiring-renewal"
                      >
                        <p className="min-w-0">{t('expiringRenewalHint')}</p>
                        {directReauthorizeUrl ? (
                          <a
                            href={directReauthorizeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={buttonVariants({ variant: 'outline', size: 'sm', className: 'shrink-0 max-md:min-h-11' })}
                            aria-label={t('reauthorizeOf', { name: grant.clientName })}
                            data-testid="accounting-partner-reauthorize-link"
                          >
                            {t('reauthorize')}
                          </a>
                        ) : (
                          <a
                            href="#accounting-partner-directory-heading"
                            className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-primary max-md:inline-flex max-md:min-h-11 max-md:items-center"
                            data-testid="accounting-partner-reauthorize-directory-link"
                          >
                            {t('reauthorizeFromDirectory')}
                          </a>
                        )}
                      </div>
                    )}
                    <div className="flex flex-wrap gap-1.5" aria-label={t('scopesLabel')}>
                      {grant.scopes.map((scope) => (
                        <Badge key={scope} variant="outline">
                          {t(`scopes.${SCOPE_KEY[scope]}`)}
                        </Badge>
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {endedGrants.length > 0 && (
            <DisclosureCard title={t('endedTitle', { count: endedGrants.length })} data-testid="accounting-partner-ended-grants">
              <ul className="space-y-2 text-sm">
                {endedGrants.map((grant) => {
                  const statusLabel = grant.revokedAt ? t('revokedBadge') : t('expiredBadge');
                  return (
                    <li key={grant.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5">
                      <div className="min-w-0 space-y-0.5">
                        <span className="font-medium text-foreground">{grant.clientName}</span>
                        <p className="text-xs text-subtle-foreground">
                          {grant.revokedAt
                            ? t('revokedAt', { at: f.dateTime(grant.revokedAt) })
                            : grant.expiresAt
                              ? t('expiredAt', { at: f.dateTime(grant.expiresAt) })
                              : statusLabel}
                        </p>
                      </div>
                      <Badge variant="outline">{statusLabel}</Badge>
                    </li>
                  );
                })}
              </ul>
            </DisclosureCard>
          )}
        </section>
      )}

      {canManage && (
        <DisclosureCard
          title={t('auditTitle')}
          open={auditOpen}
          onOpenChange={setAuditOpen}
          data-testid="accounting-partner-audit-section"
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="space-y-1">
                <label htmlFor={auditFilterId} className="block text-xs font-medium text-foreground">
                  {t('auditFilterLabel')}
                </label>
                <NativeSelect
                  id={auditFilterId}
                  className="max-w-xs text-xs max-md:min-h-11"
                  data-testid="accounting-partner-audit-filter"
                  value={auditGrantId}
                  onChange={(e) => {
                    setAuditGrantId(e.target.value);
                    setAuditLimit(50);
                    exportAudit.reset();
                  }}
                >
                  <NativeSelectOption value="">{t('auditFilterAll')}</NativeSelectOption>
                  {grantList.map((grant) => (
                    <NativeSelectOption key={grant.id} value={grant.id}>
                      {`${grant.clientName} (${f.date(grant.createdAt)})`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  aria-label={t('auditExportCsvAria')}
                  data-testid="accounting-partner-audit-export-csv"
                  loading={exportAudit.isPending}
                  disabled={auditRows.length === 0 || audit.isFetching || exportAudit.isPending}
                  onClick={() => exportAudit.mutate(auditGrantId)}
                >
                  {t('auditExportCsv')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={audit.isFetching}
                  onClick={() => void audit.refetch()}
                >
                  {t('auditRefresh')}
                </Button>
              </div>
            </div>
            {exportAudit.error && <ErrorText>{errorMessage(exportAudit.error)}</ErrorText>}
            {exportAudit.data?.truncatedAtLimit && exportAudit.data.grantId === auditGrantId && (
              <p
                role="status"
                className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                data-testid="accounting-partner-audit-export-capped"
              >
                {t('auditExportCappedNotice', { limit: PARTNER_AUDIT_EXPORT_LIMIT })}
              </p>
            )}
            {audit.isPending && <RowsSkeleton rows={3} />}
            {audit.error && <ErrorText>{errorMessage(audit.error)}</ErrorText>}
            {audit.data && audit.data.length === 0 && (
              <p className="text-sm text-muted-foreground" data-testid="accounting-partner-audit-empty">
                {t('auditEmpty')}
              </p>
            )}
            {audit.data && audit.data.length > 0 && (
              <div className="rounded-lg border">
                <Table className="text-xs">
                  <TableCaption className="sr-only">{t('auditTitle')}</TableCaption>
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      <TableHead scope="col">{t('auditColumns.time')}</TableHead>
                      <TableHead scope="col">{t('auditColumns.partner')}</TableHead>
                      <TableHead scope="col">{t('auditColumns.endpoint')}</TableHead>
                      <TableHead scope="col">{t('auditColumns.scope')}</TableHead>
                      <TableHead scope="col">{t('auditColumns.status')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {audit.data.map((row) => (
                      <TableRow key={row.id} data-testid="accounting-partner-audit-row">
                        <TableCell className="text-xs text-subtle-foreground">{f.dateTime(row.createdAt)}</TableCell>
                        <TableCell className="text-xs font-medium text-foreground">
                          {grantNameById.get(row.grantId) ?? row.clientId}
                        </TableCell>
                        <TableCell className="font-mono text-xs text-foreground">
                          {row.httpMethod} {row.endpoint}
                        </TableCell>
                        <TableCell className="text-xs text-subtle-foreground">
                          {row.scopeUsed ? t(`scopes.${SCOPE_KEY[row.scopeUsed]}`) : t('auditNoScope')}
                        </TableCell>
                        <TableCell>
                          <Badge variant={row.httpStatus >= 400 ? 'warning' : 'outline'}>{row.httpStatus}</Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {audit.data && audit.data.length >= auditLimit && auditLimit < 200 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => setAuditLimit((prev) => Math.min(200, prev + 50))}
              >
                {t('auditLoadMore')}
              </Button>
            )}
          </div>
        </DisclosureCard>
      )}

      <section className="space-y-3" aria-labelledby="accounting-partner-directory-heading" data-testid="accounting-partner-directory-section">
        <h3 id="accounting-partner-directory-heading" tabIndex={-1} className="scroll-mt-20 text-sm font-medium text-foreground">
          {t('directoryTitle')}
        </h3>
        {directory.isPending && <RowsSkeleton rows={1} />}
        {directory.error && <ErrorText>{errorMessage(directory.error)}</ErrorText>}
        {directory.data && directoryPartners.length > 0 && (
          <div className="space-y-3">
            {!oauthEnabled && (
              <div
                role="status"
                className="space-y-1 rounded-lg border border-dashed bg-muted/20 p-3 text-xs"
                data-testid="accounting-partner-oauth-disabled-notice"
              >
                <p className="font-medium text-foreground">{t('oauthDisabledTitle')}</p>
                <p className="text-subtle-foreground">{t('oauthDisabledHint')}</p>
              </div>
            )}
            <ul className="space-y-3" data-testid="accounting-partner-directory-list">
              {directoryPartners.map((partner) => (
                <li
                  key={partner.id}
                  className="space-y-3 rounded-lg border p-3.5 text-sm"
                  data-testid="accounting-partner-directory-card"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        aria-hidden="true"
                        className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-xs font-semibold text-foreground"
                      >
                        {partnerInitials(partner.name)}
                      </span>
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{partner.name}</span>
                          {partner.recommended && <Badge variant="secondary">{t('recommendedBadge')}</Badge>}
                        </div>
                        <p className="text-xs font-medium text-foreground/80">{partner.tagline}</p>
                        <p className="text-xs text-subtle-foreground">{partner.description}</p>
                      </div>
                    </div>
                    {oauthEnabled ? (
                      <a
                        href={partner.authorizeInitiateUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={buttonVariants({ variant: 'default', size: 'sm', className: 'max-md:min-h-11' })}
                        aria-label={t('connectOf', { name: partner.name })}
                        data-testid="accounting-partner-connect-link"
                      >
                        {t('connect')}
                      </a>
                    ) : (
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        disabled
                        className="max-md:min-h-11"
                        aria-label={t('connectOf', { name: partner.name })}
                        data-testid="accounting-partner-connect-disabled"
                      >
                        {t('connect')}
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-subtle-foreground">
                    <a
                      href={partner.websiteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 hover:text-foreground max-md:inline-flex max-md:min-h-11 max-md:items-center"
                    >
                      {t('websiteLink', { name: partner.name })}
                    </a>
                    <a
                      href={partner.privacyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 hover:text-foreground max-md:inline-flex max-md:min-h-11 max-md:items-center"
                    >
                      {t('privacyLink', { name: partner.name })}
                    </a>
                    <a
                      href={partner.supportUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 hover:text-foreground max-md:inline-flex max-md:min-h-11 max-md:items-center"
                    >
                      {t('supportLink', { name: partner.name })}
                    </a>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {directory.data && directoryPartners.length === 0 && (
          <div className="space-y-2 rounded-lg border border-dashed p-3.5 text-sm" data-testid="accounting-partner-directory-empty">
            {oauthEnabled ? (
              <>
                <p className="font-medium text-foreground">{t('neutralEmptyTitle')}</p>
                <p className="text-xs text-subtle-foreground">{t('neutralEmptyHint')}</p>
                <CopyField value={discoveryUrl} copyLabel={t('copyDiscoveryUrl')} copiedLabel={t('copied')} />
              </>
            ) : (
              <>
                <p className="font-medium text-foreground">{t('oauthDisabledTitle')}</p>
                <p className="text-xs text-subtle-foreground">{t('oauthDisabledHint')}</p>
              </>
            )}
          </div>
        )}
      </section>

      <Dialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revoke.isPending) {
            setRevokeTarget(null);
            revoke.reset();
          }
        }}
      >
        <DialogContent variant="destructive" closeLabel={t('cancel')} data-testid="accounting-partner-revoke-dialog">
          <DialogHeader>
            <DialogTitle>{t('revokeDialogTitle', { name: revokeTarget?.clientName ?? '' })}</DialogTitle>
            <DialogDescription>{t('revokeDialogBody')}</DialogDescription>
          </DialogHeader>
          {revoke.error && <ErrorText>{errorMessage(revoke.error)}</ErrorText>}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="max-md:min-h-11"
              disabled={revoke.isPending}
              onClick={() => {
                setRevokeTarget(null);
                revoke.reset();
              }}
            >
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="max-md:min-h-11"
              loading={revoke.isPending}
              data-testid="accounting-partner-revoke-confirm"
              onClick={() => {
                if (revokeTarget) revoke.mutate({ grantId: revokeTarget.id });
              }}
            >
              {t('revokeConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
