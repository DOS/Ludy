// SPDX-License-Identifier: AGPL-3.0-only
// Signer Contact Book CSV/TSV Import & Vietnam MST Bulk Validator Modal (#12859, Wave 50A Slice 169).
// Supports Excel/Google Sheets TSV paste and CSV file upload, live valid/duplicate/error summary badges,
// normalized 10/13-digit Vietnam MST checks, and 1-click import with #12657 org/session scope fencing.
// 100% deterministic / AI-off.
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { readVerifiedSession, subscribeSignAuthStateChange } from '../../lib/sign-api.ts';
import {
  SIGNER_CONTACT_IMPORT_FIELDS,
  SIGNER_CONTACT_IMPORT_MAX_BYTES,
  SIGNER_CONTACT_IMPORT_MAX_ROWS,
  buildImportedSignerContacts,
  executeScopedSignerContactImport,
  parseAndValidateSignerContacts,
  saveImportedSignerContacts,
  shouldAbortContactImportSession,
  type ImportedSignerContact,
  type ParsedSignerContactRow,
  type SignerContactImportIssue,
} from '../../features/sign/signer-contact-import.ts';

export type SignerContactImportFilter = 'all' | 'valid' | 'duplicate' | 'error';

export interface SignerContactImportModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly orgSlug?: string | undefined;
  readonly userId?: string | null | undefined;
  readonly existingEmails?: readonly string[] | undefined;
  readonly existingContactIds?: readonly string[] | undefined;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly onImportContacts?:
    | ((
        contacts: readonly ImportedSignerContact[],
      ) =>
        | Promise<{ addedCount: number; skippedDuplicateCount?: number | undefined } | void>
        | { addedCount: number; skippedDuplicateCount?: number | undefined }
        | void)
    | undefined;
  readonly onContactsSaved?:
    | ((contacts: readonly ImportedSignerContact[], addedCount: number) => void)
    | undefined;
  readonly readVerifiedSessionOverride?:
    | (() => Promise<{ sessionId: string | null }>)
    | undefined;
}

const ROW_STATUS_BADGE_VARIANT = {
  valid: 'success',
  duplicate: 'warning',
  error: 'destructive',
} as const;

export function SignerContactImportModal({
  open,
  onOpenChange,
  orgSlug,
  userId,
  existingEmails,
  existingContactIds,
  triggerRef,
  onImportContacts,
  onContactsSaved,
  readVerifiedSessionOverride,
}: SignerContactImportModalProps) {
  const t = useTranslations('sign.signer.contactImport');
  const common = useTranslations('common');
  const textareaId = useId();
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const normalizedOrgSlug = orgSlug?.trim().toLowerCase() ?? '';
  const normalizedUserId = userId?.trim().toLowerCase() ?? '';
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const orgSlugRef = useRef(normalizedOrgSlug);
  orgSlugRef.current = normalizedOrgSlug;
  const userIdRef = useRef(normalizedUserId);
  userIdRef.current = normalizedUserId;
  const importSeqRef = useRef(0);
  const fileReadSeqRef = useRef(0);
  const importingRef = useRef(false);
  const pinnedSessionIdRef = useRef<string | null | undefined>(undefined);
  const abortedSessionNoticeRef = useRef('');
  abortedSessionNoticeRef.current = t('abortedSessionNotice');

  const [rawText, setRawText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [filter, setFilter] = useState<SignerContactImportFilter>('all');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      importSeqRef.current += 1;
      importingRef.current = false;
      pinnedSessionIdRef.current = undefined;
    };
  }, []);

  // Reset modal draft and invalidate any in-flight import whenever org/user scope or open state changes (#12657).
  useEffect(() => {
    importSeqRef.current += 1;
    fileReadSeqRef.current += 1;
    importingRef.current = false;
    pinnedSessionIdRef.current = undefined;
    setImporting(false);
    setFileError(null);
    setImportError(null);
    setImportNotice(null);
    setFilter('all');
    setRawText('');
    setFileName(null);
  }, [normalizedOrgSlug, normalizedUserId, open]);

  // Abort any in-flight async import on sign-out or session switch (#12657).
  useEffect(() => {
    return subscribeSignAuthStateChange((event, nextSessionId) => {
      if (!shouldAbortContactImportSession(event, nextSessionId, pinnedSessionIdRef.current)) {
        return;
      }
      const wasImporting = importingRef.current;
      importSeqRef.current += 1;
      importingRef.current = false;
      pinnedSessionIdRef.current = undefined;
      if (mountedRef.current && openRef.current && wasImporting) {
        setImporting(false);
        setImportError(abortedSessionNoticeRef.current);
      }
    });
  }, []);

  const parsed = useMemo(
    () => parseAndValidateSignerContacts(rawText, { existingEmails, existingContactIds }),
    [rawText, existingEmails, existingContactIds],
  );

  const visibleRows = useMemo<readonly ParsedSignerContactRow[]>(() => {
    if (filter === 'valid') return parsed.validRows;
    if (filter === 'duplicate') return parsed.duplicateRows;
    if (filter === 'error') return parsed.errorRows;
    return parsed.rows;
  }, [filter, parsed]);

  const detectedFieldLabels = useMemo(() => {
    const detected: string[] = [];
    for (const field of SIGNER_CONTACT_IMPORT_FIELDS) {
      if (parsed.columnMapping[field] !== null) {
        detected.push(t(`fields.${field}`));
      }
    }
    return detected;
  }, [parsed.columnMapping, t]);

  const formatIssue = (issue: SignerContactImportIssue): string => {
    switch (issue.code) {
      case 'missing_name':
        return t('issues.missingName');
      case 'name_too_long':
        return t('issues.nameTooLong');
      case 'missing_contact_channel':
        return t('issues.missingContactChannel');
      case 'invalid_email':
        return t('issues.invalidEmail');
      case 'invalid_phone':
        return t('issues.invalidPhone');
      case 'mst_checksum_warning':
        return t('issues.mstChecksumWarning', { mst: issue.detail ?? '' });
      case 'duplicate_email_existing':
        return issue.field === 'phone'
          ? t('issues.duplicatePhoneExisting')
          : t('issues.duplicateExisting');
      case 'duplicate_email_in_batch':
        return issue.field === 'phone'
          ? t('issues.duplicatePhoneInBatch', {
              row: String(issue.duplicateOfRowIndex ?? 1),
            })
          : t('issues.duplicateInBatch', {
              row: String(issue.duplicateOfRowIndex ?? 1),
            });
      case 'invalid_mst':
        if (issue.mstErrorCode === 'invalid_characters') return t('issues.mstInvalidCharacters');
        if (issue.mstErrorCode === 'invalid_branch_suffix') return t('issues.mstInvalidBranchSuffix');
        if (issue.mstErrorCode === 'individual_not_allowed') return t('issues.mstIndividualNotAllowed');
        return t('issues.mstInvalidLength');
    }
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const inputEl = event.target;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;

    setFileError(null);
    setImportError(null);
    setImportNotice(null);

    if (file.size > SIGNER_CONTACT_IMPORT_MAX_BYTES) {
      setFileError(t('fileTooLargeError'));
      return;
    }

    const seqAtStart = importSeqRef.current;
    const fileSeqAtStart = (fileReadSeqRef.current += 1);
    const slugAtStart = orgSlugRef.current;
    const userIdAtStart = userIdRef.current;

    const isFileReadCurrent = (): boolean =>
      mountedRef.current &&
      openRef.current &&
      importSeqRef.current === seqAtStart &&
      fileReadSeqRef.current === fileSeqAtStart &&
      orgSlugRef.current === slugAtStart &&
      userIdRef.current === userIdAtStart;

    try {
      const buffer = await file.arrayBuffer();
      const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (!isFileReadCurrent()) return;
      setFileName(file.name);
      setRawText(content);
      setFilter('all');
    } catch {
      if (!isFileReadCurrent()) return;
      setFileError(t('fileReadError'));
    }
  };

  const handleClear = () => {
    fileReadSeqRef.current += 1;
    setRawText('');
    setFileName(null);
    setFileError(null);
    setImportError(null);
    setImportNotice(null);
    setFilter('all');
  };

  const canPersistInScope = Boolean(onImportContacts || (normalizedOrgSlug && normalizedUserId));

  const handleImport = async () => {
    if (importing || parsed.validRows.length === 0) return;

    const targetSlug = orgSlugRef.current;
    const targetUserId = userIdRef.current;
    if (!onImportContacts && (!targetSlug || !targetUserId)) {
      setImportError(t('abortedSessionNotice'));
      return;
    }

    const contacts = buildImportedSignerContacts(parsed.validRows);
    if (contacts.length === 0) return;

    const runSeq = importSeqRef.current + 1;
    importSeqRef.current = runSeq;

    const isScopeCurrent = (): boolean =>
      mountedRef.current &&
      openRef.current &&
      importSeqRef.current === runSeq &&
      orgSlugRef.current === targetSlug &&
      userIdRef.current === targetUserId;

    importingRef.current = true;
    setImporting(true);
    setImportError(null);
    setImportNotice(null);

    if (onImportContacts) {
      try {
        const session = readVerifiedSessionOverride
          ? await readVerifiedSessionOverride()
          : await readVerifiedSession();
        if (!isScopeCurrent()) {
          importingRef.current = false;
          pinnedSessionIdRef.current = undefined;
          return;
        }
        pinnedSessionIdRef.current = session.sessionId;
      } catch {
        importingRef.current = false;
        pinnedSessionIdRef.current = undefined;
        if (mountedRef.current && openRef.current && importSeqRef.current === runSeq) {
          setImporting(false);
          setImportError(t('abortedSessionNotice'));
        }
        return;
      }
    }

    let skippedCapacityCount = 0;
    const outcome = await executeScopedSignerContactImport({
      contacts,
      isScopeCurrent,
      persist: async (items) => {
        if (onImportContacts) {
          return await onImportContacts(items);
        }
        const saved = saveImportedSignerContacts(targetSlug, targetUserId, items);
        if (!saved.persisted) {
          throw new Error(t('importFailedError'));
        }
        skippedCapacityCount = saved.skippedCapacityCount;
        if (isScopeCurrent()) {
          onContactsSaved?.(saved.contacts, saved.addedCount);
        }
        return {
          addedCount: saved.addedCount,
          skippedDuplicateCount: saved.skippedDuplicateCount,
        };
      },
    });

    if (!mountedRef.current || !openRef.current || importSeqRef.current !== runSeq) {
      return;
    }

    importingRef.current = false;
    pinnedSessionIdRef.current = undefined;
    setImporting(false);

    if (outcome.status === 'aborted') {
      setImportError(t('abortedSessionNotice'));
      return;
    }

    if (outcome.status === 'error') {
      setImportError(outcome.errorMessage || t('importFailedError'));
      return;
    }

    if (outcome.addedCount === 0 && skippedCapacityCount > 0) {
      setImportError(
        t('contactBookFullError', {
          max: String(SIGNER_CONTACT_IMPORT_MAX_ROWS),
        }),
      );
      return;
    }

    if (onImportContacts) {
      onContactsSaved?.(contacts, outcome.addedCount);
    }

    setImportNotice(
      skippedCapacityCount > 0
        ? t('importPartialCapacityNotice', {
            added: String(outcome.addedCount),
            skipped: String(skippedCapacityCount),
          })
        : t('importSuccessNotice', {
            added: String(outcome.addedCount),
          }),
    );
    if (skippedCapacityCount === 0) {
      setRawText('');
      setFileName(null);
      setFilter('all');
    }
  };

  const delimiterLabel =
    parsed.delimiter === '\t'
      ? t('delimiterTab')
      : parsed.delimiter === ';'
        ? t('delimiterSemicolon')
        : t('delimiterComma');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[90vh] min-w-0 flex-col gap-4 overflow-hidden sm:max-w-3xl"
        closeLabel={common('close')}
        finalFocus={() => triggerRef?.current ?? true}
        data-testid="signer-contact-import-modal"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="[overflow-wrap:anywhere]">{t('title')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t('description')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={textareaId} className="text-xs font-medium">
                {t('pasteLabel')}
              </Label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  id={fileInputId}
                  type="file"
                  accept=".csv,.tsv,text/csv,text/tab-separated-values,text/plain"
                  tabIndex={-1}
                  aria-hidden="true"
                  className="sr-only"
                  onChange={(event) => void handleFileChange(event)}
                  data-testid="signer-contact-import-file-input"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={importing}
                  className="min-h-11 px-3 text-xs"
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="signer-contact-import-file-btn"
                >
                  {t('uploadCsvButton')}
                </Button>
                {rawText.trim() ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={importing}
                    className="min-h-11 px-3 text-xs"
                    onClick={handleClear}
                    data-testid="signer-contact-import-clear-btn"
                  >
                    {t('clearButton')}
                  </Button>
                ) : null}
              </div>
            </div>

            <Textarea
              id={textareaId}
              value={rawText}
              disabled={importing}
              rows={5}
              placeholder={t('pastePlaceholder')}
              className="min-h-28 font-mono text-xs [overflow-wrap:anywhere]"
              onChange={(event) => {
                fileReadSeqRef.current += 1;
                const nextValue = event.target.value;
                if (nextValue.length > SIGNER_CONTACT_IMPORT_MAX_BYTES) {
                  setFileError(t('fileTooLargeError'));
                  return;
                }
                setRawText(nextValue);
                setFileError(null);
                setImportError(null);
                setImportNotice(null);
              }}
              data-testid="signer-contact-import-textarea"
            />

            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {fileName ? t('selectedFileLabel', { name: fileName }) : t('formatHint')}
            </p>
          </div>

          {fileError ? (
            <Alert variant="destructive" data-testid="signer-contact-import-file-error">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {fileError}
              </AlertDescription>
            </Alert>
          ) : null}

          {importError ? (
            <Alert variant="destructive" data-testid="signer-contact-import-error">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {importError}
              </AlertDescription>
            </Alert>
          ) : null}

          {importNotice ? (
            <Alert data-testid="signer-contact-import-success">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {importNotice}
              </AlertDescription>
            </Alert>
          ) : null}

          {parsed.unterminatedQuote ? (
            <Alert variant="destructive" data-testid="signer-contact-import-unterminated-warning">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('unterminatedQuoteWarning')}
              </AlertDescription>
            </Alert>
          ) : null}

          {parsed.truncatedRowCount > 0 ? (
            <Alert data-testid="signer-contact-import-truncated-warning">
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {t('truncatedRowsNotice', {
                  max: String(SIGNER_CONTACT_IMPORT_MAX_ROWS),
                  skipped: String(parsed.truncatedRowCount),
                })}
              </AlertDescription>
            </Alert>
          ) : null}

          {parsed.totalRows > 0 ? (
            <div className="space-y-3" data-testid="signer-contact-import-preview">
              <div
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 p-2.5"
                data-testid="signer-contact-import-summary"
              >
                <Badge variant="outline" data-testid="signer-contact-import-count-total">
                  {t('summaryTotal', { count: String(parsed.totalRows) })}
                </Badge>
                <Badge variant="success" data-testid="signer-contact-import-count-valid">
                  {t('summaryValid', { count: String(parsed.validCount) })}
                </Badge>
                <Badge variant="warning" data-testid="signer-contact-import-count-duplicate">
                  {t('summaryDuplicate', { count: String(parsed.duplicateCount) })}
                </Badge>
                <Badge variant="destructive" data-testid="signer-contact-import-count-error">
                  {t('summaryError', { count: String(parsed.errorCount) })}
                </Badge>
                <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {t('detectedMeta', {
                    delimiter: delimiterLabel,
                    columns: detectedFieldLabels.join(', '),
                  })}
                </span>
              </div>

              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label={t('filterAriaLabel')}
                data-testid="signer-contact-import-filters"
              >
                {(
                  [
                    { id: 'all', label: t('filterAll', { count: String(parsed.totalRows) }) },
                    { id: 'valid', label: t('filterValid', { count: String(parsed.validCount) }) },
                    { id: 'duplicate', label: t('filterDuplicate', { count: String(parsed.duplicateCount) }) },
                    { id: 'error', label: t('filterError', { count: String(parsed.errorCount) }) },
                  ] as const
                ).map((tab) => {
                  const active = filter === tab.id;
                  return (
                    <Button
                      key={tab.id}
                      type="button"
                      size="sm"
                      variant={active ? 'secondary' : 'outline'}
                      aria-pressed={active}
                      className="min-h-11 px-3 text-xs"
                      onClick={() => setFilter(tab.id)}
                      data-testid={`signer-contact-import-filter-${tab.id}`}
                    >
                      {tab.label}
                    </Button>
                  );
                })}
              </div>

              {visibleRows.length === 0 ? (
                <p
                  className="rounded-md border border-border bg-muted/10 px-3 py-4 text-center text-xs text-muted-foreground [overflow-wrap:anywhere]"
                  data-testid="signer-contact-import-empty-filter"
                >
                  {t('emptyFilter')}
                </p>
              ) : (
                <ul
                  className="max-h-64 space-y-2 overflow-y-auto pr-0.5"
                  data-testid="signer-contact-import-rows"
                >
                  {visibleRows.map((row) => {
                    const rowMeta = [row.role, row.company].filter(Boolean).join(' / ');
                    const rowIssues = [...row.errors, ...row.warnings];
                    return (
                      <li
                        key={row.rowIndex}
                        className="rounded-lg border border-border bg-card p-3 text-xs"
                        data-testid={`signer-contact-import-row-${row.rowIndex}`}
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-xs text-muted-foreground">
                                #{row.rowIndex}
                              </span>
                              <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                                {row.name || t('unnamedRow')}
                              </span>
                              {row.mst ? (
                                <Badge
                                  variant={row.mstKind ? 'outline' : 'destructive'}
                                  className="font-mono text-xs"
                                  data-testid={`signer-contact-import-row-mst-${row.rowIndex}`}
                                >
                                  {t('mstBadge', { mst: row.mst })}
                                </Badge>
                              ) : null}
                              {row.mstChecksumValid === false ? (
                                <Badge variant="warning" className="text-xs">
                                  {t('mstChecksumBadge')}
                                </Badge>
                              ) : null}
                            </div>

                            <div className="flex flex-col gap-0.5 text-muted-foreground sm:flex-row sm:flex-wrap sm:gap-x-3">
                              {row.email ? (
                                <span className="[overflow-wrap:anywhere]">{row.email}</span>
                              ) : null}
                              {row.phone ? (
                                <span className="font-mono [overflow-wrap:anywhere]">{row.phone}</span>
                              ) : null}
                              {rowMeta ? (
                                <span className="[overflow-wrap:anywhere]">{rowMeta}</span>
                              ) : null}
                            </div>

                            {rowIssues.length > 0 ? (
                              <ul className="space-y-0.5 pt-1">
                                {rowIssues.map((issue, idx) => (
                                  <li
                                    key={`${issue.code}-${idx}`}
                                    className={
                                      issue.severity === 'error'
                                        ? 'text-destructive [overflow-wrap:anywhere]'
                                        : 'text-muted-foreground [overflow-wrap:anywhere]'
                                    }
                                  >
                                    {formatIssue(issue)}
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Badge
                              variant={ROW_STATUS_BADGE_VARIANT[row.status]}
                              data-testid={`signer-contact-import-row-status-${row.rowIndex}`}
                            >
                              {t(`status.${row.status}`)}
                            </Badge>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : (
            <p
              className="rounded-md border border-dashed border-border px-3 py-5 text-center text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="signer-contact-import-empty"
            >
              {t('emptyPrompt')}
            </p>
          )}
        </div>

        <DialogFooter className="shrink-0 flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            disabled={importing}
            className="min-h-11 w-full sm:w-auto"
            onClick={() => onOpenChange(false)}
            data-testid="signer-contact-import-cancel-btn"
          >
            {common('close')}
          </Button>
          <Button
            type="button"
            disabled={importing || parsed.validCount === 0 || !canPersistInScope}
            className="min-h-11 w-full sm:w-auto"
            onClick={() => void handleImport()}
            data-testid="signer-contact-import-submit-btn"
          >
            {importing
              ? t('importingButton')
              : t('importValidButton', { count: String(parsed.validCount) })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
