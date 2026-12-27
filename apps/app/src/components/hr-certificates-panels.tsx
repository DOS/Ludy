// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10D (#6408, S10-4) & Stage 47 S47-3 (#13212) UI panels for /hr/employees and /hr/my:
// - HrCertificatesWorkspace: Ledger <-> Skills Readiness Matrix toggle, filters, safe evidence upload/preview,
//   1-click Renewal Drawer, Ly 4-check deterministic compliance strip, and metered zero-PII brief
// - HrCertificateRenewalDrawer: 1-click renewal Sheet drawer (resets evidence file by default to avoid stale reuse)
// - HrEmployeeCertificatesPanel: per-employee certificate/training/skill CRUD + renewal drawer in employee Detail
// - HrSelfCertificatesCard: read-only employee self-service view on /hr/my
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CERTIFICATE_CATEGORIES,
  HR_CERTIFICATE_COMPLETION_STATUSES,
  HR_CERTIFICATE_ISSUER_MAX,
  HR_CERTIFICATE_NOTE_MAX,
  HR_CERTIFICATE_NO_MAX,
  HR_CERTIFICATE_PROFICIENCY_LEVELS,
  HR_CERTIFICATE_RECORD_KINDS,
  HR_CERTIFICATE_REVOKE_REASON_MAX,
  HR_CERTIFICATE_SKILL_AREA_MAX,
  HR_CERTIFICATE_TITLE_MAX,
  vietnamToday,
  type HrCertificateCategory,
  type HrCertificateCompletionStatus,
  type HrCertificateComplianceSummaryResult,
  type HrCertificateExpiryState,
  type HrCertificateListResult,
  type HrCertificateProficiencyLevel,
  type HrCertificateRecordKind,
  type HrCertificateView,
  type HrDepartmentView,
  type HrEmployeeSummary,
  type HrSelfCertificateListResult,
  type HrSelfCertificateView,
  type HrSkillsMatrixResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import {
  HrCertificateChecksStrip,
  HrSkillsMatrixPanel,
  previewCertificateFile,
  safeCertificateFileHref,
} from './hr/hr-skills-matrix-panel.tsx';
import { ErrorText, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';
const TRAINING_HOURS_RE = /^\d{1,5}(?:\.\d{1,2})?$/;
const EVIDENCE_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';
// Always upload HR certificate evidence with dedicated purpose 'hr_evidence' (isolated, PDF/JPG/PNG/WEBP,
// <=25 MB, never emits kernel.file.ingested, never collides with 'agreement', HR/self-scoped on read).
const CERTIFICATE_UPLOAD_PURPOSE = 'hr_evidence' as const;

type ExpiryFilter = 'all' | '30d' | '60d' | 'expired';
type WorkspaceView = 'ledger' | 'matrix';

const EXPIRY_BADGE_VARIANT: Record<
  HrCertificateExpiryState,
  'destructive' | 'warning' | 'success' | 'secondary' | 'outline'
> = {
  expired: 'destructive',
  expiring_soon: 'warning',
  valid: 'success',
  no_expiry: 'secondary',
  renewed: 'outline',
  revoked: 'outline',
};

function isValidTrainingHours(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (!TRAINING_HOURS_RE.test(trimmed)) return false;
  const [whole, frac = ''] = trimmed.split('.');
  const w = Number(whole);
  if (w > 10000) return false;
  if (w === 10000 && Number(frac) > 0) return false;
  return true;
}

function CertificateExpiryMeta({
  expiryState,
  daysRemaining,
  label,
  overdueText,
  dueTodayText,
  daysLeftText,
}: {
  expiryState: HrCertificateExpiryState;
  daysRemaining: number | null;
  label: string;
  overdueText: string | null;
  dueTodayText: string;
  daysLeftText: string | null;
}) {
  if (daysRemaining === null) {
    return (
      <Badge variant={EXPIRY_BADGE_VARIANT[expiryState]} data-testid="hr-cert-expiry-badge">
        {label}
      </Badge>
    );
  }
  const detail =
    daysRemaining < 0 ? overdueText : daysRemaining === 0 ? dueTodayText : daysLeftText;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={EXPIRY_BADGE_VARIANT[expiryState]} data-testid="hr-cert-expiry-badge">
        {label}
      </Badge>
      {detail && <span className="text-xs text-subtle-foreground tabular-nums">{detail}</span>}
    </div>
  );
}

function CertificateEvidenceActions({
  fileId,
  recordKind,
  isMandatory,
  filenameHint,
}: {
  fileId: string | null;
  recordKind: HrCertificateRecordKind;
  isMandatory: boolean;
  filenameHint: string;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const safeHref = safeCertificateFileHref(fileId);
  if (safeHref && fileId) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          className={PHONE_TARGET}
          loading={loadingPreview}
          onClick={async () => {
            setPreviewErr(null);
            setLoadingPreview(true);
            try {
              await previewCertificateFile(fileId, filenameHint);
            } catch (err) {
              setPreviewErr(errorMessage(err));
            } finally {
              setLoadingPreview(false);
            }
          }}
          data-testid="hr-cert-view-evidence-btn"
        >
          {t('viewEvidenceBtn')}
        </Button>
        {previewErr && <ErrorText>{previewErr}</ErrorText>}
      </div>
    );
  }
  if (isMandatory || recordKind === 'certificate') {
    return (
      <Badge variant="warning" data-testid="hr-cert-missing-evidence-badge">
        {t('missingEvidenceBadge')}
      </Badge>
    );
  }
  return null;
}

function CertificateEvidenceField({
  id,
  fileId,
  onFileIdChange,
  uploading,
  onUploadingChange,
  testIdPrefix,
  orgSlug,
}: {
  id: string;
  fileId: string | null;
  onFileIdChange: (next: string | null) => void;
  uploading: boolean;
  onUploadingChange: (next: boolean) => void;
  testIdPrefix: string;
  orgSlug?: string;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const uploadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadSeqRef.current += 1;
    };
  }, []);

  const handleFileChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const seq = ++uploadSeqRef.current;
    const startedOrg = orgSlug || getCurrentOrg() || undefined;
    setUploadError(null);
    onUploadingChange(true);
    try {
      const uploaded = await uploadFiles([file], CERTIFICATE_UPLOAD_PURPOSE, startedOrg);
      if (!mountedRef.current || seq !== uploadSeqRef.current) return;
      const stored = uploaded.files[0];
      if (stored?.fileId) {
        onFileIdChange(stored.fileId);
      } else {
        setUploadError(t('evidenceUploadFailed'));
      }
    } catch (err) {
      if (!mountedRef.current || seq !== uploadSeqRef.current) return;
      setUploadError(errorMessage(err));
    } finally {
      if (mountedRef.current && seq === uploadSeqRef.current) {
        onUploadingChange(false);
      }
      ev.target.value = '';
    }
  };

  const safeHref = safeCertificateFileHref(fileId);

  return (
    <div className="space-y-1.5 sm:col-span-2 lg:col-span-3">
      <Label htmlFor={id}>{t('evidenceFileLabel')}</Label>
      <Input
        id={id}
        type="file"
        accept={EVIDENCE_ACCEPT}
        disabled={uploading}
        className={PHONE_TARGET}
        onChange={handleFileChange}
        data-testid={`${testIdPrefix}-file-input`}
      />
      <p className="text-xs text-subtle-foreground">{t('evidenceFileHint')}</p>
      {uploading && <p className="text-xs text-subtle-foreground">{t('uploadingEvidence')}</p>}
      {fileId && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" data-testid={`${testIdPrefix}-file-badge`}>
            {t('evidenceAttached', { id: fileId.slice(0, 8) })}
          </Badge>
          {safeHref && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className={PHONE_TARGET}
              loading={previewLoading}
              onClick={async () => {
                setUploadError(null);
                setPreviewLoading(true);
                try {
                  await previewCertificateFile(fileId);
                } catch (err) {
                  setUploadError(errorMessage(err));
                } finally {
                  setPreviewLoading(false);
                }
              }}
              data-testid={`${testIdPrefix}-file-preview`}
            >
              {t('viewEvidenceBtn')}
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={PHONE_TARGET}
            onClick={() => onFileIdChange(null)}
            data-testid={`${testIdPrefix}-file-remove`}
          >
            {t('removeEvidenceBtn')}
          </Button>
        </div>
      )}
      {uploadError && <ErrorText>{uploadError}</ErrorText>}
    </div>
  );
}

function CertificateEditorForm({
  employeeOptions,
  fixedEmployeeId,
  initial,
  mode,
  defaultToday,
  orgSlug,
  onDone,
  onCancel,
}: {
  employeeOptions?: readonly HrEmployeeSummary[];
  fixedEmployeeId?: string;
  initial?: HrCertificateView | null;
  mode: 'create' | 'edit' | 'renew';
  defaultToday?: string;
  orgSlug?: string;
  onDone: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const today = defaultToday ?? vietnamToday();
  const [employeeId, setEmployeeId] = useState(
    fixedEmployeeId ?? initial?.employeeId ?? employeeOptions?.[0]?.id ?? '',
  );
  const [category, setCategory] = useState<HrCertificateCategory>(initial?.category ?? 'safety_atld');
  const [recordKind, setRecordKind] = useState<HrCertificateRecordKind>(
    initial?.recordKind ?? 'certificate',
  );
  const [skillArea, setSkillArea] = useState(initial?.skillArea ?? '');
  const [proficiencyLevel, setProficiencyLevel] = useState<'' | HrCertificateProficiencyLevel>(
    initial?.proficiencyLevel ?? '',
  );
  const [trainingHours, setTrainingHours] = useState(initial?.trainingHours ?? '');
  const [completionStatus, setCompletionStatus] = useState<HrCertificateCompletionStatus>(
    mode === 'renew' ? 'completed' : (initial?.completionStatus ?? 'completed'),
  );
  const [isMandatory, setIsMandatory] = useState(initial?.isMandatory ?? false);
  const [fileId, setFileId] = useState<string | null>(mode === 'renew' ? null : (initial?.fileId ?? null));
  const [uploading, setUploading] = useState(false);
  const [title, setTitle] = useState(initial?.title ?? '');
  const [issuer, setIssuer] = useState(initial?.issuer ?? '');
  const [certificateNo, setCertificateNo] = useState(initial?.certificateNo ?? '');
  const [issuedOn, setIssuedOn] = useState(mode === 'renew' ? today : (initial?.issuedOn ?? today));
  const [expiresOn, setExpiresOn] = useState(mode === 'renew' ? '' : (initial?.expiresOn ?? ''));
  const [reminderDays, setReminderDays] = useState<string>(
    String(initial?.renewalReminderDays === 60 ? 60 : 30),
  );
  const [note, setNote] = useState(initial?.note ?? '');

  const invalidDates = Boolean(expiresOn && issuedOn && expiresOn < issuedOn);
  const invalidHours = !isValidTrainingHours(trainingHours);
  const canSubmit =
    Boolean(title.trim()) &&
    Boolean(issuedOn) &&
    !invalidDates &&
    !invalidHours &&
    !uploading &&
    (mode !== 'create' || Boolean(employeeId));

  const saveMut = useMutation({
    mutationFn: async () => {
      const cleanExpires = expiresOn.trim() ? expiresOn.trim() : null;
      const cleanIssuer = issuer.trim() ? issuer.trim() : null;
      const cleanNo = certificateNo.trim() ? certificateNo.trim() : null;
      const cleanNote = note.trim() ? note.trim() : null;
      const cleanSkillArea = skillArea.trim() ? skillArea.trim() : null;
      const cleanProficiency = proficiencyLevel ? proficiencyLevel : null;
      const cleanHours = trainingHours.trim() ? trainingHours.trim() : null;
      const reminder = reminderDays === '60' ? 60 : 30;
      if (mode === 'create') {
        return client.hr.certificates.create({
          employeeId,
          category,
          recordKind,
          skillArea: cleanSkillArea,
          proficiencyLevel: cleanProficiency,
          trainingHours: cleanHours,
          completionStatus,
          isMandatory,
          fileId,
          title: title.trim(),
          issuer: cleanIssuer,
          certificateNo: cleanNo,
          issuedOn,
          expiresOn: cleanExpires,
          renewalReminderDays: reminder,
          note: cleanNote,
        });
      }
      if (mode === 'edit' && initial) {
        return client.hr.certificates.update({
          certificateId: initial.id,
          category,
          recordKind,
          skillArea: cleanSkillArea,
          proficiencyLevel: cleanProficiency,
          trainingHours: cleanHours,
          completionStatus,
          isMandatory,
          fileId,
          title: title.trim(),
          issuer: cleanIssuer,
          certificateNo: cleanNo,
          issuedOn,
          expiresOn: cleanExpires,
          renewalReminderDays: reminder,
          note: cleanNote,
        });
      }
      return client.hr.certificates.renew({
        certificateId: initial!.id,
        recordKind,
        skillArea: cleanSkillArea,
        proficiencyLevel: cleanProficiency,
        trainingHours: cleanHours,
        completionStatus: 'completed',
        isMandatory,
        fileId,
        title: title.trim(),
        issuer: cleanIssuer,
        certificateNo: cleanNo,
        issuedOn,
        expiresOn: cleanExpires,
        renewalReminderDays: reminder,
        note: cleanNote,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onDone();
    },
  });

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canSubmit || saveMut.isPending) return;
    saveMut.mutate();
  };

  const formId = fixedEmployeeId ?? initial?.id ?? 'org';

  return (
    <form className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={handleSubmit} data-testid="hr-cert-form">
      {mode === 'create' && !fixedEmployeeId && employeeOptions && (
        <div className="space-y-1">
          <Label htmlFor={`hr-cert-emp-${formId}`}>{t('employeeLabel')}</Label>
          <NativeSelect
            id={`hr-cert-emp-${formId}`}
            className={PHONE_TARGET}
            value={employeeId}
            onChange={(ev) => setEmployeeId(ev.target.value)}
            data-testid="hr-cert-employee"
          >
            {employeeOptions.map((emp) => (
              <NativeSelectOption key={emp.id} value={emp.id}>
                {emp.displayName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-kind-${formId}`}>{t('recordKindLabel')}</Label>
        <NativeSelect
          id={`hr-cert-kind-${formId}`}
          className={PHONE_TARGET}
          value={recordKind}
          onChange={(ev) => setRecordKind(ev.target.value as HrCertificateRecordKind)}
          data-testid="hr-cert-record-kind"
        >
          {HR_CERTIFICATE_RECORD_KINDS.map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {t(`recordKinds.${kind}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {mode !== 'renew' && (
        <div className="space-y-1">
          <Label htmlFor={`hr-cert-cat-${formId}`}>{t('categoryLabel')}</Label>
          <NativeSelect
            id={`hr-cert-cat-${formId}`}
            className={PHONE_TARGET}
            value={category}
            onChange={(ev) => setCategory(ev.target.value as HrCertificateCategory)}
            data-testid="hr-cert-category"
          >
            {HR_CERTIFICATE_CATEGORIES.map((cat) => (
              <NativeSelectOption key={cat} value={cat}>
                {t(`categories.${cat}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-title-${formId}`}>{t('titleLabel')}</Label>
        <Input
          id={`hr-cert-title-${formId}`}
          className={PHONE_TARGET}
          value={title}
          maxLength={HR_CERTIFICATE_TITLE_MAX}
          placeholder={t('titlePlaceholder')}
          onChange={(ev) => setTitle(ev.target.value)}
          data-testid="hr-cert-title"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-skill-${formId}`}>{t('skillAreaLabel')}</Label>
        <Input
          id={`hr-cert-skill-${formId}`}
          className={PHONE_TARGET}
          value={skillArea}
          maxLength={HR_CERTIFICATE_SKILL_AREA_MAX}
          placeholder={t('skillAreaPlaceholder')}
          onChange={(ev) => setSkillArea(ev.target.value)}
          data-testid="hr-cert-skill-area"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-prof-${formId}`}>{t('proficiencyLabel')}</Label>
        <NativeSelect
          id={`hr-cert-prof-${formId}`}
          className={PHONE_TARGET}
          value={proficiencyLevel}
          onChange={(ev) => setProficiencyLevel(ev.target.value as '' | HrCertificateProficiencyLevel)}
          data-testid="hr-cert-proficiency"
        >
          <NativeSelectOption value="">{t('proficiencyNone')}</NativeSelectOption>
          {HR_CERTIFICATE_PROFICIENCY_LEVELS.map((lvl) => (
            <NativeSelectOption key={lvl} value={lvl}>
              {t(`proficiencyLevels.${lvl}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-hours-${formId}`}>{t('trainingHoursLabel')}</Label>
        <Input
          id={`hr-cert-hours-${formId}`}
          inputMode="decimal"
          className={PHONE_TARGET}
          value={trainingHours}
          placeholder={t('trainingHoursPlaceholder')}
          onChange={(ev) => setTrainingHours(ev.target.value)}
          data-testid="hr-cert-training-hours"
        />
        {invalidHours && <ErrorText>{t('trainingHoursInvalid')}</ErrorText>}
      </div>
      {mode !== 'renew' && (
        <div className="space-y-1">
          <Label htmlFor={`hr-cert-completion-${formId}`}>{t('completionStatusLabel')}</Label>
          <NativeSelect
            id={`hr-cert-completion-${formId}`}
            className={PHONE_TARGET}
            value={completionStatus}
            onChange={(ev) => setCompletionStatus(ev.target.value as HrCertificateCompletionStatus)}
            data-testid="hr-cert-completion-status"
          >
            {HR_CERTIFICATE_COMPLETION_STATUSES.map((st) => (
              <NativeSelectOption key={st} value={st}>
                {t(`completionStatuses.${st}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-issuer-${formId}`}>{t('issuerLabel')}</Label>
        <Input
          id={`hr-cert-issuer-${formId}`}
          className={PHONE_TARGET}
          value={issuer}
          maxLength={HR_CERTIFICATE_ISSUER_MAX}
          placeholder={t('issuerPlaceholder')}
          onChange={(ev) => setIssuer(ev.target.value)}
          data-testid="hr-cert-issuer"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-no-${formId}`}>{t('certNoLabel')}</Label>
        <Input
          id={`hr-cert-no-${formId}`}
          className={PHONE_TARGET}
          value={certificateNo}
          maxLength={HR_CERTIFICATE_NO_MAX}
          onChange={(ev) => setCertificateNo(ev.target.value)}
          data-testid="hr-cert-no"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-issued-${formId}`}>{t('issuedOnLabel')}</Label>
        <Input
          id={`hr-cert-issued-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={issuedOn}
          onChange={(ev) => setIssuedOn(ev.target.value)}
          data-testid="hr-cert-issued-on"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-expires-${formId}`}>{t('expiresOnLabel')}</Label>
        <Input
          id={`hr-cert-expires-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={expiresOn}
          onChange={(ev) => setExpiresOn(ev.target.value)}
          data-testid="hr-cert-expires-on"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-reminder-${formId}`}>{t('reminderDaysLabel')}</Label>
        <NativeSelect
          id={`hr-cert-reminder-${formId}`}
          className={PHONE_TARGET}
          value={reminderDays}
          onChange={(ev) => setReminderDays(ev.target.value)}
          data-testid="hr-cert-reminder"
        >
          <NativeSelectOption value="30">{t('reminder30')}</NativeSelectOption>
          <NativeSelectOption value="60">{t('reminder60')}</NativeSelectOption>
        </NativeSelect>
      </div>
      <div className="flex items-center gap-2 pt-2 sm:col-span-2 lg:col-span-3">
        <Checkbox
          id={`hr-cert-mandatory-${formId}`}
          checked={isMandatory}
          onCheckedChange={(checked) => setIsMandatory(Boolean(checked))}
          data-testid="hr-cert-mandatory"
        />
        <Label htmlFor={`hr-cert-mandatory-${formId}`} className="min-h-11 cursor-pointer flex items-center text-xs">
          {t('isMandatoryLabel')}
        </Label>
      </div>
      <CertificateEvidenceField
        id={`hr-cert-file-${formId}`}
        fileId={fileId}
        onFileIdChange={setFileId}
        uploading={uploading}
        onUploadingChange={setUploading}
        testIdPrefix="hr-cert"
        {...(orgSlug ? { orgSlug } : {})}
      />
      <div className="space-y-1 sm:col-span-2 lg:col-span-3">
        <Label htmlFor={`hr-cert-note-${formId}`}>{t('noteLabel')}</Label>
        <Textarea
          id={`hr-cert-note-${formId}`}
          className={PHONE_TARGET}
          rows={2}
          maxLength={HR_CERTIFICATE_NOTE_MAX}
          value={note}
          onChange={(ev) => setNote(ev.target.value)}
          data-testid="hr-cert-note"
        />
      </div>
      {invalidDates && (
        <div className="sm:col-span-2 lg:col-span-3">
          <ErrorText>{t('invalidDatesError')}</ErrorText>
        </div>
      )}
      {saveMut.error && (
        <div className="sm:col-span-2 lg:col-span-3">
          <ErrorText>{errorMessage(saveMut.error)}</ErrorText>
        </div>
      )}
      <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-3">
        <Button
          type="submit"
          size="sm"
          className={PHONE_TARGET}
          loading={saveMut.isPending}
          disabled={!canSubmit}
          data-testid="hr-cert-submit-btn"
        >
          {mode === 'create'
            ? t('saveBtn')
            : mode === 'edit'
              ? t('updateBtn')
              : t('confirmRenewBtn')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={PHONE_TARGET}
          onClick={onCancel}
          data-testid="hr-cert-cancel-btn"
        >
          {t('cancelBtn')}
        </Button>
      </div>
    </form>
  );
}

function RenewalDrawerForm({
  item,
  effectiveToday,
  orgSlug,
  onPendingChange,
  onClose,
  onDone,
}: {
  item: HrCertificateView;
  effectiveToday: string;
  orgSlug?: string;
  onPendingChange: (pending: boolean) => void;
  onClose: () => void;
  onDone: (renewedId: string) => Promise<void> | void;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const [title, setTitle] = useState(item.title);
  const [issuer, setIssuer] = useState(item.issuer ?? '');
  const [certificateNo, setCertificateNo] = useState(item.certificateNo ?? '');
  const [recordKind, setRecordKind] = useState<HrCertificateRecordKind>(item.recordKind);
  const [skillArea, setSkillArea] = useState(item.skillArea ?? '');
  const [proficiencyLevel, setProficiencyLevel] = useState<'' | HrCertificateProficiencyLevel>(
    item.proficiencyLevel ?? '',
  );
  const [trainingHours, setTrainingHours] = useState(item.trainingHours ?? '');
  const [isMandatory, setIsMandatory] = useState(item.isMandatory);
  const [issuedOn, setIssuedOn] = useState(effectiveToday);
  const [expiresOn, setExpiresOn] = useState('');
  const [reminderDays, setReminderDays] = useState(String(item.renewalReminderDays === 60 ? 60 : 30));
  const [note, setNote] = useState(item.note ?? '');
  // Reset evidence file on renewal so old proof is never silently attached to a renewed record.
  const [fileId, setFileId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const invalidDates = Boolean(expiresOn && issuedOn && expiresOn < issuedOn);
  const invalidHours = !isValidTrainingHours(trainingHours);
  const canSubmit = Boolean(title.trim() && issuedOn && !invalidDates && !invalidHours && !uploading);

  const renewMut = useMutation({
    mutationFn: async () =>
      client.hr.certificates.renew({
        certificateId: item.id,
        recordKind,
        skillArea: skillArea.trim() ? skillArea.trim() : null,
        proficiencyLevel: proficiencyLevel ? proficiencyLevel : null,
        trainingHours: trainingHours.trim() ? trainingHours.trim() : null,
        completionStatus: 'completed',
        isMandatory,
        fileId,
        title: title.trim(),
        issuer: issuer.trim() ? issuer.trim() : null,
        certificateNo: certificateNo.trim() ? certificateNo.trim() : null,
        issuedOn,
        expiresOn: expiresOn.trim() ? expiresOn.trim() : null,
        renewalReminderDays: reminderDays === '60' ? 60 : 30,
        note: note.trim() ? note.trim() : null,
      }),
    onMutate: () => onPendingChange(true),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onDone(item.id);
    },
    onSettled: () => onPendingChange(false),
  });

  useEffect(() => {
    return () => onPendingChange(false);
  }, [onPendingChange]);

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canSubmit || renewMut.isPending) return;
    renewMut.mutate();
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>{t('renewalDrawerTitle')}</SheetTitle>
        <SheetDescription>
          {t('renewalDrawerSubtitle', {
            employee: item.employeeName,
            title: item.title,
          })}
        </SheetDescription>
      </SheetHeader>
      <SheetBody className="grid gap-3 p-4 sm:grid-cols-2">
        <div className="sm:col-span-2 rounded-md border bg-muted/20 p-2.5 text-xs text-subtle-foreground">
          {t('renewalDrawerEvidenceNote')}
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="hr-renew-title">{t('titleLabel')}</Label>
          <Input
            id="hr-renew-title"
            className={PHONE_TARGET}
            value={title}
            maxLength={HR_CERTIFICATE_TITLE_MAX}
            onChange={(ev) => setTitle(ev.target.value)}
            data-testid="hr-renew-title"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-kind">{t('recordKindLabel')}</Label>
          <NativeSelect
            id="hr-renew-kind"
            className={PHONE_TARGET}
            value={recordKind}
            onChange={(ev) => setRecordKind(ev.target.value as HrCertificateRecordKind)}
            data-testid="hr-renew-record-kind"
          >
            {HR_CERTIFICATE_RECORD_KINDS.map((kind) => (
              <NativeSelectOption key={kind} value={kind}>
                {t(`recordKinds.${kind}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-skill">{t('skillAreaLabel')}</Label>
          <Input
            id="hr-renew-skill"
            className={PHONE_TARGET}
            value={skillArea}
            maxLength={HR_CERTIFICATE_SKILL_AREA_MAX}
            onChange={(ev) => setSkillArea(ev.target.value)}
            data-testid="hr-renew-skill-area"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-prof">{t('proficiencyLabel')}</Label>
          <NativeSelect
            id="hr-renew-prof"
            className={PHONE_TARGET}
            value={proficiencyLevel}
            onChange={(ev) => setProficiencyLevel(ev.target.value as '' | HrCertificateProficiencyLevel)}
            data-testid="hr-renew-proficiency"
          >
            <NativeSelectOption value="">{t('proficiencyNone')}</NativeSelectOption>
            {HR_CERTIFICATE_PROFICIENCY_LEVELS.map((lvl) => (
              <NativeSelectOption key={lvl} value={lvl}>
                {t(`proficiencyLevels.${lvl}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-hours">{t('trainingHoursLabel')}</Label>
          <Input
            id="hr-renew-hours"
            inputMode="decimal"
            className={PHONE_TARGET}
            value={trainingHours}
            onChange={(ev) => setTrainingHours(ev.target.value)}
            data-testid="hr-renew-training-hours"
          />
          {invalidHours && <ErrorText>{t('trainingHoursInvalid')}</ErrorText>}
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-issuer">{t('issuerLabel')}</Label>
          <Input
            id="hr-renew-issuer"
            className={PHONE_TARGET}
            value={issuer}
            maxLength={HR_CERTIFICATE_ISSUER_MAX}
            onChange={(ev) => setIssuer(ev.target.value)}
            data-testid="hr-renew-issuer"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-no">{t('certNoLabel')}</Label>
          <Input
            id="hr-renew-no"
            className={PHONE_TARGET}
            value={certificateNo}
            maxLength={HR_CERTIFICATE_NO_MAX}
            onChange={(ev) => setCertificateNo(ev.target.value)}
            data-testid="hr-renew-no"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-issued">{t('issuedOnLabel')}</Label>
          <Input
            id="hr-renew-issued"
            type="date"
            className={PHONE_TARGET}
            value={issuedOn}
            onChange={(ev) => setIssuedOn(ev.target.value)}
            data-testid="hr-renew-issued-on"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-expires">{t('expiresOnLabel')}</Label>
          <Input
            id="hr-renew-expires"
            type="date"
            className={PHONE_TARGET}
            value={expiresOn}
            onChange={(ev) => setExpiresOn(ev.target.value)}
            data-testid="hr-renew-expires-on"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-renew-reminder">{t('reminderDaysLabel')}</Label>
          <NativeSelect
            id="hr-renew-reminder"
            className={PHONE_TARGET}
            value={reminderDays}
            onChange={(ev) => setReminderDays(ev.target.value)}
            data-testid="hr-renew-reminder"
          >
            <NativeSelectOption value="30">{t('reminder30')}</NativeSelectOption>
            <NativeSelectOption value="60">{t('reminder60')}</NativeSelectOption>
          </NativeSelect>
        </div>
        <div className="flex items-center gap-2 sm:col-span-2">
          <Checkbox
            id="hr-renew-mandatory"
            checked={isMandatory}
            onCheckedChange={(checked) => setIsMandatory(Boolean(checked))}
            data-testid="hr-renew-mandatory"
          />
          <Label htmlFor="hr-renew-mandatory" className="min-h-11 cursor-pointer flex items-center text-xs">
            {t('isMandatoryLabel')}
          </Label>
        </div>
        <div className="sm:col-span-2">
          <CertificateEvidenceField
            id="hr-renew-file"
            fileId={fileId}
            onFileIdChange={setFileId}
            uploading={uploading}
            onUploadingChange={setUploading}
            testIdPrefix="hr-renew"
            {...(orgSlug ? { orgSlug } : {})}
          />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="hr-renew-note">{t('noteLabel')}</Label>
          <Textarea
            id="hr-renew-note"
            className={PHONE_TARGET}
            rows={2}
            maxLength={HR_CERTIFICATE_NOTE_MAX}
            value={note}
            onChange={(ev) => setNote(ev.target.value)}
            data-testid="hr-renew-note"
          />
        </div>
        {invalidDates && (
          <div className="sm:col-span-2">
            <ErrorText>{t('invalidDatesError')}</ErrorText>
          </div>
        )}
        {renewMut.error && (
          <div className="sm:col-span-2">
            <ErrorText>{errorMessage(renewMut.error)}</ErrorText>
          </div>
        )}
      </SheetBody>
      <SheetFooter className="flex flex-wrap justify-end gap-2 border-t p-4">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={PHONE_TARGET}
          disabled={renewMut.isPending}
          onClick={onClose}
          data-testid="hr-renew-cancel-btn"
        >
          {t('cancelBtn')}
        </Button>
        <Button
          type="submit"
          size="sm"
          className={PHONE_TARGET}
          loading={renewMut.isPending}
          disabled={!canSubmit}
          data-testid="hr-renew-submit-btn"
        >
          {t('confirmRenewBtn')}
        </Button>
      </SheetFooter>
    </form>
  );
}

export function HrCertificateRenewalDrawer({
  open,
  item,
  today,
  orgSlug,
  onClose,
  onDone,
}: {
  open: boolean;
  item: HrCertificateView | null;
  today?: string;
  orgSlug?: string;
  onClose: () => void;
  onDone: (renewedId: string) => Promise<void> | void;
}) {
  const tc = useTranslations('common');
  const effectiveToday = today ?? vietnamToday();
  const [pending, setPending] = useState(false);

  return (
    <Sheet
      open={open && item !== null}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
    >
      <SheetContent
        side="right"
        className="sm:max-w-lg"
        closeLabel={tc('close')}
        showCloseButton={!pending}
        data-testid="hr-cert-renewal-drawer"
      >
        {open && item !== null && (
          <RenewalDrawerForm
            key={item.id}
            item={item}
            effectiveToday={effectiveToday}
            {...(orgSlug ? { orgSlug } : {})}
            onPendingChange={setPending}
            onClose={onClose}
            onDone={onDone}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

export function HrCertificatesWorkspace({
  employees,
  entities,
  departments = [],
  orgSlug = '',
  initialSummaryResult = null,
  initialView = 'ledger',
  initialMatrixResult = null,
  initialRenewItem = null,
}: {
  employees: readonly HrEmployeeSummary[];
  entities: readonly LegalEntity[];
  departments?: readonly HrDepartmentView[];
  orgSlug?: string;
  initialSummaryResult?: HrCertificateComplianceSummaryResult | null;
  initialView?: WorkspaceView;
  initialMatrixResult?: HrSkillsMatrixResult | null;
  initialRenewItem?: HrCertificateView | null;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [prevOrgSlug, setPrevOrgSlug] = useState(orgSlug);
  const [view, setView] = useState<WorkspaceView>(initialView);
  const [legalEntityId, setLegalEntityId] = useState('');
  const [category, setCategory] = useState('');
  const [recordKind, setRecordKind] = useState<'' | HrCertificateRecordKind>('');
  const [mandatoryOnly, setMandatoryOnly] = useState(false);
  const [missingEvidenceOnly, setMissingEvidenceOnly] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'valid' | 'renewed' | 'revoked' | 'all'>('valid');
  const [expiryFilter, setExpiryFilter] = useState<ExpiryFilter>('all');
  const [composerMode, setComposerMode] = useState<'none' | 'create' | 'edit'>('none');
  const [activeItem, setActiveItem] = useState<HrCertificateView | null>(null);
  const [renewItem, setRenewItem] = useState<HrCertificateView | null>(initialRenewItem);
  const [matrixLookupErr, setMatrixLookupErr] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [summaryResult, setSummaryResult] = useState<HrCertificateComplianceSummaryResult | null>(
    initialSummaryResult,
  );
  const matrixLookupSeqRef = useRef(0);
  const summarySeqRef = useRef(0);

  if (prevOrgSlug !== orgSlug) {
    setPrevOrgSlug(orgSlug);
    matrixLookupSeqRef.current += 1;
    summarySeqRef.current += 1;
    setView(initialView);
    setLegalEntityId('');
    setCategory('');
    setRecordKind('');
    setMandatoryOnly(false);
    setMissingEvidenceOnly(false);
    setStatusFilter('valid');
    setExpiryFilter('all');
    setComposerMode('none');
    setActiveItem(null);
    setRenewItem(null);
    setMatrixLookupErr(null);
    setRevokingId(null);
    setRevokeReason('');
    setSummaryResult(null);
  }

  const listInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(category ? { category: category as HrCertificateCategory } : {}),
    ...(recordKind ? { recordKind } : {}),
    ...(mandatoryOnly ? { isMandatory: true } : {}),
    ...(missingEvidenceOnly ? { missingEvidenceOnly: true } : {}),
    status: statusFilter,
    ...(expiryFilter === '30d' || expiryFilter === '60d' ? { expiringWindow: expiryFilter } : {}),
    ...(expiryFilter === 'expired' ? { expiredOnly: true } : {}),
  };

  const listQ = useQuery({
    ...orpc.hr.certificates.list.queryOptions({ input: listInput }),
    ...ONCE,
    gcTime: 0,
  });

  const summaryMut = useMutation({
    mutationFn: (vars: { seq: number; legalEntityId: string; language: 'vi' | 'en' }) =>
      client.hr.certificates.complianceSummary({
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        language: vars.language,
      }),
    onSuccess: (res, vars) => {
      if (vars.seq !== summarySeqRef.current) return;
      setSummaryResult(res);
    },
  });

  const clearSummary = () => {
    summarySeqRef.current += 1;
    setSummaryResult(null);
    summaryMut.reset();
  };

  const cancelMatrixLookup = () => {
    matrixLookupSeqRef.current += 1;
    setMatrixLookupErr(null);
  };

  const revokeMut = useMutation({
    mutationFn: ({ certificateId, reason }: { certificateId: string; reason: string }) =>
      client.hr.certificates.revoke({
        certificateId,
        reason: reason.trim() ? reason.trim() : null,
      }),
    onSuccess: async () => {
      cancelMatrixLookup();
      setRevokingId(null);
      setRevokeReason('');
      clearSummary();
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await listQ.refetch();
    },
  });

  const data: HrCertificateListResult | undefined = listQ.data;
  const items = data?.items ?? [];
  const counts = data?.counts ?? {
    total: 0,
    valid: 0,
    expiring30d: 0,
    expiring60d: 0,
    expired: 0,
    renewed: 0,
    revoked: 0,
  };
  const activeEmployees = employees.filter((e) => e.status === 'active');

  const routeSelectedRecord = (found: HrCertificateView) => {
    if (found.status === 'valid' && found.employeeStatus === 'active') {
      if (found.completionStatus === 'completed') {
        setRenewItem(found);
      } else {
        setActiveItem(found);
        setComposerMode('edit');
        setView('ledger');
      }
      return;
    }
    setView('ledger');
  };

  const handleMatrixSelectRecord = async (recordId: string, _cell: unknown, employeeId: string) => {
    const seq = ++matrixLookupSeqRef.current;
    setMatrixLookupErr(null);
    const loaded = items.find((it) => it.id === recordId);
    if (loaded) {
      routeSelectedRecord(loaded);
      return;
    }
    try {
      const full = await client.hr.certificates.list({
        employeeId,
        ...(legalEntityId ? { legalEntityId } : {}),
        status: 'all',
      });
      if (seq !== matrixLookupSeqRef.current) return;
      const found = full.items.find((it) => it.id === recordId);
      if (found) {
        routeSelectedRecord(found);
      } else {
        setMatrixLookupErr(t('matrixLookupNotFound'));
      }
    } catch (err) {
      if (seq !== matrixLookupSeqRef.current) return;
      setMatrixLookupErr(errorMessage(err));
    }
  };

  return (
    <Card
      id="hr-certificates-workspace"
      tabIndex={-1}
      className="mt-6 block space-y-4 p-4 focus-visible:outline-2 focus-visible:outline-ring"
      data-testid="hr-certificates-workspace"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground [overflow-wrap:anywhere]">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={summaryMut.isPending}
            onClick={() => {
              const seq = ++summarySeqRef.current;
              summaryMut.mutate({ seq, legalEntityId, language: locale === 'en' ? 'en' : 'vi' });
            }}
            data-testid="hr-cert-ly-summary-btn"
          >
            {t('lySummaryBtn')}
          </Button>
          {activeEmployees.length > 0 && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                cancelMatrixLookup();
                setView('ledger');
                if (composerMode === 'create') {
                  setComposerMode('none');
                  setActiveItem(null);
                } else {
                  setActiveItem(null);
                  setComposerMode('create');
                }
              }}
              data-testid="hr-cert-add-toggle"
            >
              {composerMode === 'create' ? t('closeFormBtn') : t('addBtn')}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('viewSwitchAria')}>
        <Button
          type="button"
          size="xs"
          variant={view === 'ledger' ? 'default' : 'outline'}
          aria-pressed={view === 'ledger'}
          className={PHONE_TARGET}
          onClick={() => {
            cancelMatrixLookup();
            setView('ledger');
          }}
          data-testid="hr-cert-view-ledger"
        >
          {t('ledgerViewBtn')}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={view === 'matrix' ? 'default' : 'outline'}
          aria-pressed={view === 'matrix'}
          className={PHONE_TARGET}
          onClick={() => {
            cancelMatrixLookup();
            setView('matrix');
          }}
          data-testid="hr-cert-view-matrix"
        >
          {t('matrixViewBtn')}
        </Button>
      </div>

      {summaryMut.error && summaryMut.variables?.seq === summarySeqRef.current && (
        <ErrorText>{errorMessage(summaryMut.error)}</ErrorText>
      )}

      {summaryResult && (
        <div className="space-y-3 rounded-md border bg-muted/20 p-3 text-sm" data-testid="hr-cert-ly-summary">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summaryResult.status === 'used' ? 'proposal' : 'outline'}
              data-testid="hr-cert-ai-badge"
            >
              {t(`aiStates.${summaryResult.status}`)}
            </Badge>
            {summaryResult.asOfDate && summaryResult.orgTimezone && (
              <span className="text-xs text-subtle-foreground tabular-nums">
                {f.date(summaryResult.asOfDate)} · {summaryResult.orgTimezone}
              </span>
            )}
          </div>
          <p className="text-xs text-foreground [overflow-wrap:anywhere]" data-testid="hr-cert-ly-summary-text">
            {summaryResult.summary}
          </p>
          {summaryResult.checks && summaryResult.checks.length > 0 && (
            <HrCertificateChecksStrip checks={summaryResult.checks} />
          )}
          {summaryResult.checklist.length > 0 && (
            <div>
              <p className="text-xs font-medium text-subtle-foreground">{t('lyChecklistHeading')}</p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                {summaryResult.checklist.map((item, idx) => (
                  <li key={`${idx}-${item}`} className="[overflow-wrap:anywhere]">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {view === 'matrix' ? (
        <div className="space-y-2">
          {matrixLookupErr && <ErrorText>{matrixLookupErr}</ErrorText>}
          <HrSkillsMatrixPanel
            entities={entities}
            departments={departments}
            legalEntityId={legalEntityId}
            onLegalEntityChange={(next) => {
              cancelMatrixLookup();
              setLegalEntityId(next);
              clearSummary();
            }}
            orgSlug={orgSlug}
            initialMatrix={initialMatrixResult}
            onSelectRecord={handleMatrixSelectRecord}
          />
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="hr-cert-badge-valid">
              {t('badgeValid', { count: f.number(counts.valid) })}
            </Badge>
            <Badge variant={counts.expiring30d > 0 ? 'warning' : 'outline'} data-testid="hr-cert-badge-exp30">
              {t('badgeExpiring30', { count: f.number(counts.expiring30d) })}
            </Badge>
            <Badge variant={counts.expired > 0 ? 'destructive' : 'outline'} data-testid="hr-cert-badge-expired">
              {t('badgeExpired', { count: f.number(counts.expired) })}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant={expiryFilter === 'all' ? 'default' : 'outline'}
              aria-pressed={expiryFilter === 'all'}
              className={PHONE_TARGET}
              onClick={() => setExpiryFilter('all')}
              data-testid="hr-cert-filter-all"
            >
              {t('filterAllBtn', { count: f.number(counts.total) })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={expiryFilter === '30d' ? 'default' : 'outline'}
              aria-pressed={expiryFilter === '30d'}
              className={PHONE_TARGET}
              onClick={() => setExpiryFilter((cur) => (cur === '30d' ? 'all' : '30d'))}
              data-testid="hr-cert-filter-30d"
            >
              {t('filterExpiring30Btn', { count: f.number(counts.expiring30d) })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={expiryFilter === '60d' ? 'default' : 'outline'}
              aria-pressed={expiryFilter === '60d'}
              className={PHONE_TARGET}
              onClick={() => setExpiryFilter((cur) => (cur === '60d' ? 'all' : '60d'))}
              data-testid="hr-cert-filter-60d"
            >
              {t('filterExpiring60Btn', { count: f.number(counts.expiring60d) })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={expiryFilter === 'expired' ? 'default' : 'outline'}
              aria-pressed={expiryFilter === 'expired'}
              className={PHONE_TARGET}
              onClick={() => setExpiryFilter((cur) => (cur === 'expired' ? 'all' : 'expired'))}
              data-testid="hr-cert-filter-expired"
            >
              {t('filterExpiredBtn', { count: f.number(counts.expired) })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={mandatoryOnly ? 'default' : 'outline'}
              aria-pressed={mandatoryOnly}
              className={PHONE_TARGET}
              onClick={() => setMandatoryOnly((cur) => !cur)}
              data-testid="hr-cert-filter-mandatory"
            >
              {t('filterMandatoryBtn')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={missingEvidenceOnly ? 'default' : 'outline'}
              aria-pressed={missingEvidenceOnly}
              className={PHONE_TARGET}
              onClick={() => setMissingEvidenceOnly((cur) => !cur)}
              data-testid="hr-cert-filter-missing-evidence"
            >
              {t('filterMissingEvidenceBtn')}
            </Button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {entities.length > 1 && (
              <NativeSelect
                aria-label={t('filterEntityAria')}
                className={PHONE_TARGET}
                value={legalEntityId}
                onChange={(ev) => {
                  cancelMatrixLookup();
                  setLegalEntityId(ev.target.value);
                  clearSummary();
                }}
                data-testid="hr-cert-entity-filter"
              >
                <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
                {entities.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            <NativeSelect
              aria-label={t('filterRecordKindAria')}
              className={PHONE_TARGET}
              value={recordKind}
              onChange={(ev) => setRecordKind(ev.target.value as '' | HrCertificateRecordKind)}
              data-testid="hr-cert-kind-filter"
            >
              <NativeSelectOption value="">{t('allRecordKinds')}</NativeSelectOption>
              {HR_CERTIFICATE_RECORD_KINDS.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {t(`recordKinds.${kind}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label={t('filterCategoryAria')}
              className={PHONE_TARGET}
              value={category}
              onChange={(ev) => setCategory(ev.target.value)}
              data-testid="hr-cert-category-filter"
            >
              <NativeSelectOption value="">{t('allCategories')}</NativeSelectOption>
              {HR_CERTIFICATE_CATEGORIES.map((cat) => (
                <NativeSelectOption key={cat} value={cat}>
                  {t(`categories.${cat}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label={t('filterStatusAria')}
              className={PHONE_TARGET}
              value={statusFilter}
              onChange={(ev) => setStatusFilter(ev.target.value as 'valid' | 'renewed' | 'revoked' | 'all')}
              data-testid="hr-cert-status-filter"
            >
              <NativeSelectOption value="valid">{t('statuses.valid')}</NativeSelectOption>
              <NativeSelectOption value="renewed">{t('statuses.renewed')}</NativeSelectOption>
              <NativeSelectOption value="revoked">{t('statuses.revoked')}</NativeSelectOption>
              <NativeSelectOption value="all">{t('allStatuses')}</NativeSelectOption>
            </NativeSelect>
          </div>

          {composerMode !== 'none' && (
            <CertificateEditorForm
              key={`${composerMode}-${activeItem?.id ?? 'new'}`}
              employeeOptions={activeEmployees}
              initial={activeItem}
              mode={composerMode}
              {...(data?.todayVn ? { defaultToday: data.todayVn } : {})}
              {...(orgSlug ? { orgSlug } : {})}
              onDone={async () => {
                cancelMatrixLookup();
                setComposerMode('none');
                setActiveItem(null);
                clearSummary();
                await listQ.refetch();
              }}
              onCancel={() => {
                cancelMatrixLookup();
                setComposerMode('none');
                setActiveItem(null);
              }}
            />
          )}

          {revokeMut.error && <ErrorText>{errorMessage(revokeMut.error)}</ErrorText>}

          {listQ.isPending ? (
            <TableSkeleton columns={5} rows={3} />
          ) : listQ.error ? (
            <ErrorText>{errorMessage(listQ.error)}</ErrorText>
          ) : items.length === 0 ? (
            <p className="text-sm text-subtle-foreground" data-testid="hr-cert-empty">
              {t('empty')}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table className="min-w-[680px] text-xs">
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('colEmployee')}</TableHead>
                    <TableHead scope="col">{t('colCertificate')}</TableHead>
                    <TableHead scope="col">{t('colDates')}</TableHead>
                    <TableHead scope="col">{t('colStatus')}</TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('colActions')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <TableRow key={item.id} data-testid="hr-cert-row">
                      <TableCell className="min-w-0 whitespace-normal">
                        <div className="font-medium text-foreground [overflow-wrap:anywhere]">{item.employeeName}</div>
                        {item.departmentName && (
                          <div className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">
                            {item.departmentName}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="min-w-0 whitespace-normal">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground [overflow-wrap:anywhere]">{item.title}</span>
                          <Badge variant="outline">{t(`recordKinds.${item.recordKind}`)}</Badge>
                          {item.isMandatory && <Badge variant="secondary">{t('mandatoryBadge')}</Badge>}
                          {item.completionStatus !== 'completed' && (
                            <Badge variant="outline">{t(`completionStatuses.${item.completionStatus}`)}</Badge>
                          )}
                        </div>
                        <div className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">
                          {t(`categories.${item.category}`)}
                          {item.skillArea ? ` | ${item.skillArea}` : ''}
                          {item.proficiencyLevel ? ` | ${t(`proficiencyLevels.${item.proficiencyLevel}`)}` : ''}
                          {item.trainingHours ? ` | ${item.trainingHours}h` : ''}
                          {item.issuer ? ` | ${item.issuer}` : ''}
                          {item.certificateNo ? ` | #${item.certificateNo}` : ''}
                        </div>
                        {item.note && (
                          <div className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">{item.note}</div>
                        )}
                        <div className="mt-1">
                          <CertificateEvidenceActions
                            fileId={item.fileId}
                            recordKind={item.recordKind}
                            isMandatory={item.isMandatory}
                            filenameHint={`${item.title}-${item.id.slice(0, 8)}`}
                          />
                        </div>
                      </TableCell>
                      <TableCell className="text-xs text-subtle-foreground tabular-nums">
                        <div>{t('issuedInline', { date: f.date(item.issuedOn) })}</div>
                        <div>
                          {item.expiresOn
                            ? t('expiresInline', { date: f.date(item.expiresOn) })
                            : t('noExpiryLabel')}
                        </div>
                      </TableCell>
                      <TableCell>
                        {item.status === 'valid' && item.completionStatus !== 'completed' ? (
                          <Badge variant="secondary" data-testid="hr-cert-expiry-badge">
                            {t(`completionStatuses.${item.completionStatus}`)}
                          </Badge>
                        ) : (
                          <CertificateExpiryMeta
                            expiryState={item.expiryState}
                            daysRemaining={item.daysRemaining}
                            label={t(`expiryStates.${item.expiryState}`)}
                            overdueText={
                              item.daysRemaining !== null && item.daysRemaining < 0
                                ? t('overdueInline', { days: String(Math.abs(item.daysRemaining)) })
                                : null
                            }
                            dueTodayText={t('dueTodayInline')}
                            daysLeftText={
                              item.daysRemaining !== null && item.daysRemaining > 0
                                ? t('daysLeftInline', { days: String(item.daysRemaining) })
                                : null
                            }
                          />
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {item.status === 'valid' && item.employeeStatus === 'active' && (
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className={PHONE_TARGET}
                              onClick={() => {
                                cancelMatrixLookup();
                                setActiveItem(item);
                                setComposerMode('edit');
                              }}
                              data-testid="hr-cert-edit-btn"
                            >
                              {t('editBtn')}
                            </Button>
                            {item.completionStatus === 'completed' && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className={PHONE_TARGET}
                                onClick={() => {
                                  cancelMatrixLookup();
                                  setRenewItem(item);
                                }}
                                data-testid="hr-cert-renew-btn"
                              >
                                {t('renewBtn')}
                              </Button>
                            )}
                            {revokingId === item.id ? (
                              <div className="flex flex-wrap items-center gap-1">
                                <Input
                                  aria-label={t('revokeReasonLabel')}
                                  className={`h-8 w-40 text-xs ${PHONE_TARGET}`}
                                  placeholder={t('revokeReasonLabel')}
                                  maxLength={HR_CERTIFICATE_REVOKE_REASON_MAX}
                                  value={revokeReason}
                                  onChange={(ev) => setRevokeReason(ev.target.value)}
                                  data-testid="hr-cert-revoke-reason"
                                />
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="destructive"
                                  className={PHONE_TARGET}
                                  loading={revokeMut.isPending}
                                  onClick={() =>
                                    revokeMut.mutate({ certificateId: item.id, reason: revokeReason })
                                  }
                                  data-testid="hr-cert-revoke-confirm"
                                >
                                  {t('confirmRevokeBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  className={PHONE_TARGET}
                                  onClick={() => {
                                    setRevokingId(null);
                                    setRevokeReason('');
                                  }}
                                  data-testid="hr-cert-revoke-cancel"
                                >
                                  {t('cancelBtn')}
                                </Button>
                              </div>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                className={PHONE_TARGET}
                                onClick={() => {
                                  cancelMatrixLookup();
                                  setRevokingId(item.id);
                                  setRevokeReason('');
                                }}
                                data-testid="hr-cert-revoke-btn"
                              >
                                {t('revokeBtn')}
                              </Button>
                            )}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}

      <HrCertificateRenewalDrawer
        open={renewItem !== null}
        item={renewItem}
        {...(data?.todayVn ? { today: data.todayVn } : {})}
        {...(orgSlug ? { orgSlug } : {})}
        onClose={() => setRenewItem(null)}
        onDone={async (renewedId) => {
          cancelMatrixLookup();
          setRenewItem((cur) => (cur?.id === renewedId ? null : cur));
          clearSummary();
          await listQ.refetch();
        }}
      />
    </Card>
  );
}

export function HrEmployeeCertificatesPanel({
  employeeId,
  active,
  orgSlug,
  initialConfirmRevokeId = null,
}: {
  employeeId: string;
  active: boolean;
  orgSlug?: string;
  initialConfirmRevokeId?: string | null;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const f = useFormat();

  const [prevEmpId, setPrevEmpId] = useState(employeeId);
  const [composerMode, setComposerMode] = useState<'none' | 'create' | 'edit'>('none');
  const [activeItem, setActiveItem] = useState<HrCertificateView | null>(null);
  const [renewItem, setRenewItem] = useState<HrCertificateView | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(initialConfirmRevokeId);

  if (prevEmpId !== employeeId) {
    setPrevEmpId(employeeId);
    setComposerMode('none');
    setActiveItem(null);
    setRenewItem(null);
    setConfirmRevokeId(null);
  }

  const listQ = useQuery({
    ...orpc.hr.certificates.list.queryOptions({ input: { employeeId, status: 'all' } }),
    ...ONCE,
    gcTime: 0,
  });

  const revokeMut = useMutation({
    mutationFn: (certificateId: string) => client.hr.certificates.revoke({ certificateId }),
    onSuccess: async () => {
      setConfirmRevokeId(null);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await listQ.refetch();
    },
  });

  const items = listQ.data?.items ?? [];

  return (
    <Card className="mt-4 block space-y-4 p-4" data-testid="hr-employee-certificates-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">{t('employeeProfileTitle')}</h3>
          <p className="mt-1 text-xs text-subtle-foreground [overflow-wrap:anywhere]">{t('employeeProfileSubtitle')}</p>
        </div>
        {active && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => {
              if (composerMode === 'create') {
                setComposerMode('none');
                setActiveItem(null);
              } else {
                setActiveItem(null);
                setComposerMode('create');
              }
            }}
            data-testid="hr-emp-cert-add-btn"
          >
            {composerMode === 'create' ? t('closeFormBtn') : t('addBtn')}
          </Button>
        )}
      </div>

      {composerMode !== 'none' && (
        <CertificateEditorForm
          key={`${employeeId}-${composerMode}-${activeItem?.id ?? 'new'}`}
          fixedEmployeeId={employeeId}
          initial={activeItem}
          mode={composerMode}
          {...(listQ.data?.todayVn ? { defaultToday: listQ.data.todayVn } : {})}
          {...(orgSlug ? { orgSlug } : {})}
          onDone={async () => {
            setComposerMode('none');
            setActiveItem(null);
            await listQ.refetch();
          }}
          onCancel={() => {
            setComposerMode('none');
            setActiveItem(null);
          }}
        />
      )}

      {revokeMut.error && <ErrorText>{errorMessage(revokeMut.error)}</ErrorText>}

      {listQ.isPending ? (
        <TableSkeleton columns={4} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-emp-cert-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((item) => (
            <div key={item.id} className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-3 text-xs" data-testid="hr-emp-cert-row">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground [overflow-wrap:anywhere]">{item.title}</span>
                  <Badge variant="outline">{t(`recordKinds.${item.recordKind}`)}</Badge>
                  {item.isMandatory && <Badge variant="secondary">{t('mandatoryBadge')}</Badge>}
                  {item.completionStatus !== 'completed' && (
                    <Badge variant="outline">{t(`completionStatuses.${item.completionStatus}`)}</Badge>
                  )}
                </div>
                <div className="text-subtle-foreground [overflow-wrap:anywhere]">
                  {t(`categories.${item.category}`)}
                  {item.skillArea ? ` | ${item.skillArea}` : ''}
                  {item.proficiencyLevel ? ` | ${t(`proficiencyLevels.${item.proficiencyLevel}`)}` : ''}
                  {item.trainingHours ? ` | ${item.trainingHours}h` : ''}
                  {item.issuer ? ` | ${item.issuer}` : ''}
                  {item.certificateNo ? ` | #${item.certificateNo}` : ''}
                </div>
                <div className="text-subtle-foreground tabular-nums">
                  {t('issuedInline', { date: f.date(item.issuedOn) })}
                  {' | '}
                  {item.expiresOn
                    ? t('expiresInline', { date: f.date(item.expiresOn) })
                    : t('noExpiryLabel')}
                </div>
                {item.status === 'valid' && item.completionStatus !== 'completed' ? (
                  <Badge variant="secondary" data-testid="hr-cert-expiry-badge">
                    {t(`completionStatuses.${item.completionStatus}`)}
                  </Badge>
                ) : (
                  <CertificateExpiryMeta
                    expiryState={item.expiryState}
                    daysRemaining={item.daysRemaining}
                    label={t(`expiryStates.${item.expiryState}`)}
                    overdueText={
                      item.daysRemaining !== null && item.daysRemaining < 0
                        ? t('overdueInline', { days: String(Math.abs(item.daysRemaining)) })
                        : null
                    }
                    dueTodayText={t('dueTodayInline')}
                    daysLeftText={
                      item.daysRemaining !== null && item.daysRemaining > 0
                        ? t('daysLeftInline', { days: String(item.daysRemaining) })
                        : null
                    }
                  />
                )}
                <CertificateEvidenceActions
                  fileId={item.fileId}
                  recordKind={item.recordKind}
                  isMandatory={item.isMandatory}
                  filenameHint={`${item.title}-${item.id.slice(0, 8)}`}
                />
              </div>
              {active && item.status === 'valid' && (
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setActiveItem(item);
                      setComposerMode('edit');
                    }}
                  >
                    {t('editBtn')}
                  </Button>
                  {item.completionStatus === 'completed' && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => setRenewItem(item)}
                    >
                      {t('renewBtn')}
                    </Button>
                  )}
                  {confirmRevokeId === item.id ? (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        className={PHONE_TARGET}
                        loading={revokeMut.isPending && revokeMut.variables === item.id}
                        onClick={() => revokeMut.mutate(item.id)}
                        data-testid="hr-emp-cert-revoke-confirm"
                      >
                        {t('confirmRevokeBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => setConfirmRevokeId(null)}
                        data-testid="hr-emp-cert-revoke-cancel"
                      >
                        {t('cancelBtn')}
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setConfirmRevokeId(item.id)}
                      data-testid="hr-emp-cert-revoke-btn"
                    >
                      {t('revokeBtn')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <HrCertificateRenewalDrawer
        open={renewItem !== null}
        item={renewItem}
        {...(listQ.data?.todayVn ? { today: listQ.data.todayVn } : {})}
        {...(orgSlug ? { orgSlug } : {})}
        onClose={() => setRenewItem(null)}
        onDone={async (renewedId) => {
          setRenewItem((cur) => (cur?.id === renewedId ? null : cur));
          await listQ.refetch();
        }}
      />
    </Card>
  );
}

export function HrSelfCertificatesCard() {
  const t = useTranslations('hrMy.certificates');
  const f = useFormat();
  const [filter, setFilter] = useState<'all' | 'expiring' | 'expired'>('all');
  const [previewErr, setPreviewErr] = useState<string | null>(null);

  const listInput =
    filter === 'expired'
      ? { expiredOnly: true }
      : filter === 'expiring'
        ? { expiringWindow: '60d' as const }
        : {};

  const q = useQuery({
    ...orpc.hr.self.certificates.list.queryOptions({ input: listInput }),
    ...ONCE,
    gcTime: 0,
  });

  const data: HrSelfCertificateListResult | undefined = q.data;
  const items: readonly HrSelfCertificateView[] = data?.items ?? [];
  const counts = data?.counts ?? { total: 0, valid: 0, expiringSoon: 0, expired: 0 };

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-my-certificates">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground [overflow-wrap:anywhere]">{t('subtitle')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant={filter === 'all' ? 'default' : 'outline'}
          aria-pressed={filter === 'all'}
          className={PHONE_TARGET}
          onClick={() => setFilter('all')}
          data-testid="hr-my-cert-filter-all"
        >
          {t('filterAllBtn', { count: f.number(counts.total) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === 'expiring' ? 'default' : 'outline'}
          aria-pressed={filter === 'expiring'}
          className={PHONE_TARGET}
          onClick={() => setFilter((cur) => (cur === 'expiring' ? 'all' : 'expiring'))}
          data-testid="hr-my-cert-filter-expiring"
        >
          {t('filterExpiringBtn', { count: f.number(counts.expiringSoon) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === 'expired' ? 'default' : 'outline'}
          aria-pressed={filter === 'expired'}
          className={PHONE_TARGET}
          onClick={() => setFilter((cur) => (cur === 'expired' ? 'all' : 'expired'))}
          data-testid="hr-my-cert-filter-expired"
        >
          {t('filterExpiredBtn', { count: f.number(counts.expired) })}
        </Button>
      </div>
      {previewErr && <ErrorText>{previewErr}</ErrorText>}
      {q.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-my-certificates-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table className="min-w-[480px] text-xs">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('colCertificate')}</TableHead>
                <TableHead scope="col">{t('colDates')}</TableHead>
                <TableHead scope="col">{t('colStatus')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <TableRow key={item.id} data-testid="hr-my-cert-row">
                  <TableCell className="min-w-0 whitespace-normal">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground [overflow-wrap:anywhere]">{item.title}</span>
                      <Badge variant="outline">{t(`recordKinds.${item.recordKind}`)}</Badge>
                      {item.isMandatory && <Badge variant="secondary">{t('mandatoryBadge')}</Badge>}
                      {item.completionStatus !== 'completed' && (
                        <Badge variant="outline" data-testid="hr-my-cert-completion-badge">
                          {t(`completionStatuses.${item.completionStatus}`)}
                        </Badge>
                      )}
                    </div>
                    <div className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">
                      {t(`categories.${item.category}`)}
                      {item.skillArea ? ` | ${item.skillArea}` : ''}
                      {item.proficiencyLevel ? ` | ${t(`proficiencyLevels.${item.proficiencyLevel}`)}` : ''}
                      {item.trainingHours ? ` | ${item.trainingHours}h` : ''}
                      {item.issuer ? ` | ${item.issuer}` : ''}
                      {item.certificateNo ? ` | #${item.certificateNo}` : ''}
                    </div>
                    {safeCertificateFileHref(item.fileId) && item.fileId && (
                      <div className="mt-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={async () => {
                            setPreviewErr(null);
                            try {
                              await previewCertificateFile(item.fileId, `${item.title}-${item.id.slice(0, 8)}`);
                            } catch (err) {
                              setPreviewErr(errorMessage(err));
                            }
                          }}
                          data-testid="hr-my-cert-view-evidence-btn"
                        >
                          {t('viewEvidenceBtn')}
                        </Button>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-subtle-foreground tabular-nums">
                    <div>{t('issuedInline', { date: f.date(item.issuedOn) })}</div>
                    <div>
                      {item.expiresOn
                        ? t('expiresInline', { date: f.date(item.expiresOn) })
                        : t('noExpiryLabel')}
                    </div>
                  </TableCell>
                  <TableCell>
                    {item.status === 'valid' && item.completionStatus !== 'completed' ? (
                      <Badge variant="secondary" data-testid="hr-my-cert-expiry-badge">
                        {t(`completionStatuses.${item.completionStatus}`)}
                      </Badge>
                    ) : (
                      <CertificateExpiryMeta
                        expiryState={item.expiryState}
                        daysRemaining={item.daysRemaining}
                        label={t(`expiryStates.${item.expiryState}`)}
                        overdueText={
                          item.daysRemaining !== null && item.daysRemaining < 0
                            ? t('overdueInline', { days: String(Math.abs(item.daysRemaining)) })
                            : null
                        }
                        dueTodayText={t('dueTodayInline')}
                        daysLeftText={
                          item.daysRemaining !== null && item.daysRemaining > 0
                            ? t('daysLeftInline', { days: String(item.daysRemaining) })
                            : null
                        }
                      />
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}
