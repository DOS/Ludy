// SPDX-License-Identifier: AGPL-3.0-only
// Interactive client-side template variable auto-detection and live preview fill card for Template Detail (#12292).
// Zero persistence, zero backend mutations, 100% AI-off, >= 44px tap targets, bilingual VI/EN.
import { useEffect, useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import {
  buildSampleVariableValues,
  detectMalformedTemplateTags,
  extractTemplateVariables,
  renderTemplatePreviewText,
  validateTemplateVariableValues,
  type MalformedTemplateTagKind,
  type TemplatePreviewLocale,
  type TemplateVariableIssueCode,
} from '../../features/sign/template-variable-preview.ts';

export interface SignTemplateVariablePreviewCardProps {
  readonly templateId: string;
  readonly templateTitle: string;
  readonly templateDescription?: string | null | undefined;
  readonly templateSubject?: string | null | undefined;
  readonly templateMessage?: string | null | undefined;
  readonly mergeVariables?: readonly string[] | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly className?: string | undefined;
}

const EMPTY_MERGE_VARS: readonly string[] = [];

function createEmptyValues(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

export function SignTemplateVariablePreviewCard({
  templateId,
  templateTitle,
  templateDescription,
  templateSubject,
  templateMessage,
  mergeVariables = EMPTY_MERGE_VARS,
  defaultExpanded = false,
  className,
}: SignTemplateVariablePreviewCardProps) {
  const t = useTranslations('sign.templates.variablePreview');
  const rawLocale = useLocale();
  const locale: TemplatePreviewLocale = rawLocale === 'en' ? 'en' : 'vi';
  const panelId = useId();
  const snippetInputId = useId();
  const snippetHintId = useId();

  const [sampleSnippet, setSampleSnippet] = useState('');
  const [values, setValues] = useState<Record<string, string>>(createEmptyValues);

  // Reset ephemeral preview state whenever the selected template changes.
  useEffect(() => {
    setSampleSnippet('');
    setValues(createEmptyValues());
  }, [templateId]);

  const textSources = useMemo(() => {
    const items: string[] = [];
    if (templateTitle) items.push(templateTitle);
    if (templateDescription) items.push(templateDescription);
    if (templateSubject) items.push(templateSubject);
    if (templateMessage) items.push(templateMessage);
    if (sampleSnippet) items.push(sampleSnippet);
    return items;
  }, [templateTitle, templateDescription, templateSubject, templateMessage, sampleSnippet]);

  const malformedTags = useMemo(() => detectMalformedTemplateTags(textSources), [textSources]);
  const variables = useMemo(
    () => extractTemplateVariables(textSources, mergeVariables),
    [textSources, mergeVariables],
  );
  const validation = useMemo(
    () => validateTemplateVariableValues(variables, values),
    [variables, values],
  );

  const [expanded, setExpanded] = useState(defaultExpanded || malformedTags.length > 0);

  // Auto-open panel if malformed tags appear while editing metadata so senders do not miss them.
  useEffect(() => {
    if (malformedTags.length > 0) {
      setExpanded(true);
    }
  }, [malformedTags.length]);

  const compositePreviewSource = useMemo(() => {
    const blocks: string[] = [];
    if (templateTitle.trim()) blocks.push(templateTitle.trim());
    if (templateDescription?.trim()) blocks.push(templateDescription.trim());
    if (templateSubject?.trim()) blocks.push(templateSubject.trim());
    if (templateMessage?.trim()) blocks.push(templateMessage.trim());
    if (sampleSnippet.trim()) blocks.push(sampleSnippet.trim());

    // Ensure Word/DOCX mergeVariables that do not appear in metadata text still render live in the preview output.
    const mergeOnlyLines = variables
      .filter((item) => item.occurrences === 0)
      .map((item) => `${locale === 'en' ? item.labelEn : item.labelVi}: {{${item.name}}}`);
    if (mergeOnlyLines.length > 0) {
      blocks.push(...mergeOnlyLines);
    }

    return blocks.join('\n');
  }, [templateTitle, templateDescription, templateSubject, templateMessage, sampleSnippet, variables, locale]);

  const renderedPreview = useMemo(
    () => renderTemplatePreviewText(compositePreviewSource, values),
    [compositePreviewSource, values],
  );

  const statusBadge = useMemo(() => {
    if (malformedTags.length > 0) {
      return {
        variant: 'destructive' as const,
        label: t('badgeMalformed', { count: String(malformedTags.length) }),
      };
    }
    if (variables.length === 0) {
      return {
        variant: 'outline' as const,
        label: t('badgeNone'),
      };
    }
    if (validation.valid) {
      return {
        variant: 'success' as const,
        label: t('badgeReady'),
      };
    }
    return {
      variant: 'secondary' as const,
      label: t('badgeCount', { count: String(variables.length) }),
    };
  }, [malformedTags.length, variables.length, validation.valid, t]);

  const outputBadge = useMemo(() => {
    if (renderedPreview.unresolvedVariables.length === 0 && validation.valid) {
      return {
        variant: 'success' as const,
        label: t('previewComplete'),
      };
    }
    if (renderedPreview.unresolvedVariables.length > 0) {
      return {
        variant: 'secondary' as const,
        label: t('previewUnresolved', { count: String(renderedPreview.unresolvedVariables.length) }),
      };
    }
    return {
      variant: 'destructive' as const,
      label: t('previewInvalid', { count: String(validation.issues.length) }),
    };
  }, [renderedPreview.unresolvedVariables.length, validation.valid, validation.issues.length, t]);

  const malformedKindLabel = (kind: MalformedTemplateTagKind): string => {
    switch (kind) {
      case 'unclosed_open':
        return t('malformedUnclosed');
      case 'unmatched_close':
        return t('malformedUnmatchedClose');
      case 'empty_tag':
        return t('malformedEmpty');
      case 'invalid_name':
        return t('malformedInvalidName');
      case 'extra_braces':
        return t('malformedExtraBraces');
    }
  };

  const issueLabel = (code: TemplateVariableIssueCode): string => {
    switch (code) {
      case 'required_missing':
        return t('errorRequired');
      case 'invalid_vn_mst':
        return t('errorVnMst');
      case 'invalid_vn_cccd':
        return t('errorVnCccd');
      case 'invalid_vn_phone':
        return t('errorVnPhone');
      case 'invalid_email':
        return t('errorEmail');
      case 'invalid_date':
        return t('errorDate');
      case 'invalid_amount':
        return t('errorAmount');
    }
  };

  const handleFillSampleValues = () => {
    setValues(buildSampleVariableValues(variables, locale));
  };

  const handleClearValues = () => {
    setValues(createEmptyValues());
  };

  const handleValueChange = (variableName: string, nextValue: string) => {
    setValues((prev) => {
      const next = Object.assign(createEmptyValues(), prev);
      next[variableName] = nextValue;
      return next;
    });
  };

  return (
    <Card
      className={cn('border-border bg-card', className)}
      data-testid="sign-tpl-var-preview-card"
    >
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">{t('title')}</CardTitle>
            <Badge variant={statusBadge.variant} data-testid="sign-tpl-var-preview-status-badge">
              {statusBadge.label}
            </Badge>
          </div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="sign-tpl-var-preview-toggle-btn"
          >
            {expanded ? t('collapseButton') : t('expandButton')}
          </Button>
        </div>
        <CardDescription className="text-xs leading-relaxed text-muted-foreground">
          {t('subtitle')}
        </CardDescription>
      </CardHeader>

      {expanded ? (
        <CardContent id={panelId} className="space-y-4 border-t border-border pt-4">
          {malformedTags.length > 0 ? (
            <Alert variant="destructive" data-testid="sign-tpl-var-preview-malformed-alert">
              <AlertDescription className="space-y-1.5">
                <p className="font-semibold">
                  {t('malformedHeading', { count: String(malformedTags.length) })}
                </p>
                <ul className="list-disc space-y-1 pl-4 text-xs">
                  {malformedTags.map((tag, idx) => (
                    <li key={`${tag.sourceIndex}-${tag.index}-${idx}`}>
                      <span className="font-medium">{malformedKindLabel(tag.kind)}:</span>{' '}
                      <code className="rounded bg-destructive/10 px-1 py-0.5 font-mono">
                        {tag.snippet}
                      </code>
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor={snippetInputId}>{t('snippetLabel')}</Label>
            <Textarea
              id={snippetInputId}
              rows={3}
              value={sampleSnippet}
              aria-describedby={snippetHintId}
              onChange={(e) => setSampleSnippet(e.target.value)}
              placeholder={t('snippetPlaceholder')}
              data-testid="sign-tpl-var-preview-snippet-input"
            />
            <p id={snippetHintId} className="text-xs text-muted-foreground">{t('snippetHint')}</p>
          </div>

          {variables.length === 0 ? (
            <div
              className="rounded-md border border-dashed border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground"
              data-testid="sign-tpl-var-preview-empty"
            >
              {t('emptyState')}
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground" data-testid="sign-tpl-var-preview-progress">
                  {t('progressSummary', {
                    filled: String(validation.filledCount),
                    total: String(validation.totalCount),
                  })}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={handleFillSampleValues}
                    data-testid="sign-tpl-var-preview-fill-sample-btn"
                  >
                    {t('fillSampleButton')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11"
                    onClick={handleClearValues}
                    data-testid="sign-tpl-var-preview-clear-btn"
                  >
                    {t('clearButton')}
                  </Button>
                </div>
              </div>

              <div
                className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                data-testid="sign-tpl-var-preview-fields"
              >
                {variables.map((variable) => {
                  const inputId = `${panelId}-var-${variable.name}`;
                  const labelId = `${inputId}-label`;
                  const keyBadgeId = `${inputId}-key`;
                  const hintId = `${inputId}-hint`;
                  const errorId = `${inputId}-error`;
                  const issue = Object.hasOwn(validation.issuesByVariable, variable.name)
                    ? validation.issuesByVariable[variable.name]
                    : undefined;
                  const currentValue = Object.hasOwn(values, variable.name)
                    ? (values[variable.name] ?? '')
                    : '';
                  const labelText = locale === 'en' ? variable.labelEn : variable.labelVi;
                  const hintText = locale === 'en' ? variable.hintEn : variable.hintVi;
                  const placeholderText =
                    locale === 'en' ? variable.sampleValueEn : variable.sampleValueVi;

                  return (
                    <div key={variable.name} className="space-y-1.5 rounded-md border border-border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <Label id={labelId} htmlFor={inputId} className="text-xs font-semibold text-foreground">
                          {labelText}
                        </Label>
                        <Badge id={keyBadgeId} variant="outline" className="font-mono text-xs">
                          {`{{${variable.name}}}`}
                        </Badge>
                      </div>
                      <Input
                        id={inputId}
                        type="text"
                        className="min-h-11"
                        value={currentValue}
                        placeholder={placeholderText}
                        aria-labelledby={`${labelId} ${keyBadgeId}`}
                        aria-invalid={issue ? true : undefined}
                        aria-describedby={issue ? `${hintId} ${errorId}` : hintId}
                        onChange={(e) => handleValueChange(variable.name, e.target.value)}
                        data-testid={`sign-tpl-var-input-${variable.name}`}
                      />
                      <p id={hintId} className="text-xs leading-relaxed text-muted-foreground">
                        {hintText}
                      </p>
                      {issue ? (
                        <p
                          id={errorId}
                          role={issue.code === 'required_missing' ? undefined : 'alert'}
                          className="text-xs font-medium text-destructive"
                          data-testid={`sign-tpl-var-error-${variable.name}`}
                        >
                          {issueLabel(issue.code)}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div
                className="space-y-2 rounded-md border border-border bg-muted/30 p-3"
                data-testid="sign-tpl-var-preview-output"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-foreground">{t('previewHeading')}</p>
                  <Badge
                    variant={outputBadge.variant}
                    data-testid="sign-tpl-var-preview-output-badge"
                  >
                    {outputBadge.label}
                  </Badge>
                </div>
                <pre
                  className="whitespace-pre-wrap break-words rounded border border-border bg-card p-3 font-sans text-sm leading-relaxed text-foreground"
                  data-testid="sign-tpl-var-preview-rendered-text"
                >
                  {renderedPreview.renderedText}
                </pre>
              </div>
            </>
          )}

          <p
            className="text-xs leading-relaxed text-muted-foreground"
            data-testid="sign-tpl-var-preview-privacy-note"
          >
            {t('clientOnlyNote')}
          </p>
        </CardContent>
      ) : null}
    </Card>
  );
}
