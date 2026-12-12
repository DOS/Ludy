// SPDX-License-Identifier: AGPL-3.0-only
// Post-sign archive organizer dialog: 1-click SME fiscal folder preset kits and
// deterministic preview-and-confirm auto-filing for unfiled completed contracts.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ErrorText } from '../ui.tsx';
import { errorMessage, getCurrentOrg } from '../../lib/api.ts';
import {
  ARCHIVE_BULK_MAX,
  SME_DEPARTMENT_PRESETS,
  buildFiscalQuarterPresetNames,
  findMissingPresetFolderNames,
  getCurrentVietnamYear,
  normalizeFolderName,
  planAutoFileAssignments,
  type ArchiveLocale,
  type AutoFileRuleMode,
} from '../../lib/sign-archive-organizer.ts';
import { signApi, type SignEnvelopeSummary, type SignFolderSummary } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import { FolderIcon, FolderPlusIcon } from './sign-icons.tsx';

export interface PostSignArchiveOrganizerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug?: string | undefined;
  envelopes: readonly SignEnvelopeSummary[];
  folders: readonly SignFolderSummary[];
  onChanged: () => Promise<void> | void;
  initialTab?: 'presets' | 'autoFile' | undefined;
}

export function PostSignArchiveOrganizerDialog({
  open,
  onOpenChange,
  orgSlug,
  envelopes,
  folders,
  onChanged,
  initialTab = 'presets',
}: PostSignArchiveOrganizerDialogProps) {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const locale = useLocale();
  const language: ArchiveLocale = locale.startsWith('en') ? 'en' : 'vi';

  const currentYear = useMemo(() => getCurrentVietnamYear(), []);
  const yearOptions = useMemo(() => [currentYear - 1, currentYear, currentYear + 1], [currentYear]);

  const [activeTab, setActiveTab] = useState<'presets' | 'autoFile'>(initialTab);
  const [fiscalYear, setFiscalYear] = useState<number>(currentYear);
  const [ruleMode, setRuleMode] = useState<AutoFileRuleMode>('quarter');
  const [busyAction, setBusyAction] = useState<'quarters' | 'sme' | 'autoFile' | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [summaryText, setSummaryText] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const reqIdRef = useRef(0);
  const activeOrgRef = useRef(orgSlug);
  activeOrgRef.current = orgSlug;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    reqIdRef.current += 1;
    setBusyAction(null);
    setErrorText(null);
    setSummaryText(null);
  }, [orgSlug]);

  useEffect(() => {
    if (open) {
      setErrorText(null);
      setSummaryText(null);
    } else {
      reqIdRef.current += 1;
    }
  }, [open]);

  const isContextStillCurrent = (reqId: number, capturedOrg: string | undefined): boolean => {
    if (!mountedRef.current || reqIdRef.current !== reqId) return false;
    if (activeOrgRef.current !== capturedOrg) return false;
    if (capturedOrg && typeof getCurrentOrg === 'function') {
      const liveOrg = getCurrentOrg();
      if (liveOrg !== null && liveOrg !== capturedOrg) return false;
    }
    return true;
  };

  const quarterPresetNames = useMemo(() => buildFiscalQuarterPresetNames(fiscalYear), [fiscalYear]);
  const smePresetNames = SME_DEPARTMENT_PRESETS[language];

  const quarterPlan = useMemo(
    () => findMissingPresetFolderNames(quarterPresetNames, folders),
    [quarterPresetNames, folders],
  );
  const smePlan = useMemo(
    () => findMissingPresetFolderNames(smePresetNames, folders),
    [smePresetNames, folders],
  );

  const existingNormSet = useMemo(
    () => new Set(folders.map((folder) => normalizeFolderName(folder.name))),
    [folders],
  );

  const allPreviewRows = useMemo(
    () => planAutoFileAssignments(envelopes, folders, ruleMode, language),
    [envelopes, folders, ruleMode, language],
  );
  const batchRows = useMemo(() => allPreviewRows.slice(0, ARCHIVE_BULK_MAX), [allPreviewRows]);

  const runCreatePresets = async (kind: 'quarters' | 'sme', names: readonly string[]) => {
    if (busyAction !== null) return;
    setErrorText(null);
    setSummaryText(null);
    const { toCreate, skipped } = findMissingPresetFolderNames(names, folders);
    if (toCreate.length === 0) {
      const msg = t('archiveOrganizer.presetsResultToast', {
        created: '0',
        skipped: String(skipped.length),
      });
      setSummaryText(msg);
      toast(msg, 'success');
      return;
    }

    const reqId = (reqIdRef.current += 1);
    const capturedOrg = orgSlug;
    setBusyAction(kind);
    let created = 0;
    let failed = 0;
    let firstError: unknown = null;
    try {
      for (const name of toCreate) {
        if (!isContextStillCurrent(reqId, capturedOrg)) return;
        try {
          await signApi.createFolder({ name });
          created += 1;
        } catch (err) {
          failed += 1;
          if (firstError === null) firstError = err;
        }
      }
      if (!isContextStillCurrent(reqId, capturedOrg)) return;
      if (created > 0) {
        await onChanged();
      }
      if (!isContextStillCurrent(reqId, capturedOrg)) return;
      if (failed === 0) {
        const msg = t('archiveOrganizer.presetsResultToast', {
          created: String(created),
          skipped: String(skipped.length),
        });
        setSummaryText(msg);
        toast(msg, 'success');
      } else {
        const msg = t('archiveOrganizer.presetsFailedToast', {
          created: String(created),
          failed: String(failed),
        });
        setErrorText(firstError ? `${msg} (${errorMessage(firstError)})` : msg);
        toast(msg, 'error');
      }
    } finally {
      if (isContextStillCurrent(reqId, capturedOrg)) setBusyAction(null);
    }
  };

  const handleConfirmAutoFile = async () => {
    if (busyAction !== null || batchRows.length === 0) return;
    const reqId = (reqIdRef.current += 1);
    const capturedOrg = orgSlug;
    setErrorText(null);
    setSummaryText(null);
    setBusyAction('autoFile');

    const folderIdByNorm = new Map<string, string>(
      folders.map((folder) => [normalizeFolderName(folder.name), folder.id] as const),
    );

    let createdFolders = 0;
    let moved = 0;
    let failed = 0;
    let firstError: unknown = null;

    try {
      for (const row of batchRows) {
        if (!isContextStillCurrent(reqId, capturedOrg)) return;
        try {
          const normTarget = normalizeFolderName(row.targetFolderName);
          let targetFolderId = row.targetFolderId ?? folderIdByNorm.get(normTarget) ?? null;
          if (!targetFolderId) {
            const created = await signApi.createFolder({ name: row.targetFolderName });
            targetFolderId = created.id;
            folderIdByNorm.set(normTarget, created.id);
            createdFolders += 1;
          }
          if (!isContextStillCurrent(reqId, capturedOrg)) return;
          await signApi.setEnvelopeFolder({
            envelopeId: row.envelopeId,
            folderId: targetFolderId,
          });
          moved += 1;
        } catch (err) {
          failed += 1;
          if (firstError === null) firstError = err;
        }
      }

      if (!isContextStillCurrent(reqId, capturedOrg)) return;
      if (createdFolders > 0 || moved > 0) {
        await onChanged();
      }
      if (!isContextStillCurrent(reqId, capturedOrg)) return;

      if (failed === 0) {
        const msg = t('archiveOrganizer.autoFileSuccessToast', { moved: String(moved) });
        setSummaryText(msg);
        toast(msg, 'success');
      } else if (moved > 0) {
        const msg = t('archiveOrganizer.autoFilePartialToast', {
          moved: String(moved),
          failed: String(failed),
        });
        setErrorText(firstError ? `${msg} (${errorMessage(firstError)})` : msg);
        toast(msg, 'error');
      } else {
        const msg = t('archiveOrganizer.autoFileFailedToast', { failed: String(failed) });
        setErrorText(firstError ? `${msg} (${errorMessage(firstError)})` : msg);
        toast(msg, 'error');
      }
    } finally {
      if (isContextStillCurrent(reqId, capturedOrg)) setBusyAction(null);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busyAction !== null) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="sm:max-w-2xl"
        closeLabel={common('close')}
        data-testid="sign-archive-organizer-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('archiveOrganizer.dialogTitle')}</DialogTitle>
          <DialogDescription>{t('archiveOrganizer.dialogDescription')}</DialogDescription>
        </DialogHeader>

        {errorText ? <ErrorText>{errorText}</ErrorText> : null}
        {summaryText ? (
          <Alert data-testid="sign-archive-organizer-summary">
            <AlertDescription>{summaryText}</AlertDescription>
          </Alert>
        ) : null}

        <Tabs
          value={activeTab}
          onValueChange={(next) => setActiveTab(next as 'presets' | 'autoFile')}
          className="space-y-3"
        >
          <TabsList className="w-full sm:w-fit">
            <TabsTrigger value="presets" data-testid="sign-archive-tab-presets">
              {t('archiveOrganizer.tabPresets')}
            </TabsTrigger>
            <TabsTrigger value="autoFile" data-testid="sign-archive-tab-autofile">
              {t('archiveOrganizer.tabAutoFile')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="presets" className="space-y-4">
            <div className="space-y-3 rounded-lg border border-border bg-card p-3.5">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {t('archiveOrganizer.fiscalQuartersTitle')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t('archiveOrganizer.fiscalQuartersHint')}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Label htmlFor="sign-archive-fiscal-year" className="text-xs text-muted-foreground">
                    {t('archiveOrganizer.fiscalYearLabel')}
                  </Label>
                  <NativeSelect
                    id="sign-archive-fiscal-year"
                    size="sm"
                    value={String(fiscalYear)}
                    disabled={busyAction !== null}
                    onChange={(event) => {
                      const parsed = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(parsed)) setFiscalYear(parsed);
                    }}
                    data-testid="sign-archive-fiscal-year-select"
                  >
                    {yearOptions.map((year) => (
                      <NativeSelectOption key={year} value={String(year)}>
                        {year}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {quarterPresetNames.map((name) => {
                  const exists = existingNormSet.has(normalizeFolderName(name));
                  return (
                    <Badge key={name} variant={exists ? 'secondary' : 'outline'} className="gap-1.5 py-1">
                      <FolderIcon className="size-3.5 shrink-0" />
                      <span>{name}</span>
                      <span className="text-muted-foreground">
                        {exists ? t('archiveOrganizer.statusExists') : t('archiveOrganizer.statusNew')}
                      </span>
                    </Badge>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {quarterPlan.toCreate.length === 0 ? (
                  <Badge variant="secondary">{t('archiveOrganizer.allExistBadge')}</Badge>
                ) : (
                  <span />
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11 gap-1.5"
                  loading={busyAction === 'quarters'}
                  disabled={busyAction !== null || quarterPlan.toCreate.length === 0}
                  onClick={() => void runCreatePresets('quarters', quarterPresetNames)}
                  data-testid="sign-archive-create-quarters-btn"
                >
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span>{t('archiveOrganizer.createQuartersButton')}</span>
                </Button>
              </div>
            </div>

            <div className="space-y-3 rounded-lg border border-border bg-card p-3.5">
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-foreground">
                  {t('archiveOrganizer.smeFoldersTitle')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('archiveOrganizer.smeFoldersHint')}
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                {smePresetNames.map((name) => {
                  const exists = existingNormSet.has(normalizeFolderName(name));
                  return (
                    <Badge key={name} variant={exists ? 'secondary' : 'outline'} className="gap-1.5 py-1">
                      <FolderIcon className="size-3.5 shrink-0" />
                      <span>{name}</span>
                      <span className="text-muted-foreground">
                        {exists ? t('archiveOrganizer.statusExists') : t('archiveOrganizer.statusNew')}
                      </span>
                    </Badge>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {smePlan.toCreate.length === 0 ? (
                  <Badge variant="secondary">{t('archiveOrganizer.allExistBadge')}</Badge>
                ) : (
                  <span />
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11 gap-1.5"
                  loading={busyAction === 'sme'}
                  disabled={busyAction !== null || smePlan.toCreate.length === 0}
                  onClick={() => void runCreatePresets('sme', smePresetNames)}
                  data-testid="sign-archive-create-sme-btn"
                >
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span>{t('archiveOrganizer.createSmeButton')}</span>
                </Button>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="autoFile" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Label htmlFor="sign-archive-autofile-mode" className="text-xs text-muted-foreground">
                  {t('archiveOrganizer.autoFileRuleLabel')}
                </Label>
                <NativeSelect
                  id="sign-archive-autofile-mode"
                  size="sm"
                  value={ruleMode}
                  disabled={busyAction !== null}
                  onChange={(event) => setRuleMode(event.target.value as AutoFileRuleMode)}
                  data-testid="sign-archive-autofile-mode-select"
                >
                  <NativeSelectOption value="quarter">
                    {t('archiveOrganizer.ruleQuarter')}
                  </NativeSelectOption>
                  <NativeSelectOption value="origin">
                    {t('archiveOrganizer.ruleOrigin')}
                  </NativeSelectOption>
                </NativeSelect>
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('archiveOrganizer.previewCountLabel', { count: String(allPreviewRows.length) })}
              </span>
            </div>

            {allPreviewRows.length > ARCHIVE_BULK_MAX ? (
              <p className="text-xs text-muted-foreground">
                {t('archiveOrganizer.previewBatchNote', { max: String(ARCHIVE_BULK_MAX) })}
              </p>
            ) : null}

            {batchRows.length === 0 ? (
              <p
                className="rounded-lg border border-border bg-muted/30 p-4 text-sm text-muted-foreground"
                data-testid="sign-archive-autofile-empty"
              >
                {t('archiveOrganizer.previewEmpty')}
              </p>
            ) : (
              <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
                <Table data-testid="sign-archive-autofile-preview-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('archiveOrganizer.colEnvelope')}</TableHead>
                      <TableHead>{t('archiveOrganizer.colTargetFolder')}</TableHead>
                      <TableHead>{t('archiveOrganizer.colReason')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {batchRows.map((row) => (
                      <TableRow key={row.envelopeId}>
                        <TableCell className="max-w-[200px] truncate font-medium text-foreground">
                          {row.envelopeTitle}
                        </TableCell>
                        <TableCell>
                          <span className="inline-flex items-center gap-1.5">
                            <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span>{row.targetFolderName}</span>
                            {row.needsCreation ? (
                              <Badge variant="outline">{t('archiveOrganizer.statusNew')}</Badge>
                            ) : null}
                          </span>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">{row.reason}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                loading={busyAction === 'autoFile'}
                disabled={busyAction !== null || batchRows.length === 0}
                onClick={() => void handleConfirmAutoFile()}
                data-testid="sign-archive-autofile-confirm-btn"
              >
                {t('archiveOrganizer.confirmAutoFileButton', { count: String(batchRows.length) })}
              </Button>
            </div>
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11"
            disabled={busyAction !== null}
            onClick={() => onOpenChange(false)}
          >
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
