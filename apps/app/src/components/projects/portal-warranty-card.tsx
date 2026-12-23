// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal Warranty Card & Defect Intake (Wave 37C Slice 2, #11968).
// Displays strictly client-safe warranty certificates (zero internal retention amounts or internal notes),
// client's submitted defect tickets & statuses, and an opt-in defect + photo (<=10 MiB PNG/JPEG/WebP/PDF)
// submission form using header-only token transport (x-portal-token) and Referrer-Policy: no-referrer.
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_SNAG_DESCRIPTION_MAX,
  PROJECT_SNAG_LOCATION_MAX,
  PROJECT_SNAG_REPORTER_CONTACT_MAX,
  PROJECT_SNAG_REPORTER_NAME_MAX,
  PROJECT_SNAG_SEVERITIES,
  PROJECT_SNAG_TITLE_MAX,
  vietnamToday,
  type ProjectPortalPublicDefectTicket,
  type ProjectPortalPublicWarrantyCard,
  type ProjectSnagSeverity,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { formatFileSize } from '../../lib/format.ts';
import {
  PORTAL_DEFECT_PHOTO_ACCEPT_ATTR,
  submitPortalDefect,
  uploadPortalDefectPhoto,
  validatePortalDefectPhotoFile,
} from '../../lib/project-portal.ts';
import {
  deriveWarrantyDisplayState,
  snagCoverageBadgeVariant,
  snagSeverityBadgeVariant,
  snagStatusBadgeVariant,
  warrantyStateBadgeVariant,
} from '../../lib/project-snags-warranty.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';
import { SafeRoadmapMarkdown } from '../roadmap-markdown.tsx';
import { ErrorText } from '../ui.tsx';

export interface PortalWarrantyCardProps {
  warrantyCard: ProjectPortalPublicWarrantyCard | null;
  allowDefectIntake?: boolean | undefined;
  defectTickets: readonly ProjectPortalPublicDefectTicket[];
  token: string;
  defaultReporterName?: string | undefined;
  onReporterNameChange?: ((name: string) => void) | undefined;
  onDefectSubmitted?: ((ticket: ProjectPortalPublicDefectTicket) => void) | undefined;
  onDefectUpdated?: ((ticket: ProjectPortalPublicDefectTicket) => void) | undefined;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  onRefresh?: (() => void) | undefined;
  doFetch?: typeof fetch | undefined;
}

export function PortalWarrantyCard({
  warrantyCard,
  allowDefectIntake,
  defectTickets,
  token,
  defaultReporterName = '',
  onReporterNameChange,
  onDefectSubmitted,
  onDefectUpdated,
  onOtpRequired,
  onInvalidLink,
  onRefresh,
  doFetch,
}: PortalWarrantyCardProps) {
  const warranties = useMemo(() => warrantyCard?.warranties ?? [], [warrantyCard?.warranties]);
  const effectiveAllowDefectIntake = allowDefectIntake ?? warrantyCard?.allowDefectIntake ?? false;
  const t = useTranslations('projects.portal.public.warranty');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const formatDay = useCallback(
    (iso: string) => {
      const parsed = new Date(iso);
      return Number.isNaN(parsed.getTime()) ? '' : f.date(vietnamToday(parsed));
    },
    [f],
  );

  const warrantySelectId = useId();
  const titleInputId = useId();
  const severitySelectId = useId();
  const locationInputId = useId();
  const descriptionInputId = useId();
  const reporterNameInputId = useId();
  const reporterContactInputId = useId();
  const photoInputId = useId();

  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const uploadingTicketRef = useRef<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  const [localTickets, setLocalTickets] = useState<ProjectPortalPublicDefectTicket[]>([]);
  const [selectedWarrantyId, setSelectedWarrantyId] = useState<string>(
    () => warranties[0]?.id ?? '',
  );
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState<ProjectSnagSeverity>('major');
  const [location, setLocation] = useState('');
  const [description, setDescription] = useState('');
  const [reporterName, setReporterName] = useState(defaultReporterName);
  const [reporterContact, setReporterContact] = useState('');
  const [selectedPhoto, setSelectedPhoto] = useState<File | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);
  const [uploadingTicketId, setUploadingTicketId] = useState<string | null>(null);
  const [ticketUploadErrors, setTicketUploadErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setReporterName(defaultReporterName);
  }, [defaultReporterName]);

  useEffect(() => {
    submittingRef.current = false;
    uploadingTicketRef.current = null;
    setLocalTickets([]);
    setSelectedWarrantyId(warranties[0]?.id ?? '');
    setTitle('');
    setSeverity('major');
    setLocation('');
    setDescription('');
    setReporterContact('');
    setSelectedPhoto(null);
    setPhotoError(null);
    setSubmitting(false);
    setFormError(null);
    setSuccessNotice(null);
    setUploadingTicketId(null);
    setTicketUploadErrors({});
  }, [token]);

  useEffect(() => {
    if (
      selectedWarrantyId &&
      !warranties.some((w) => w.id === selectedWarrantyId)
    ) {
      setSelectedWarrantyId(warranties[0]?.id ?? '');
    }
  }, [selectedWarrantyId, warranties]);

  const warrantyTitleById = useMemo(
    () => new Map<string, string>(warranties.map((w) => [w.id, `${w.code} - ${w.title}`])),
    [warranties],
  );

  const mergedTickets = useMemo(() => {
    const byId = new Map<string, ProjectPortalPublicDefectTicket>();
    for (const ticket of localTickets) {
      byId.set(ticket.id, ticket);
    }
    for (const ticket of defectTickets) {
      const existing = byId.get(ticket.id);
      if (existing && existing.hasPhoto && !ticket.hasPhoto) {
        byId.set(ticket.id, {
          ...ticket,
          hasPhoto: existing.hasPhoto,
          photoFilename: existing.photoFilename,
          photoContentType: existing.photoContentType,
          photoSizeBytes: existing.photoSizeBytes,
        });
      } else {
        byId.set(ticket.id, ticket);
      }
    }
    return [...byId.values()];
  }, [defectTickets, localTickets]);

  const upsertLocalTicket = (ticket: ProjectPortalPublicDefectTicket) => {
    setLocalTickets((prev) => {
      const exists = prev.some((item) => item.id === ticket.id);
      return exists
        ? prev.map((item) => (item.id === ticket.id ? ticket : item))
        : [ticket, ...prev];
    });
  };

  const photoValidationErrorText = (reason: 'empty' | 'tooLarge' | 'blockedExtension' | 'unsupportedType') => {
    if (reason === 'tooLarge') return t('errors.photoTooLarge');
    if (reason === 'blockedExtension' || reason === 'unsupportedType') return t('errors.photoUnsupported');
    return t('errors.photoEmpty');
  };

  const handleSelectNewPhoto = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = '';
    setPhotoError(null);
    if (!file) {
      setSelectedPhoto(null);
      return;
    }
    const checked = validatePortalDefectPhotoFile(file);
    if (!checked.ok) {
      setSelectedPhoto(null);
      setPhotoError(photoValidationErrorText(checked.reason));
      return;
    }
    setSelectedPhoto(file);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!effectiveAllowDefectIntake || submittingRef.current) return;

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t('errors.titleRequired'));
      return;
    }
    const trimmedReporter = reporterName.trim();
    if (!trimmedReporter) {
      setFormError(t('errors.reporterRequired'));
      return;
    }

    const capturedToken = token;
    const photoToUpload = selectedPhoto;
    submittingRef.current = true;
    setSubmitting(true);
    setFormError(null);
    setPhotoError(null);
    setSuccessNotice(null);

    try {
      const res = await submitPortalDefect(
        {
          token: capturedToken,
          title: trimmedTitle,
          description: description.trim() ? description.trim() : null,
          location: location.trim() ? location.trim() : null,
          severity,
          warrantyId: selectedWarrantyId ? selectedWarrantyId : null,
          reporterName: trimmedReporter,
          reporterContact: reporterContact.trim() ? reporterContact.trim() : null,
        },
        doFetch,
      );

      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;

      if (res.kind !== 'ok') {
        if (res.kind === 'otpRequired') {
          setFormError(t('errors.otpRequired'));
          onOtpRequired?.();
          return;
        }
        if (res.kind === 'disabled') {
          setFormError(t('errors.disabled'));
          onRefresh?.();
          return;
        }
        if (res.kind === 'warrantyNotFound') {
          setFormError(t('errors.warrantyNotFound'));
          onRefresh?.();
          return;
        }
        if (res.kind === 'limitReached') {
          setFormError(t('errors.limitReached'));
          onRefresh?.();
          return;
        }
        if (res.kind === 'rateLimited') {
          setFormError(t('errors.rateLimited'));
          return;
        }
        if (res.kind === 'invalidLink') {
          setFormError(t('errors.invalidLink'));
          onInvalidLink?.();
          return;
        }
        setFormError(
          publicErrorMessage(res.code ? { code: res.code } : null, t('errors.submitFailed')),
        );
        return;
      }

      let finalTicket = res.defectTicket;
      upsertLocalTicket(finalTicket);
      onDefectSubmitted?.(finalTicket);

      let photoUploadWarning: string | null = null;
      if (photoToUpload) {
        try {
          const uploadRes = await uploadPortalDefectPhoto(
            {
              token: capturedToken,
              snagId: finalTicket.id,
              file: photoToUpload,
            },
            doFetch,
          );
          if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
          if (uploadRes.kind === 'ok') {
            finalTicket = uploadRes.defectTicket;
            upsertLocalTicket(finalTicket);
            onDefectUpdated?.(finalTicket);
          } else if (uploadRes.kind === 'otpRequired') {
            photoUploadWarning = t('errors.otpRequired');
            onOtpRequired?.();
          } else if (uploadRes.kind === 'tooLarge') {
            photoUploadWarning = t('errors.photoTooLarge');
          } else if (uploadRes.kind === 'unsupportedType') {
            photoUploadWarning = t('errors.photoUnsupported');
          } else if (uploadRes.kind === 'rateLimited') {
            photoUploadWarning = t('errors.rateLimited');
          } else {
            photoUploadWarning = t('errors.photoUploadPartial');
          }
        } catch {
          if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
          photoUploadWarning = t('errors.photoUploadPartial');
        }
      }

      setTitle('');
      setLocation('');
      setDescription('');
      setSelectedPhoto(null);
      if (photoInputRef.current) {
        photoInputRef.current.value = '';
      }
      if (photoUploadWarning) {
        setPhotoError(photoUploadWarning);
        setSuccessNotice(t('submittedWithoutPhotoNotice', { code: finalTicket.code }));
      } else {
        setSuccessNotice(t('submittedNotice', { code: finalTicket.code }));
      }
    } catch (err) {
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
      setFormError(publicErrorMessage(err, t('errors.submitFailed')));
    } finally {
      if (mountedRef.current && activeTokenRef.current === capturedToken) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleAttachPhotoToExistingTicket = async (
    ticketId: string,
    e: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || uploadingTicketRef.current !== null) return;

    const checked = validatePortalDefectPhotoFile(file);
    if (!checked.ok) {
      setTicketUploadErrors((prev) => ({
        ...prev,
        [ticketId]: photoValidationErrorText(checked.reason),
      }));
      return;
    }

    const capturedToken = token;
    uploadingTicketRef.current = ticketId;
    setUploadingTicketId(ticketId);
    setTicketUploadErrors((prev) => {
      const next = { ...prev };
      delete next[ticketId];
      return next;
    });

    try {
      const res = await uploadPortalDefectPhoto(
        {
          token: capturedToken,
          snagId: ticketId,
          file,
        },
        doFetch,
      );
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;

      if (res.kind === 'ok') {
        upsertLocalTicket(res.defectTicket);
        onDefectUpdated?.(res.defectTicket);
        return;
      }
      if (res.kind === 'otpRequired') {
        setTicketUploadErrors((prev) => ({ ...prev, [ticketId]: t('errors.otpRequired') }));
        onOtpRequired?.();
        return;
      }
      if (res.kind === 'alreadyUploaded') {
        setTicketUploadErrors((prev) => ({ ...prev, [ticketId]: t('errors.photoAlreadyUploaded') }));
        onRefresh?.();
        return;
      }
      if (res.kind === 'tooLarge') {
        setTicketUploadErrors((prev) => ({ ...prev, [ticketId]: t('errors.photoTooLarge') }));
        return;
      }
      if (res.kind === 'unsupportedType') {
        setTicketUploadErrors((prev) => ({ ...prev, [ticketId]: t('errors.photoUnsupported') }));
        return;
      }
      if (res.kind === 'rateLimited') {
        setTicketUploadErrors((prev) => ({ ...prev, [ticketId]: t('errors.rateLimited') }));
        return;
      }
      if (res.kind === 'invalidLink') {
        setTicketUploadErrors((prev) => ({ ...prev, [ticketId]: t('errors.invalidLink') }));
        onInvalidLink?.();
        return;
      }
      setTicketUploadErrors((prev) => ({
        ...prev,
        [ticketId]: publicErrorMessage(
          res.kind === 'validationError' && res.code ? { code: res.code } : null,
          t('errors.photoUploadFailed'),
        ),
      }));
    } catch (err) {
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
      setTicketUploadErrors((prev) => ({
        ...prev,
        [ticketId]: publicErrorMessage(err, t('errors.photoUploadFailed')),
      }));
    } finally {
      if (mountedRef.current && activeTokenRef.current === capturedToken) {
        uploadingTicketRef.current = null;
        setUploadingTicketId(null);
      }
    }
  };

  return (
    <section
      className="space-y-4"
      aria-label={t('sectionAria')}
      data-testid="client-portal-warranty-section"
    >
      {warrantyCard !== null && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h2 className="text-sm font-semibold text-foreground">{t('heading')}</h2>
              <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
            </div>
            <Badge variant="outline" className="tabular-nums">
              {t('certificateCountBadge', { count: String(warranties.length) })}
            </Badge>
          </div>

          {warranties.length === 0 ? (
            <Card data-testid="portal-warranty-empty">
              <CardContent className="p-4 text-xs text-muted-foreground">
                {t('emptyWarranties')}
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3" data-testid="portal-warranty-certificates-list">
              {warranties.map((warranty) => {
            const { state: displayState, daysRemaining } = deriveWarrantyDisplayState(warranty);
            return (
              <Card key={warranty.id} data-testid={`portal-warranty-cert-${warranty.id}`}>
                <CardContent className="space-y-2.5 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className="font-mono text-xs">
                          {warranty.code}
                        </Badge>
                        <h3 className="break-words text-sm font-semibold text-foreground">
                          {warranty.title}
                        </h3>
                      </div>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {t('periodRange', {
                          start: f.date(warranty.warrantyStartOn),
                          end: f.date(warranty.warrantyEndOn),
                        })}
                        {daysRemaining !== null && displayState === 'active'
                          ? ` · ${t('daysRemaining', { days: String(daysRemaining) })}`
                          : daysRemaining !== null && displayState === 'expiring_soon'
                            ? ` · ${t('daysRemaining', { days: String(daysRemaining) })}`
                            : daysRemaining !== null && displayState === 'expired'
                              ? ` · ${t('daysExpired', { days: String(Math.abs(daysRemaining)) })}`
                              : ''}
                      </p>
                    </div>
                    <Badge
                      variant={warrantyStateBadgeVariant(displayState)}
                      data-testid={`portal-warranty-status-${warranty.id}`}
                    >
                      {t(`displayStatus.${displayState}`)}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="tabular-nums">
                      {t('slaResponse', { hours: String(warranty.slaResponseHours) })}
                    </span>
                    {warranty.slaResolutionHours !== null && (
                      <span className="tabular-nums">
                        · {t('slaResolution', { hours: String(warranty.slaResolutionHours) })}
                      </span>
                    )}
                    {warranty.maintenanceCadence !== 'none' && (
                      <span>
                        · {t(`cadence.${warranty.maintenanceCadence}`)}
                        {warranty.maintenanceNextDueOn
                          ? ` (${t('nextMaintenance', { date: f.date(warranty.maintenanceNextDueOn) })})`
                          : ''}
                      </span>
                    )}
                  </div>

                  {warranty.scopeMd && (
                    <div className="rounded-md border border-border/70 bg-muted/20 p-3 text-sm">
                      <SafeRoadmapMarkdown markdown={warranty.scopeMd} />
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
            </div>
          )}
        </>
      )}

      {effectiveAllowDefectIntake && (
        <Card data-testid="portal-defect-intake-card">
          <CardContent className="space-y-3 p-4">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">{t('intakeHeading')}</h3>
              <p className="text-xs text-muted-foreground">{t('intakeHint')}</p>
            </div>

            {formError && (
              <div data-testid="portal-defect-form-error">
                <ErrorText>{formError}</ErrorText>
              </div>
            )}
            {photoError && (
              <div data-testid="portal-defect-photo-error">
                <ErrorText>{photoError}</ErrorText>
              </div>
            )}
            {successNotice && (
              <Alert
                className="border-success/40 bg-success/10"
                role="status"
                aria-live="polite"
                data-testid="portal-defect-success"
              >
                <AlertDescription className="text-xs font-medium text-foreground">
                  {successNotice}
                </AlertDescription>
              </Alert>
            )}

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="space-y-3"
              data-testid="portal-defect-form"
            >
              {warranties.length > 0 && (
                <div className="space-y-1.5">
                  <Label htmlFor={warrantySelectId}>{t('form.warrantyLabel')}</Label>
                  <NativeSelect
                    id={warrantySelectId}
                    data-testid="portal-defect-warranty-select"
                    value={selectedWarrantyId}
                    disabled={submitting}
                    onChange={(e) => setSelectedWarrantyId(e.target.value)}
                    className="w-full [&>select]:min-h-11"
                  >
                    <NativeSelectOption value="">{t('form.warrantyGeneralOption')}</NativeSelectOption>
                    {warranties.map((w) => (
                      <NativeSelectOption key={w.id} value={w.id}>
                        {w.code} - {w.title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={titleInputId}>{t('form.titleLabel')}</Label>
                  <Input
                    id={titleInputId}
                    data-testid="portal-defect-title-input"
                    required
                    maxLength={PROJECT_SNAG_TITLE_MAX}
                    disabled={submitting}
                    value={title}
                    placeholder={t('form.titlePlaceholder')}
                    onChange={(e) => setTitle(e.target.value)}
                    className="min-h-11"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={severitySelectId}>{t('form.severityLabel')}</Label>
                  <NativeSelect
                    id={severitySelectId}
                    data-testid="portal-defect-severity-select"
                    value={severity}
                    disabled={submitting}
                    onChange={(e) => setSeverity(e.target.value as ProjectSnagSeverity)}
                    className="w-full [&>select]:min-h-11"
                  >
                    {PROJECT_SNAG_SEVERITIES.map((sev) => (
                      <NativeSelectOption key={sev} value={sev}>
                        {t(`severity.${sev}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={locationInputId}>{t('form.locationLabel')}</Label>
                  <Input
                    id={locationInputId}
                    data-testid="portal-defect-location-input"
                    maxLength={PROJECT_SNAG_LOCATION_MAX}
                    disabled={submitting}
                    value={location}
                    placeholder={t('form.locationPlaceholder')}
                    onChange={(e) => setLocation(e.target.value)}
                    className="min-h-11"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={descriptionInputId}>{t('form.descriptionLabel')}</Label>
                <Textarea
                  id={descriptionInputId}
                  data-testid="portal-defect-description-input"
                  rows={3}
                  maxLength={PROJECT_SNAG_DESCRIPTION_MAX}
                  disabled={submitting}
                  value={description}
                  placeholder={t('form.descriptionPlaceholder')}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={reporterNameInputId}>{t('form.reporterNameLabel')}</Label>
                  <Input
                    id={reporterNameInputId}
                    data-testid="portal-defect-reporter-name-input"
                    required
                    maxLength={PROJECT_SNAG_REPORTER_NAME_MAX}
                    disabled={submitting}
                    value={reporterName}
                    placeholder={t('form.reporterNamePlaceholder')}
                    onChange={(e) => {
                      setReporterName(e.target.value);
                      onReporterNameChange?.(e.target.value);
                    }}
                    className="min-h-11"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={reporterContactInputId}>{t('form.reporterContactLabel')}</Label>
                  <Input
                    id={reporterContactInputId}
                    data-testid="portal-defect-reporter-contact-input"
                    maxLength={PROJECT_SNAG_REPORTER_CONTACT_MAX}
                    disabled={submitting}
                    value={reporterContact}
                    placeholder={t('form.reporterContactPlaceholder')}
                    onChange={(e) => setReporterContact(e.target.value)}
                    className="min-h-11"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={photoInputId}>{t('form.photoLabel')}</Label>
                <input
                  ref={photoInputRef}
                  id={photoInputId}
                  type="file"
                  accept={PORTAL_DEFECT_PHOTO_ACCEPT_ATTR}
                  disabled={submitting}
                  onChange={handleSelectNewPhoto}
                  data-testid="portal-defect-photo-input"
                  className="block min-h-11 w-full cursor-pointer rounded-md border border-border bg-background px-3 py-2 text-xs text-foreground file:mr-3 file:rounded file:border-0 file:bg-muted file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                />
                <p className="text-xs text-muted-foreground">{t('form.photoHint')}</p>
                {selectedPhoto && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-1.5 text-xs">
                    <span className="truncate font-medium text-foreground">
                      {selectedPhoto.name} ({formatFileSize(selectedPhoto.size, locale)})
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 md:min-h-7"
                      onClick={() => {
                        setSelectedPhoto(null);
                        setPhotoError(null);
                      }}
                    >
                      {t('form.removePhotoBtn')}
                    </Button>
                  </div>
                )}
              </div>

              <Button
                type="submit"
                className="min-h-11"
                loading={submitting}
                disabled={submitting || !title.trim() || !reporterName.trim()}
                data-testid="portal-defect-submit-btn"
              >
                {submitting ? t('form.submittingBtn') : t('form.submitBtn')}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      {mergedTickets.length > 0 && (
        <div className="space-y-2.5" data-testid="portal-defect-tickets-list">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-muted-foreground">{t('ticketsHeading')}</h3>
            <Badge variant="outline" className="tabular-nums">
              {mergedTickets.length}
            </Badge>
          </div>
          {mergedTickets.map((ticket) => {
            const warrantyLabel = ticket.warrantyId ? warrantyTitleById.get(ticket.warrantyId) : null;
            const uploadErr = ticketUploadErrors[ticket.id];
            const isUploading = uploadingTicketId === ticket.id;
            return (
              <Card key={ticket.id} data-testid={`portal-defect-ticket-${ticket.id}`}>
                <CardContent className="space-y-2 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge variant="outline" className="font-mono text-xs">
                        {ticket.code}
                      </Badge>
                      <span className="break-words text-sm font-semibold text-foreground">
                        {ticket.title}
                      </span>
                      <Badge variant={snagSeverityBadgeVariant(ticket.severity)}>
                        {t(`severity.${ticket.severity}`)}
                      </Badge>
                      <Badge variant={snagStatusBadgeVariant(ticket.status)}>
                        {t(`ticketStatus.${ticket.status}`)}
                      </Badge>
                      {ticket.coverageVerdict !== 'unassessed' && (
                        <Badge variant={snagCoverageBadgeVariant(ticket.coverageVerdict)}>
                          {t(`coverage.${ticket.coverageVerdict}`)}
                        </Badge>
                      )}
                    </div>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {formatDay(ticket.createdAt)}
                    </span>
                  </div>

                  {(warrantyLabel || ticket.location || ticket.reporterName) && (
                    <p className="text-xs text-muted-foreground">
                      {[warrantyLabel, ticket.location, ticket.reporterName]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}

                  {ticket.description && (
                    <p className="break-words whitespace-pre-line text-sm text-foreground">
                      {ticket.description}
                    </p>
                  )}

                  {ticket.hasPhoto ? (
                    <div
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2.5 py-1 text-xs text-foreground"
                      data-testid={`portal-defect-photo-badge-${ticket.id}`}
                    >
                      <ProjectIcon name="paperclip" className="size-3.5 text-muted-foreground" />
                      <span>
                        {ticket.photoFilename ?? t('photoAttachedFallback')}
                        {ticket.photoSizeBytes
                          ? ` (${formatFileSize(ticket.photoSizeBytes, locale)})`
                          : ''}
                      </span>
                    </div>
                  ) : effectiveAllowDefectIntake ? (
                    <div className="space-y-1.5 pt-1">
                      <label
                        className={`inline-flex min-h-11 items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground ${
                          uploadingTicketId !== null
                            ? 'cursor-not-allowed opacity-50'
                            : 'cursor-pointer hover:bg-accent'
                        }`}
                      >
                        <ProjectIcon name="upload" className="size-3.5" />
                        <span>
                          {isUploading ? t('uploadingPhotoBtn') : t('attachPhotoBtn')}
                        </span>
                        <input
                          type="file"
                          accept={PORTAL_DEFECT_PHOTO_ACCEPT_ATTR}
                          disabled={uploadingTicketId !== null}
                          className="sr-only"
                          data-testid={`portal-defect-ticket-photo-input-${ticket.id}`}
                          onChange={(e) => void handleAttachPhotoToExistingTicket(ticket.id, e)}
                        />
                      </label>
                      {uploadErr && <ErrorText>{uploadErr}</ErrorText>}
                    </div>
                  ) : null}

                  {ticket.resolutionNote && (
                    <div
                      className="rounded-md border border-border bg-muted/40 p-3 text-xs"
                      data-testid={`portal-defect-resolution-${ticket.id}`}
                    >
                      <p className="font-medium text-muted-foreground">{t('resolutionNoteLabel')}</p>
                      <p className="mt-1 break-words whitespace-pre-line text-foreground">
                        {ticket.resolutionNote}
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}
