// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1.2 In-App Playground & Webhook Test card (#10764).
// Owner/admin tool at /$slug/email?tab=api for dry-run template/inline rendering and deterministic lint,
// safe test-send strictly to the signed-in caller's own email (10/hr cap, isolated from daily API quota),
// dynamic runtime-origin curl/TypeScript/discovery snippets (placeholder keys only), and webhook ping + HMAC guide.
// Works completely with AI off and contains zero coworker chat surfaces.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_API_MAX_TAGS,
  EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP,
  EMAIL_API_TAG_NAME_RE,
  EMAIL_API_TAG_VALUE_RE,
  EMAIL_TEMPLATE_LOCALES,
  type EmailApiPlaygroundMode,
  type EmailApiPlaygroundPreviewInput,
  type EmailApiTag,
  type EmailBlock,
  type EmailTemplateLocale,
  type EmailTemplateSummary,
  type EmailWebhookDeliveryStatus,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  buildEmailApiBatchCurlSnippet,
  buildEmailApiBatchPythonSnippet,
  buildEmailApiBatchTypeScriptSnippet,
  buildEmailApiContactsCurlSnippet,
  buildEmailApiContactsPythonSnippet,
  buildEmailApiContactsTypeScriptSnippet,
  buildEmailApiCurlSnippet,
  buildEmailApiDiscoveryCurlSnippet,
  buildEmailApiDiscoveryPythonSnippet,
  buildEmailApiDiscoveryTypeScriptSnippet,
  buildEmailApiMessageStatusCurlSnippet,
  buildEmailApiMessageStatusPythonSnippet,
  buildEmailApiMessageStatusTypeScriptSnippet,
  buildEmailApiOpenApiUrl,
  buildEmailApiPythonSnippet,
  buildEmailApiSuppressionsCurlSnippet,
  buildEmailApiSuppressionsPythonSnippet,
  buildEmailApiSuppressionsTypeScriptSnippet,
  buildEmailApiTypeScriptSnippet,
  buildPlaygroundSendPayload,
  buildWebhookHmacPythonSnippet,
  buildWebhookHmacVerifySnippet,
  buildWebhookHmacWebCryptoSnippet,
  extractPlaygroundVariables,
  resolveEmailApiOrigin,
  validateEmailApiBaseUrl,
  type BaseUrlValidationReason,
  type EmailApiSnippetLanguage,
  type EmailApiSnippetWorkflow,
  type WebhookVerifySnippetRuntime,
} from '../lib/email-api-snippets.ts';
import { apiFetch } from '../lib/http-fetch.ts';
import {
  buildSampleEmailWebhookPayload,
  computeEmailWebhookHmacHex,
  verifyEmailWebhookClientSide,
  type VerifyEmailWebhookResult,
  type WebhookVerificationErrorCode,
} from '../lib/email-webhook-verify.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

type PreviewTab = 'formatted' | 'text' | 'html';

const LOCAL_SAMPLE_SECRET = 'demo-local-test-secret-only';

const FROM_LOCAL_PART_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DELIVERY_STATUS_VARIANT: Record<EmailWebhookDeliveryStatus, 'outline' | 'secondary' | 'destructive'> = {
  queued: 'outline',
  sent: 'secondary',
  failed: 'destructive',
  dropped: 'outline',
};

export interface EmailApiPlaygroundCardProps {
  orgSlug?: string | undefined;
  apiOrigin?: string | undefined;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isPublishedApiTemplate(tpl: EmailTemplateSummary): boolean {
  return (
    tpl.kind === 'transactional' &&
    tpl.apiSlug !== null &&
    tpl.publishedVersion !== null &&
    tpl.archivedAt === null
  );
}

function isSafeHttpsImageUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

function renderSafePreviewBlock(block: EmailBlock, key: string, blockRemoteImages: boolean, imageBlockedLabel: string) {
  switch (block.type) {
    case 'heading': {
      const sizeClass =
        block.level === 1 ? 'text-lg font-bold' : block.level === 2 ? 'text-base font-semibold' : 'text-sm font-semibold';
      return (
        <p key={key} className={`${sizeClass} break-words text-foreground`}>
          {block.text}
        </p>
      );
    }
    case 'text':
      return (
        <p
          key={key}
          className={`whitespace-pre-line break-words text-xs leading-relaxed ${
            block.tone === 'muted' ? 'text-muted-foreground' : 'text-foreground'
          }`}
        >
          {block.text}
        </p>
      );
    case 'button':
      return (
        <div key={key} className="space-y-1 py-1">
          <span className="inline-flex min-h-10 items-center rounded-md bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground">
            {block.label}
          </span>
          <p className="truncate font-mono text-xs text-muted-foreground">{block.url}</p>
        </div>
      );
    case 'image': {
      if (blockRemoteImages || !isSafeHttpsImageUrl(block.url)) {
        return (
          <div
            key={key}
            className="rounded-md border border-dashed border-border bg-muted/40 px-3 py-3 text-center text-xs text-muted-foreground"
            data-testid="email-api-playground-image-blocked"
          >
            {imageBlockedLabel}
          </div>
        );
      }
      return (
        <div key={key} className="rounded-md border border-border bg-muted/20 p-2 text-center">
          <p className="text-xs font-medium text-foreground">{block.alt || 'Image'}</p>
          <p className="truncate font-mono text-xs text-muted-foreground">{block.url}</p>
        </div>
      );
    }
    case 'divider':
      return <hr key={key} className="border-t border-border" />;
    case 'columns':
      return (
        <div key={key} className={`grid gap-2.5 rounded-md border border-border bg-muted/30 p-3 ${block.columns.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
          {block.columns.map((col, idx) => (
            <div key={`${key}-col-${idx}`} className="space-y-1">
              {col.heading && <p className="text-xs font-semibold text-foreground">{col.heading}</p>}
              <p className="whitespace-pre-line break-words text-xs text-muted-foreground">{col.text}</p>
            </div>
          ))}
        </div>
      );
    case 'promo':
      return (
        <div key={key} className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3">
          {block.badge && <Badge variant="outline">{block.badge}</Badge>}
          <p className="text-sm font-semibold text-foreground">{block.title}</p>
          <p className="whitespace-pre-line break-words text-xs text-muted-foreground">{block.body}</p>
          {block.buttonLabel && (
            <span className="inline-flex min-h-9 items-center rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">
              {block.buttonLabel}
            </span>
          )}
        </div>
      );
    case 'footer':
      return (
        <p key={key} className="border-t border-border pt-2 text-xs text-muted-foreground">
          {block.text}
        </p>
      );
  }
}

export function EmailApiPlaygroundCard({ orgSlug, apiOrigin }: EmailApiPlaygroundCardProps) {
  const t = useTranslations('email.apiPlayground');
  const { dateTime } = useFormat();

  const baseId = useId();
  const templateSelectId = `${baseId}-template`;
  const subjectInputId = `${baseId}-subject`;
  const preheaderInputId = `${baseId}-preheader`;
  const localeSelectId = `${baseId}-locale`;
  const textInputId = `${baseId}-text`;
  const fromLocalPartId = `${baseId}-from-local`;
  const fromNameId = `${baseId}-from-name`;
  const replyToId = `${baseId}-reply-to`;
  const sendAtId = `${baseId}-send-at`;
  const tagNameId = `${baseId}-tag-name`;
  const tagValueId = `${baseId}-tag-value`;
  const targetBaseUrlId = `${baseId}-target-base-url`;
  const targetBaseUrlHintId = `${baseId}-target-base-url-hint`;
  const targetBaseUrlErrorId = `${baseId}-target-base-url-error`;
  const webhookSelectId = `${baseId}-webhook-endpoint`;
  const verifierPayloadId = `${baseId}-verifier-payload`;
  const verifierTimestampId = `${baseId}-verifier-timestamp`;
  const verifierSignatureId = `${baseId}-verifier-signature`;
  const verifierSecretId = `${baseId}-verifier-secret`;

  const defaultOrigin = useMemo(() => resolveEmailApiOrigin(apiOrigin), [apiOrigin]);

  const [mode, setMode] = useState<EmailApiPlaygroundMode>('template');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [variableValues, setVariableValues] = useState<Record<string, string>>({});
  const [subject, setSubject] = useState('');
  const [preheader, setPreheader] = useState('');
  const [locale, setLocale] = useState<EmailTemplateLocale>('vi');
  const [textBody, setTextBody] = useState('');
  const [fromLocalPart, setFromLocalPart] = useState('');
  const [fromName, setFromName] = useState('');
  const [replyTo, setReplyTo] = useState('');
  const [sendAtInput, setSendAtInput] = useState('');
  const [tags, setTags] = useState<EmailApiTag[]>([]);
  const [tagNameDraft, setTagNameDraft] = useState('');
  const [tagValueDraft, setTagValueDraft] = useState('');
  const [tagError, setTagError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [previewRequest, setPreviewRequest] = useState<EmailApiPlaygroundPreviewInput | null>(null);
  const [previewTab, setPreviewTab] = useState<PreviewTab>('formatted');
  const [targetBaseUrlInput, setTargetBaseUrlInput] = useState<string>(defaultOrigin);
  const [lastValidOrigin, setLastValidOrigin] = useState<string>(defaultOrigin);
  const [snippetWorkflow, setSnippetWorkflow] = useState<EmailApiSnippetWorkflow>('send');
  const [snippetLanguage, setSnippetLanguage] = useState<EmailApiSnippetLanguage>('curl');
  const [hmacRuntime, setHmacRuntime] = useState<WebhookVerifySnippetRuntime>('node');
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);
  const [downloadingOpenApi, setDownloadingOpenApi] = useState(false);

  const [selectedWebhookId, setSelectedWebhookId] = useState<string>('');
  const [pingStepUpOpen, setPingStepUpOpen] = useState(false);

  const [verifierPayload, setVerifierPayload] = useState('');
  const [verifierTimestamp, setVerifierTimestamp] = useState('');
  const [verifierSignature, setVerifierSignature] = useState('');
  const [verifierSecret, setVerifierSecret] = useState('');
  const [verifierShowSecret, setVerifierShowSecret] = useState(false);
  const [verifierBusy, setVerifierBusy] = useState(false);
  const [verifierResult, setVerifierResult] = useState<VerifyEmailWebhookResult | null>(null);

  const templatesQuery = useQuery(orpc.email.templates.queryOptions());
  const domainsQuery = useQuery(orpc.email.domains.queryOptions());
  const webhooksQuery = useQuery(orpc.email.webhooks.list.queryOptions({ input: {} }));

  const publishedTemplates = useMemo(() => {
    const items = templatesQuery.data?.templates ?? [];
    return items
      .filter(isPublishedApiTemplate)
      .sort((a, b) => (a.apiSlug ?? '').localeCompare(b.apiSlug ?? '') || a.locale.localeCompare(b.locale));
  }, [templatesQuery.data?.templates]);

  const activeTemplate = useMemo(() => {
    if (publishedTemplates.length === 0) return null;
    return publishedTemplates.find((item) => item.id === selectedTemplateId) ?? publishedTemplates[0] ?? null;
  }, [publishedTemplates, selectedTemplateId]);

  const activeTemplateDetailQuery = useQuery({
    ...orpc.email.template.queryOptions({
      input: { id: activeTemplate?.id ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: Boolean(activeTemplate),
  });

  const publishedTemplateSnapshot = useMemo(() => {
    if (!activeTemplate || activeTemplate.publishedVersion === null) return null;
    const versions = activeTemplateDetailQuery.data?.versions ?? [];
    return versions.find((v) => v.version === activeTemplate.publishedVersion) ?? null;
  }, [activeTemplate, activeTemplateDetailQuery.data?.versions]);

  const domains = domainsQuery.data?.domains ?? [];
  const verifiedDomains = useMemo(
    () =>
      domains
        .filter((d) => d.status === 'verified')
        .sort((a, b) => {
          if (a.verifiedAt !== b.verifiedAt) {
            if (a.verifiedAt === null) return 1;
            if (b.verifiedAt === null) return -1;
            return b.verifiedAt.localeCompare(a.verifiedAt);
          }
          if (a.createdAt !== b.createdAt) {
            return a.createdAt.localeCompare(b.createdAt);
          }
          return a.domain.localeCompare(b.domain);
        }),
    [domains],
  );
  const defaultVerifiedDomain = verifiedDomains[0] ?? null;

  const webhookEndpoints = webhooksQuery.data?.items ?? [];
  const brokerAvailable = webhooksQuery.data?.brokerAvailable ?? true;
  const activeWebhook = useMemo(() => {
    if (webhookEndpoints.length === 0) return null;
    return webhookEndpoints.find((item) => item.id === selectedWebhookId) ?? webhookEndpoints[0] ?? null;
  }, [webhookEndpoints, selectedWebhookId]);

  const deliveriesQuery = useQuery({
    ...orpc.email.webhooks.deliveries.queryOptions({
      input: {
        ...(activeWebhook ? { endpointId: activeWebhook.id } : {}),
        limit: 10,
      },
    }),
    enabled: Boolean(activeWebhook),
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => item.status === 'queued') ? 10_000 : false,
  });

  const previewQuery = useQuery({
    ...orpc.email.apiPlaygroundPreview.queryOptions({
      input: previewRequest ?? { mode: 'inline', subject: '', text: '' },
    }),
    enabled: previewRequest !== null,
  });

  const previewData = previewQuery.data ?? null;

  const templateVariables = useMemo(() => {
    if (!activeTemplate) return [];
    if (previewData && previewData.mode === 'template' && previewData.templateId === activeTemplate.id) {
      return previewData.variables;
    }
    if (publishedTemplateSnapshot) {
      return extractPlaygroundVariables(publishedTemplateSnapshot);
    }
    return extractPlaygroundVariables(activeTemplate);
  }, [activeTemplate, previewData, publishedTemplateSnapshot]);

  const testSendMutation = useMutation(
    orpc.email.apiPlaygroundTestSend.mutationOptions({
      onSuccess: (result) => {
        toast(
          result.suppressed
            ? t('testSendSuppressedToast', { email: result.toAddress })
            : t('testSendQueuedToast', { email: result.toAddress }),
        );
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const pingMutation = useMutation(
    orpc.email.webhooks.ping.mutationOptions({
      onSuccess: async () => {
        setPingStepUpOpen(false);
        toast(t('webhookPingQueuedToast'));
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.email.webhooks.list.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.email.webhooks.deliveries.key() }),
        ]);
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setPingStepUpOpen(true);
        } else {
          toast(errorMessage(err), 'error');
        }
      },
    }),
  );

  const baseUrlValidation = useMemo(() => validateEmailApiBaseUrl(targetBaseUrlInput), [targetBaseUrlInput]);
  const resolvedOrigin = baseUrlValidation.ok ? baseUrlValidation.origin : lastValidOrigin;

  const baseUrlErrorText = useMemo(() => {
    if (baseUrlValidation.ok) return null;
    const reason: BaseUrlValidationReason = baseUrlValidation.reason;
    switch (reason) {
      case 'empty':
        return t('targetBaseUrlErrorEmpty');
      case 'invalid_url':
        return t('targetBaseUrlErrorInvalid');
      case 'insecure_protocol':
        return t('targetBaseUrlErrorInsecure');
      case 'credentials_forbidden':
        return t('targetBaseUrlErrorCredentials');
      case 'path_not_allowed':
        return t('targetBaseUrlErrorPath');
    }
  }, [baseUrlValidation, t]);

  const handleTargetBaseUrlChange = (nextValue: string) => {
    setTargetBaseUrlInput(nextValue);
    const checked = validateEmailApiBaseUrl(nextValue);
    if (checked.ok) {
      setLastValidOrigin(checked.origin);
    }
  };

  const handleResetBaseUrl = () => {
    setTargetBaseUrlInput(defaultOrigin);
    setLastValidOrigin(defaultOrigin);
  };

  const currentVariables = useMemo(() => {
    const out: Record<string, string> = {};
    for (const key of templateVariables) {
      out[key] = variableValues[key] ?? '';
    }
    return out;
  }, [templateVariables, variableValues]);

  const buildPayloadOrError = (): { input: EmailApiPlaygroundPreviewInput } | { error: string } => {
    const trimmedLocalPart = fromLocalPart.trim().toLowerCase();
    if (trimmedLocalPart && !FROM_LOCAL_PART_RE.test(trimmedLocalPart)) {
      return { error: t('validationInvalidFromLocalPart') };
    }
    const trimmedReplyTo = replyTo.trim();
    if (trimmedReplyTo && !SIMPLE_EMAIL_RE.test(trimmedReplyTo)) {
      return { error: t('validationInvalidReplyTo') };
    }
    const trimmedFromName = fromName.trim();

    if (mode === 'template') {
      if (!activeTemplate) {
        return { error: t('validationSelectTemplate') };
      }
      return {
        input: {
          mode: 'template',
          templateId: activeTemplate.id,
          ...(Object.keys(currentVariables).length > 0 ? { variables: currentVariables } : {}),
          ...(trimmedLocalPart ? { fromLocalPart: trimmedLocalPart } : {}),
          ...(trimmedFromName ? { fromName: trimmedFromName } : {}),
          ...(trimmedReplyTo ? { replyTo: trimmedReplyTo } : {}),
        },
      };
    }

    const trimmedSubject = subject.trim();
    const trimmedText = textBody.trim();
    if (!trimmedSubject) {
      return { error: t('validationSubjectRequired') };
    }
    if (!trimmedText) {
      return { error: t('validationTextRequired') };
    }
    const trimmedPreheader = preheader.trim();
    return {
      input: {
        mode: 'inline',
        subject: trimmedSubject,
        ...(trimmedPreheader ? { preheader: trimmedPreheader } : {}),
        locale,
        text: trimmedText,
        ...(trimmedLocalPart ? { fromLocalPart: trimmedLocalPart } : {}),
        ...(trimmedFromName ? { fromName: trimmedFromName } : {}),
        ...(trimmedReplyTo ? { replyTo: trimmedReplyTo } : {}),
      },
    };
  };

  const handlePreview = () => {
    const built = buildPayloadOrError();
    if ('error' in built) {
      setValidationError(built.error);
      return;
    }
    setValidationError(null);
    if (previewRequest && JSON.stringify(previewRequest) === JSON.stringify(built.input)) {
      void previewQuery.refetch();
    } else {
      setPreviewRequest(built.input);
    }
  };

  const handleTestSend = () => {
    const built = buildPayloadOrError();
    if ('error' in built) {
      setValidationError(built.error);
      return;
    }
    setValidationError(null);
    testSendMutation.mutate({
      ...built.input,
      idempotencyKey: generateIdempotencyKey(),
    });
  };

  const handleCopyText = async (content: string, label: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(t('copyFailedToast'), 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      setCopiedNotice(label);
      toast(t('copiedToast'));
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleWebhookStepUpVerified = () => {
    setPingStepUpOpen(false);
    if (pingMutation.variables) {
      pingMutation.mutate(pingMutation.variables);
    }
  };

  const handleWebhookStepUpCancel = () => {
    setPingStepUpOpen(false);
    pingMutation.reset();
  };

  const handleAddTag = () => {
    const name = tagNameDraft.trim();
    const value = tagValueDraft.trim();
    if (tags.length >= EMAIL_API_MAX_TAGS) {
      setTagError(t('tagMaxError', { max: String(EMAIL_API_MAX_TAGS) }));
      return;
    }
    if (!EMAIL_API_TAG_NAME_RE.test(name) || !EMAIL_API_TAG_VALUE_RE.test(value)) {
      setTagError(t('tagInvalidError'));
      return;
    }
    if (tags.some((item) => item.name === name)) {
      setTagError(t('tagDuplicateError'));
      return;
    }
    setTags((prev) => [...prev, { name, value }]);
    setTagNameDraft('');
    setTagValueDraft('');
    setTagError(null);
  };

  const handleRemoveTag = (name: string) => {
    setTags((prev) => prev.filter((item) => item.name !== name));
    setTagError(null);
  };

  const snippetSendAt = useMemo(() => {
    const trimmed = sendAtInput.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }, [sendAtInput]);

  const snippetPayload = useMemo(
    () =>
      buildPlaygroundSendPayload({
        mode,
        to: previewQuery.data?.callerEmail ?? 'recipient@example.com',
        templateSlug: activeTemplate?.apiSlug ?? undefined,
        templateId: activeTemplate?.id,
        variables: currentVariables,
        subject,
        preheader,
        locale,
        text: textBody,
        fromLocalPart,
        fromName,
        replyTo,
        sendAt: snippetSendAt,
        tags,
      }),
    [
      mode,
      previewQuery.data?.callerEmail,
      activeTemplate,
      currentVariables,
      subject,
      preheader,
      locale,
      textBody,
      fromLocalPart,
      fromName,
      replyTo,
      snippetSendAt,
      tags,
    ],
  );

  const canDownloadActiveOpenApi = resolvedOrigin === defaultOrigin;

  const handleDownloadOpenApi = async () => {
    if (!canDownloadActiveOpenApi) return;
    setDownloadingOpenApi(true);
    try {
      const response = await apiFetch('/api/email/openapi.json', orgSlug !== undefined ? { orgSlug } : {});
      const spec = await response.json();
      const jsonText = `${JSON.stringify(spec, null, 2)}\n`;
      if (typeof document !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
        const objectUrl = URL.createObjectURL(blob);
        try {
          const anchor = document.createElement('a');
          anchor.href = objectUrl;
          anchor.download = 'ludy-email-api-v1.openapi.json';
          document.body.appendChild(anchor);
          if (typeof anchor.click === 'function') {
            anchor.click();
          }
          if (typeof anchor.remove === 'function') {
            anchor.remove();
          } else if (anchor.parentNode) {
            anchor.parentNode.removeChild(anchor);
          }
        } finally {
          setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        }
        toast(t('openApiDownloadedToast'));
      } else {
        await handleCopyText(jsonText, 'openapi');
      }
    } catch (err) {
      toast(errorMessage(err) || t('openApiDownloadFailedToast'), 'error');
    } finally {
      setDownloadingOpenApi(false);
    }
  };

  const openApiUrl = useMemo(() => buildEmailApiOpenApiUrl(resolvedOrigin), [resolvedOrigin]);

  const activeSnippet = useMemo(() => {
    if (snippetWorkflow === 'send') {
      if (snippetLanguage === 'curl') return buildEmailApiCurlSnippet({ origin: resolvedOrigin, payload: snippetPayload });
      if (snippetLanguage === 'typescript') return buildEmailApiTypeScriptSnippet({ origin: resolvedOrigin, payload: snippetPayload });
      return buildEmailApiPythonSnippet({ origin: resolvedOrigin, payload: snippetPayload });
    }
    if (snippetWorkflow === 'batch') {
      if (snippetLanguage === 'curl') return buildEmailApiBatchCurlSnippet({ origin: resolvedOrigin, payload: snippetPayload });
      if (snippetLanguage === 'typescript') return buildEmailApiBatchTypeScriptSnippet({ origin: resolvedOrigin, payload: snippetPayload });
      return buildEmailApiBatchPythonSnippet({ origin: resolvedOrigin, payload: snippetPayload });
    }
    if (snippetWorkflow === 'status') {
      if (snippetLanguage === 'curl') return buildEmailApiMessageStatusCurlSnippet(resolvedOrigin);
      if (snippetLanguage === 'typescript') return buildEmailApiMessageStatusTypeScriptSnippet(resolvedOrigin);
      return buildEmailApiMessageStatusPythonSnippet(resolvedOrigin);
    }
    if (snippetWorkflow === 'discovery') {
      if (snippetLanguage === 'curl') return buildEmailApiDiscoveryCurlSnippet(resolvedOrigin);
      if (snippetLanguage === 'typescript') return buildEmailApiDiscoveryTypeScriptSnippet(resolvedOrigin);
      return buildEmailApiDiscoveryPythonSnippet(resolvedOrigin);
    }
    if (snippetWorkflow === 'suppressions') {
      if (snippetLanguage === 'curl') return buildEmailApiSuppressionsCurlSnippet(resolvedOrigin);
      if (snippetLanguage === 'typescript') return buildEmailApiSuppressionsTypeScriptSnippet(resolvedOrigin);
      return buildEmailApiSuppressionsPythonSnippet(resolvedOrigin);
    }
    if (snippetLanguage === 'curl') return buildEmailApiContactsCurlSnippet(resolvedOrigin);
    if (snippetLanguage === 'typescript') return buildEmailApiContactsTypeScriptSnippet(resolvedOrigin);
    return buildEmailApiContactsPythonSnippet(resolvedOrigin);
  }, [snippetWorkflow, snippetLanguage, resolvedOrigin, snippetPayload]);

  const webhookVerifySnippet = useMemo(() => {
    if (hmacRuntime === 'node') return buildWebhookHmacVerifySnippet(resolvedOrigin);
    if (hmacRuntime === 'webcrypto') return buildWebhookHmacWebCryptoSnippet(resolvedOrigin);
    return buildWebhookHmacPythonSnippet(resolvedOrigin);
  }, [hmacRuntime, resolvedOrigin]);

  const handleVerifyWebhook = async () => {
    setVerifierBusy(true);
    try {
      const result = await verifyEmailWebhookClientSide({
        rawBody: verifierPayload,
        timestamp: verifierTimestamp,
        signatureHeader: verifierSignature,
        secret: verifierSecret,
      });
      setVerifierResult(result);
    } finally {
      setVerifierBusy(false);
    }
  };

  const handleLoadSampleWebhook = async () => {
    setVerifierBusy(true);
    try {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const ts = String(nowSeconds);
      const sampleBody = buildSampleEmailWebhookPayload(nowSeconds);
      const sampleSecret = LOCAL_SAMPLE_SECRET;
      let digest: string;
      try {
        digest = await computeEmailWebhookHmacHex(sampleSecret, ts, sampleBody);
      } catch {
        setVerifierPayload(sampleBody);
        setVerifierTimestamp(ts);
        setVerifierSecret(sampleSecret);
        setVerifierSignature('');
        setVerifierResult({
          valid: false,
          signatureMatch: false,
          timestampValid: true,
          status: 'invalid_input',
          matchedIndex: null,
          candidateCount: 0,
          skewSeconds: 0,
          toleranceSeconds: 300,
          expectedHex: null,
          errorCode: 'WEB_CRYPTO_UNAVAILABLE',
        });
        return;
      }
      const signatureHeader = `v1=${digest}`;
      setVerifierPayload(sampleBody);
      setVerifierTimestamp(ts);
      setVerifierSignature(signatureHeader);
      setVerifierSecret(sampleSecret);
      const result = await verifyEmailWebhookClientSide({
        rawBody: sampleBody,
        timestamp: ts,
        signatureHeader,
        secret: sampleSecret,
        nowSeconds,
      });
      setVerifierResult(result);
    } finally {
      setVerifierBusy(false);
    }
  };

  const handleClearVerifier = () => {
    setVerifierPayload('');
    setVerifierTimestamp('');
    setVerifierSignature('');
    setVerifierSecret('');
    setVerifierResult(null);
  };

  const verifierErrorMessage = (code: WebhookVerificationErrorCode): string => {
    switch (code) {
      case 'MISSING_SECRET':
        return t('verifierErrorMissingSecret');
      case 'MISSING_TIMESTAMP':
        return t('verifierErrorMissingTimestamp');
      case 'INVALID_TIMESTAMP':
        return t('verifierErrorInvalidTimestamp');
      case 'MISSING_SIGNATURE':
        return t('verifierErrorMissingSignature');
      case 'NO_V1_SIGNATURES':
        return t('verifierErrorNoV1');
      case 'WEB_CRYPTO_UNAVAILABLE':
        return t('verifierErrorCryptoUnavailable');
    }
  };

  const deliveries = deliveriesQuery.data?.items ?? [];
  let blockingPreviewError = false;
  if (previewData?.hasBlockingErrors && previewRequest) {
    const built = buildPayloadOrError();
    blockingPreviewError = 'error' in built || JSON.stringify(built.input) === JSON.stringify(previewRequest);
  }
  const canSubmitBuilder = mode === 'inline' || activeTemplate !== null;

  return (
    <div className="space-y-4" data-testid="email-api-playground-section">
      <Card padding="md" className="space-y-4" data-testid="email-api-playground-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
              <Badge variant={defaultVerifiedDomain ? 'secondary' : 'outline'} data-testid="email-api-playground-domain-badge">
                {defaultVerifiedDomain
                  ? t('verifiedDomainBadge', { domain: defaultVerifiedDomain.domain })
                  : t('noVerifiedDomainBadge')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>
          {orgSlug && (
            <a
              href={`/${encodeURIComponent(orgSlug)}/settings/connections#org-api-keys`}
              className="inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-medium text-link underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              data-testid="email-api-playground-keys-link"
            >
              {t('manageKeysLink')}
            </a>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('modeGroupLabel')}>
          <Button
            type="button"
            variant={mode === 'template' ? 'default' : 'outline'}
            className={TOUCH_BUTTON}
            aria-pressed={mode === 'template'}
            data-testid="email-api-playground-mode-template"
            onClick={() => {
              setMode('template');
              setValidationError(null);
            }}
          >
            {t('modeTemplate')}
          </Button>
          <Button
            type="button"
            variant={mode === 'inline' ? 'default' : 'outline'}
            className={TOUCH_BUTTON}
            aria-pressed={mode === 'inline'}
            data-testid="email-api-playground-mode-inline"
            onClick={() => {
              setMode('inline');
              setValidationError(null);
            }}
          >
            {t('modeInline')}
          </Button>
        </div>

        {templatesQuery.error && <ErrorText>{errorMessage(templatesQuery.error)}</ErrorText>}
        {domainsQuery.error && <ErrorText>{errorMessage(domainsQuery.error)}</ErrorText>}

        {mode === 'template' ? (
          publishedTemplates.length === 0 ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4" data-testid="email-api-playground-empty-templates">
              <Empty title={t('noTemplatesTitle')} hint={t('noTemplatesHint')} />
              <Button
                type="button"
                variant="outline"
                className={TOUCH_BUTTON}
                data-testid="email-api-playground-switch-inline"
                onClick={() => setMode('inline')}
              >
                {t('switchToInlineButton')}
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1">
                <label htmlFor={templateSelectId} className="block text-xs font-medium text-foreground">
                  {t('templateSelectLabel')}
                </label>
                <NativeSelect
                  id={templateSelectId}
                  className="min-h-11 w-full sm:max-w-lg"
                  data-testid="email-api-playground-template-select"
                  value={activeTemplate?.id ?? ''}
                  onChange={(e) => {
                    setSelectedTemplateId(e.target.value);
                    setValidationError(null);
                  }}
                >
                  {publishedTemplates.map((tpl) => (
                    <NativeSelectOption key={tpl.id} value={tpl.id}>
                      {`${tpl.apiSlug} (${tpl.name}, v${tpl.publishedVersion}, ${tpl.locale.toUpperCase()})`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              {templateVariables.length > 0 && (
                <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3" data-testid="email-api-playground-variables">
                  <p className="text-xs font-medium text-foreground">{t('variablesHeading')}</p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {templateVariables.map((varName) => {
                      const varId = `${baseId}-var-${varName}`;
                      return (
                        <div key={varName} className="space-y-1">
                          <label htmlFor={varId} className="block font-mono text-xs text-foreground">
                            {`{{${varName}}}`}
                          </label>
                          <Input
                            id={varId}
                            type="text"
                            className="min-h-11"
                            data-testid={`email-api-playground-var-${varName}`}
                            placeholder={t('variablePlaceholder', { name: varName })}
                            value={variableValues[varName] ?? ''}
                            onChange={(e) =>
                              setVariableValues((prev) => ({
                                ...prev,
                                [varName]: e.target.value,
                              }))
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )
        ) : (
          <div className="space-y-3" data-testid="email-api-playground-inline-fields">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor={subjectInputId} className="block text-xs font-medium text-foreground">
                  {t('subjectLabel')}
                </label>
                <Input
                  id={subjectInputId}
                  type="text"
                  className="min-h-11"
                  data-testid="email-api-playground-subject"
                  placeholder={t('subjectPlaceholder')}
                  value={subject}
                  onChange={(e) => {
                    setSubject(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor={localeSelectId} className="block text-xs font-medium text-foreground">
                  {t('localeLabel')}
                </label>
                <NativeSelect
                  id={localeSelectId}
                  className="min-h-11 w-full"
                  data-testid="email-api-playground-locale"
                  value={locale}
                  onChange={(e) => setLocale(e.target.value as EmailTemplateLocale)}
                >
                  {EMAIL_TEMPLATE_LOCALES.map((loc) => (
                    <NativeSelectOption key={loc} value={loc}>
                      {loc.toUpperCase()}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor={preheaderInputId} className="block text-xs font-medium text-foreground">
                {t('preheaderLabel')}
              </label>
              <Input
                id={preheaderInputId}
                type="text"
                className="min-h-11"
                data-testid="email-api-playground-preheader"
                placeholder={t('preheaderPlaceholder')}
                value={preheader}
                onChange={(e) => setPreheader(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor={textInputId} className="block text-xs font-medium text-foreground">
                {t('textLabel')}
              </label>
              <Textarea
                id={textInputId}
                rows={4}
                className="min-h-24"
                data-testid="email-api-playground-text"
                placeholder={t('textPlaceholder')}
                value={textBody}
                onChange={(e) => {
                  setTextBody(e.target.value);
                  if (validationError) setValidationError(null);
                }}
              />
            </div>
          </div>
        )}

        <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor={fromLocalPartId} className="block text-xs font-medium text-foreground">
              {t('fromLocalPartLabel')}
            </label>
            <Input
              id={fromLocalPartId}
              type="text"
              className="min-h-11"
              data-testid="email-api-playground-from-local"
              placeholder={t('fromLocalPartPlaceholder')}
              value={fromLocalPart}
              onChange={(e) => {
                setFromLocalPart(e.target.value);
                if (validationError) setValidationError(null);
              }}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={fromNameId} className="block text-xs font-medium text-foreground">
              {t('fromNameLabel')}
            </label>
            <Input
              id={fromNameId}
              type="text"
              className="min-h-11"
              data-testid="email-api-playground-from-name"
              placeholder={t('fromNamePlaceholder')}
              value={fromName}
              onChange={(e) => setFromName(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={replyToId} className="block text-xs font-medium text-foreground">
              {t('replyToLabel')}
            </label>
            <Input
              id={replyToId}
              type="email"
              className="min-h-11"
              data-testid="email-api-playground-reply-to"
              placeholder={t('replyToPlaceholder')}
              value={replyTo}
              onChange={(e) => {
                setReplyTo(e.target.value);
                if (validationError) setValidationError(null);
              }}
            />
          </div>
        </div>

        <div className="space-y-3 border-t border-border pt-3" data-testid="email-api-playground-v13-options">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={sendAtId} className="block text-xs font-medium text-foreground">
                {t('sendAtLabel')}
              </label>
              <Input
                id={sendAtId}
                type="datetime-local"
                className="min-h-11 font-mono text-xs"
                aria-describedby={`${sendAtId}-hint`}
                data-testid="email-api-playground-send-at"
                value={sendAtInput}
                onChange={(e) => setSendAtInput(e.target.value)}
              />
              <p id={`${sendAtId}-hint`} className="text-xs text-muted-foreground">{t('sendAtHint')}</p>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">
                {t('tagsHeading', { count: String(tags.length), max: String(EMAIL_API_MAX_TAGS) })}
              </p>
              <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                <div className="space-y-1">
                  <label htmlFor={tagNameId} className="block text-xs text-muted-foreground">
                    {t('tagNameLabel')}
                  </label>
                  <Input
                    id={tagNameId}
                    type="text"
                    className="min-h-11 font-mono text-xs"
                    aria-invalid={Boolean(tagError)}
                    aria-describedby={tagError ? `${tagNameId}-error` : undefined}
                    data-testid="email-api-playground-tag-name"
                    placeholder={t('tagNamePlaceholder')}
                    value={tagNameDraft}
                    onChange={(e) => {
                      setTagNameDraft(e.target.value);
                      if (tagError) setTagError(null);
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor={tagValueId} className="block text-xs text-muted-foreground">
                    {t('tagValueLabel')}
                  </label>
                  <Input
                    id={tagValueId}
                    type="text"
                    className="min-h-11 font-mono text-xs"
                    aria-invalid={Boolean(tagError)}
                    aria-describedby={tagError ? `${tagNameId}-error` : undefined}
                    data-testid="email-api-playground-tag-value"
                    placeholder={t('tagValuePlaceholder')}
                    value={tagValueDraft}
                    onChange={(e) => {
                      setTagValueDraft(e.target.value);
                      if (tagError) setTagError(null);
                    }}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  data-testid="email-api-playground-tag-add"
                  disabled={tags.length >= EMAIL_API_MAX_TAGS}
                  onClick={handleAddTag}
                >
                  {t('tagAddButton')}
                </Button>
              </div>
              {tagError && <p id={`${tagNameId}-error`} className="text-xs text-destructive" role="alert">{tagError}</p>}
              {tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1" data-testid="email-api-playground-tags-list">
                  {tags.map((tag) => (
                    <span
                      key={tag.name}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/30 px-2 py-0.5 font-mono text-xs text-foreground"
                    >
                      {`${tag.name}=${tag.value}`}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 min-w-11 px-1.5 text-xs"
                        aria-label={t('tagRemoveAriaLabel', { name: tag.name })}
                        data-testid={`email-api-playground-tag-remove-${tag.name}`}
                        onClick={() => handleRemoveTag(tag.name)}
                      >
                        ×
                      </Button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {validationError && <ErrorText>{validationError}</ErrorText>}
        {previewQuery.error && <ErrorText>{errorMessage(previewQuery.error)}</ErrorText>}
        {testSendMutation.error && <ErrorText>{errorMessage(testSendMutation.error)}</ErrorText>}

        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            data-testid="email-api-playground-preview-btn"
            disabled={!canSubmitBuilder || previewQuery.isFetching}
            onClick={handlePreview}
          >
            {previewQuery.isFetching ? t('previewLoadingButton') : t('previewButton')}
          </Button>
          <Button
            type="button"
            className={TOUCH_BUTTON}
            data-testid="email-api-playground-test-send-btn"
            disabled={!canSubmitBuilder || testSendMutation.isPending || blockingPreviewError}
            onClick={handleTestSend}
          >
            {testSendMutation.isPending ? t('testSendLoadingButton') : t('testSendButton')}
          </Button>
          <p className="text-xs text-muted-foreground" data-testid="email-api-playground-safety-note">
            {t('testSendSafetyNote', { cap: String(EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP) })}
          </p>
        </div>

        {testSendMutation.data && (
          <Alert data-testid="email-api-playground-test-send-result">
            <AlertDescription role="status" className="text-xs">
              {testSendMutation.data.suppressed
                ? t('testSendSuppressedBanner', {
                    email: testSendMutation.data.toAddress,
                    messageId: testSendMutation.data.messageId,
                  })
                : t('testSendQueuedBanner', {
                    email: testSendMutation.data.toAddress,
                    from: testSendMutation.data.fromAddress,
                    messageId: testSendMutation.data.messageId,
                  })}
            </AlertDescription>
          </Alert>
        )}

        {previewData && (
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4" data-testid="email-api-playground-preview-result">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5 text-xs">
                <p className="font-medium text-foreground">
                  {t('previewSubjectLine', { subject: previewData.subject })}
                </p>
                <p className="text-muted-foreground">
                  {t('previewFromLine', { fromName: previewData.fromName, fromAddress: previewData.fromAddress })}
                </p>
                {previewData.callerEmail && (
                  <p className="text-muted-foreground">
                    {t('previewSelfRecipientLine', { email: previewData.callerEmail })}
                  </p>
                )}
              </div>
              <Badge
                variant={previewData.hasBlockingErrors ? 'destructive' : 'secondary'}
                data-testid="email-api-playground-lint-badge"
              >
                {previewData.lintIssues.length === 0
                  ? t('lintPassedBadge')
                  : t('lintIssuesCountBadge', { count: String(previewData.lintIssues.length) })}
              </Badge>
            </div>

            {previewData.requireVerifiedDomain && !previewData.verifiedDomain && (
              <Alert data-testid="email-api-playground-domain-required-alert">
                <AlertDescription className="text-xs">{t('verifiedDomainRequiredNotice')}</AlertDescription>
              </Alert>
            )}

            {previewData.blockRemoteImages && (
              <Alert data-testid="email-api-playground-remote-images-blocked">
                <AlertDescription className="text-xs">{t('remoteImagesBlockedNotice')}</AlertDescription>
              </Alert>
            )}

            {previewData.lintIssues.length > 0 && (
              <ul className="space-y-1.5 text-xs" data-testid="email-api-playground-lint-list">
                {previewData.lintIssues.map((issue, idx) => (
                  <li
                    key={`${issue.code}-${issue.path}-${idx}`}
                    className="flex flex-wrap items-center gap-2 rounded border border-border bg-background px-2.5 py-1.5"
                  >
                    <Badge variant={issue.severity === 'error' ? 'destructive' : 'outline'}>
                      {issue.code}
                    </Badge>
                    <span className="font-mono text-muted-foreground">{issue.path}</span>
                    <span className="text-foreground">{issue.detail}</span>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('previewViewGroupLabel')}>
              <Button
                type="button"
                size="sm"
                variant={previewTab === 'formatted' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={previewTab === 'formatted'}
                data-testid="email-api-playground-preview-tab-formatted"
                onClick={() => setPreviewTab('formatted')}
              >
                {t('previewFormattedTab')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={previewTab === 'text' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={previewTab === 'text'}
                data-testid="email-api-playground-preview-tab-text"
                onClick={() => setPreviewTab('text')}
              >
                {t('previewTextTab')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={previewTab === 'html' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={previewTab === 'html'}
                data-testid="email-api-playground-preview-tab-html"
                onClick={() => setPreviewTab('html')}
              >
                {t('previewHtmlSourceTab')}
              </Button>
            </div>

            {previewTab === 'formatted' ? (
              <div
                className="space-y-2.5 rounded-md border border-border bg-background p-4"
                data-testid="email-api-playground-safe-preview"
              >
                {previewData.preheader && (
                  <p className="border-b border-border pb-2 text-xs text-muted-foreground">
                    {previewData.preheader}
                  </p>
                )}
                {previewData.renderedBlocks.map((block, idx) =>
                  renderSafePreviewBlock(
                    block,
                    `pv-${idx}`,
                    previewData.blockRemoteImages,
                    t('previewImageBlocked'),
                  ),
                )}
              </div>
            ) : previewTab === 'text' ? (
              <pre
                className="max-h-72 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs whitespace-pre-wrap text-foreground"
                data-testid="email-api-playground-text-preview"
              >
                {previewData.text}
              </pre>
            ) : (
              <pre
                className="max-h-72 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs whitespace-pre-wrap text-foreground"
                data-testid="email-api-playground-html-source"
              >
                {previewData.html}
              </pre>
            )}
          </div>
        )}

        <div className="space-y-3 border-t border-border pt-3" data-testid="email-api-playground-snippets">
          <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-60 flex-1 space-y-1">
                <label htmlFor={targetBaseUrlId} className="block text-xs font-medium text-foreground">
                  {t('targetBaseUrlLabel')}
                </label>
                <Input
                  id={targetBaseUrlId}
                  type="url"
                  spellCheck={false}
                  className="min-h-11 font-mono text-xs"
                  data-testid="email-api-playground-base-url"
                  placeholder={t('targetBaseUrlPlaceholder')}
                  value={targetBaseUrlInput}
                  aria-invalid={!baseUrlValidation.ok}
                  aria-describedby={baseUrlErrorText ? targetBaseUrlErrorId : targetBaseUrlHintId}
                  onChange={(e) => handleTargetBaseUrlChange(e.target.value)}
                />
              </div>
              {targetBaseUrlInput.trim().replace(/\/+$/, '') !== defaultOrigin && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  data-testid="email-api-playground-base-url-reset"
                  onClick={handleResetBaseUrl}
                >
                  {t('targetBaseUrlResetButton')}
                </Button>
              )}
            </div>
            {baseUrlErrorText ? (
              <p
                id={targetBaseUrlErrorId}
                role="alert"
                className="text-xs font-medium text-destructive"
                data-testid="email-api-playground-base-url-error"
              >
                {baseUrlErrorText}
              </p>
            ) : (
              <p id={targetBaseUrlHintId} className="text-xs text-muted-foreground">
                {t('targetBaseUrlHint')}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
              <div className="min-w-0 space-y-1">
                <p className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{t('openApiLabel')}</span>{' '}
                  <code
                    className="break-all rounded bg-background px-1.5 py-0.5 font-mono text-xs text-foreground"
                    data-testid="email-api-playground-openapi-url"
                  >
                    {openApiUrl}
                  </code>
                </p>
                {canDownloadActiveOpenApi ? (
                  <p className="text-xs text-muted-foreground" data-testid="email-api-playground-openapi-session-hint">
                    {t('openApiSessionHint')}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground" data-testid="email-api-playground-openapi-custom-hint">
                    {t('openApiCustomOriginHint', { origin: defaultOrigin })}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  data-testid="email-api-playground-copy-openapi-url"
                  onClick={() => void handleCopyText(openApiUrl, 'openapi-url')}
                >
                  {t('openApiCopyUrlButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  data-testid="email-api-playground-download-openapi"
                  disabled={downloadingOpenApi || !canDownloadActiveOpenApi}
                  onClick={() => void handleDownloadOpenApi()}
                >
                  {downloadingOpenApi ? t('openApiDownloadingButton') : t('openApiDownloadButton')}
                </Button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('snippetWorkflowGroupLabel')}>
              <Button
                type="button"
                size="sm"
                variant={snippetWorkflow === 'send' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={snippetWorkflow === 'send'}
                data-testid="email-api-playground-workflow-send"
                onClick={() => setSnippetWorkflow('send')}
              >
                {t('snippetWorkflowSend')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={snippetWorkflow === 'batch' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={snippetWorkflow === 'batch'}
                data-testid="email-api-playground-workflow-batch"
                onClick={() => setSnippetWorkflow('batch')}
              >
                {t('snippetWorkflowBatch')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={snippetWorkflow === 'status' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={snippetWorkflow === 'status'}
                data-testid="email-api-playground-workflow-status"
                onClick={() => setSnippetWorkflow('status')}
              >
                {t('snippetWorkflowStatus')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={snippetWorkflow === 'discovery' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={snippetWorkflow === 'discovery'}
                data-testid="email-api-playground-snippet-discovery"
                onClick={() => setSnippetWorkflow('discovery')}
              >
                {t('snippetWorkflowDiscovery')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={snippetWorkflow === 'suppressions' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={snippetWorkflow === 'suppressions'}
                data-testid="email-api-playground-workflow-suppressions"
                onClick={() => setSnippetWorkflow('suppressions')}
              >
                {t('snippetWorkflowSuppressions')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={snippetWorkflow === 'contacts' ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={snippetWorkflow === 'contacts'}
                data-testid="email-api-playground-workflow-contacts"
                onClick={() => setSnippetWorkflow('contacts')}
              >
                {t('snippetWorkflowContacts')}
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('snippetLanguageGroupLabel')}>
                <Button
                  type="button"
                  size="sm"
                  variant={snippetLanguage === 'curl' ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  aria-pressed={snippetLanguage === 'curl'}
                  data-testid="email-api-playground-snippet-curl"
                  onClick={() => setSnippetLanguage('curl')}
                >
                  {t('snippetCurlTab')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={snippetLanguage === 'typescript' ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  aria-pressed={snippetLanguage === 'typescript'}
                  data-testid="email-api-playground-snippet-ts"
                  onClick={() => setSnippetLanguage('typescript')}
                >
                  {t('snippetTypeScriptTab')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={snippetLanguage === 'python' ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  aria-pressed={snippetLanguage === 'python'}
                  data-testid="email-api-playground-snippet-python"
                  onClick={() => setSnippetLanguage('python')}
                >
                  {t('snippetPythonTab')}
                </Button>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                data-testid="email-api-playground-copy-snippet"
                onClick={() => void handleCopyText(activeSnippet, `${snippetWorkflow}-${snippetLanguage}`)}
              >
                {t('copySnippetButton')}
              </Button>
            </div>
          </div>

          <pre
            className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs text-foreground"
            data-testid="email-api-playground-snippet-code"
          >
            {activeSnippet}
          </pre>
          <p className="text-xs text-muted-foreground">
            {t('snippetPlaceholderNote', { origin: resolvedOrigin })}
          </p>
        </div>
      </Card>

      <Card padding="md" className="space-y-4" data-testid="email-api-webhook-test-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-medium text-foreground">{t('webhookTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('webhookSubtitle')}</p>
          </div>
          {orgSlug && (
            <a
              href={`/${encodeURIComponent(orgSlug)}/settings/connections#email-webhooks`}
              className="inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-medium text-link underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              data-testid="email-api-webhook-settings-link"
            >
              {t('manageWebhooksLink')}
            </a>
          )}
        </div>

        {webhooksQuery.error && <ErrorText>{errorMessage(webhooksQuery.error)}</ErrorText>}
        {deliveriesQuery.error && <ErrorText>{errorMessage(deliveriesQuery.error)}</ErrorText>}

        {!brokerAvailable && (
          <Alert data-testid="email-api-webhook-broker-missing">
            <AlertDescription className="text-xs">{t('webhookBrokerMissing')}</AlertDescription>
          </Alert>
        )}

        {pingStepUpOpen && (
          <div data-testid="email-api-webhook-step-up">
            <StepUpPrompt
              action={t('webhookStepUpAction')}
              onVerified={handleWebhookStepUpVerified}
              onCancel={handleWebhookStepUpCancel}
            />
          </div>
        )}

        {webhookEndpoints.length === 0 ? (
          <Empty title={t('webhookEmptyTitle')} hint={t('webhookEmptyHint')} />
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-56 flex-1 space-y-1">
                <label htmlFor={webhookSelectId} className="block text-xs font-medium text-foreground">
                  {t('webhookSelectLabel')}
                </label>
                <NativeSelect
                  id={webhookSelectId}
                  className="min-h-11 w-full"
                  data-testid="email-api-webhook-select"
                  value={activeWebhook?.id ?? ''}
                  onChange={(e) => setSelectedWebhookId(e.target.value)}
                >
                  {webhookEndpoints.map((ep) => (
                    <NativeSelectOption key={ep.id} value={ep.id}>
                      {`${ep.url} (${ep.enabled ? t('webhookActiveLabel') : t('webhookDisabledLabel')})`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <Button
                type="button"
                variant="outline"
                className={TOUCH_BUTTON}
                data-testid="email-api-webhook-ping-btn"
                disabled={!brokerAvailable || !activeWebhook || !activeWebhook.enabled || pingMutation.isPending}
                onClick={() => {
                  if (activeWebhook) {
                    pingMutation.mutate({ endpointId: activeWebhook.id });
                  }
                }}
              >
                {pingMutation.isPending ? t('webhookPingLoadingButton') : t('webhookPingButton')}
              </Button>
            </div>

            {deliveries.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="email-api-webhook-deliveries-empty">
                {t('webhookNoDeliveries')}
              </p>
            ) : (
              <Table>
                <TableCaption className="sr-only">{t('webhookDeliveriesCaption')}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('webhookColEvent')}</TableHead>
                    <TableHead scope="col">{t('webhookColStatus')}</TableHead>
                    <TableHead scope="col">{t('webhookColHttpCode')}</TableHead>
                    <TableHead scope="col">{t('webhookColAttempts')}</TableHead>
                    <TableHead scope="col">{t('webhookColCreatedAt')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {deliveries.map((item) => (
                    <TableRow key={item.id} data-testid="email-api-webhook-delivery-row">
                      <TableCell className="font-mono text-xs text-foreground">{item.eventType}</TableCell>
                      <TableCell>
                        <Badge variant={DELIVERY_STATUS_VARIANT[item.status]}>{item.status}</Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                        {item.lastCode ?? '-'}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground tabular-nums">{item.attempts}</TableCell>
                      <TableCell className="text-xs text-muted-foreground tabular-nums">
                        {dateTime(item.createdAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}

        <div className="space-y-3 border-t border-border pt-3" data-testid="email-api-webhook-hmac-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="text-sm font-medium text-foreground">{t('webhookHmacTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('webhookHmacSubtitle')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('webhookHmacRuntimeGroupLabel')}>
                <Button
                  type="button"
                  size="sm"
                  variant={hmacRuntime === 'node' ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  aria-pressed={hmacRuntime === 'node'}
                  data-testid="email-api-webhook-hmac-node"
                  onClick={() => setHmacRuntime('node')}
                >
                  {t('webhookHmacNodeTab')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={hmacRuntime === 'webcrypto' ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  aria-pressed={hmacRuntime === 'webcrypto'}
                  data-testid="email-api-webhook-hmac-webcrypto"
                  onClick={() => setHmacRuntime('webcrypto')}
                >
                  {t('webhookHmacWebCryptoTab')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={hmacRuntime === 'python' ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  aria-pressed={hmacRuntime === 'python'}
                  data-testid="email-api-webhook-hmac-python"
                  onClick={() => setHmacRuntime('python')}
                >
                  {t('webhookHmacPythonTab')}
                </Button>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                data-testid="email-api-webhook-copy-hmac"
                onClick={() => void handleCopyText(webhookVerifySnippet, `hmac-${hmacRuntime}`)}
              >
                {t('copyHmacButton')}
              </Button>
            </div>
          </div>
          <pre
            className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs text-foreground"
            data-testid="email-api-webhook-hmac-code"
          >
            {webhookVerifySnippet}
          </pre>
        </div>

        <div className="space-y-3 border-t border-border pt-3" data-testid="email-api-webhook-verifier">
          <div className="space-y-0.5">
            <h3 className="text-sm font-medium text-foreground">{t('verifierTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('verifierSubtitle')}</p>
          </div>

          <div className="space-y-1">
            <label htmlFor={verifierPayloadId} className="block text-xs font-medium text-foreground">
              {t('verifierPayloadLabel')}
            </label>
            <Textarea
              id={verifierPayloadId}
              rows={3}
              spellCheck={false}
              className="min-h-20 font-mono text-xs"
              data-testid="email-api-webhook-verifier-payload"
              placeholder={t('verifierPayloadPlaceholder')}
              value={verifierPayload}
              onChange={(e) => setVerifierPayload(e.target.value)}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={verifierTimestampId} className="block text-xs font-medium text-foreground">
                {t('verifierTimestampLabel')}
              </label>
              <Input
                id={verifierTimestampId}
                type="text"
                inputMode="numeric"
                className="min-h-11 font-mono text-xs"
                data-testid="email-api-webhook-verifier-timestamp"
                placeholder={t('verifierTimestampPlaceholder')}
                value={verifierTimestamp}
                onChange={(e) => setVerifierTimestamp(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor={verifierSecretId} className="block text-xs font-medium text-foreground">
                {t('verifierSecretLabel')}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id={verifierSecretId}
                  type={verifierShowSecret ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  className="min-h-11 flex-1 font-mono text-xs"
                  data-testid="email-api-webhook-verifier-secret"
                  placeholder={t('verifierSecretPlaceholder')}
                  value={verifierSecret}
                  onChange={(e) => setVerifierSecret(e.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  data-testid="email-api-webhook-verifier-toggle-secret"
                  aria-pressed={verifierShowSecret}
                  onClick={() => setVerifierShowSecret((prev) => !prev)}
                >
                  {verifierShowSecret ? t('verifierHideSecretButton') : t('verifierShowSecretButton')}
                </Button>
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor={verifierSignatureId} className="block text-xs font-medium text-foreground">
              {t('verifierSignatureLabel')}
            </label>
            <Input
              id={verifierSignatureId}
              type="text"
              spellCheck={false}
              className="min-h-11 font-mono text-xs"
              data-testid="email-api-webhook-verifier-signature"
              placeholder={t('verifierSignaturePlaceholder')}
              value={verifierSignature}
              onChange={(e) => setVerifierSignature(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              className={TOUCH_BUTTON}
              data-testid="email-api-webhook-verifier-submit"
              disabled={verifierBusy}
              onClick={() => void handleVerifyWebhook()}
            >
              {t('verifierVerifyButton')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="email-api-webhook-verifier-sample"
              disabled={verifierBusy}
              onClick={() => void handleLoadSampleWebhook()}
            >
              {t('verifierLoadSampleButton')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="email-api-webhook-verifier-clear"
              disabled={verifierBusy}
              onClick={handleClearVerifier}
            >
              {t('verifierClearButton')}
            </Button>
          </div>

          {verifierResult && (
            <div
              role="status"
              aria-live="polite"
              className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
              data-testid="email-api-webhook-verifier-result"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={verifierResult.valid ? 'secondary' : 'destructive'}
                  data-testid="email-api-webhook-verifier-status-badge"
                >
                  {verifierResult.status === 'valid'
                    ? t('verifierStatusValid')
                    : verifierResult.status === 'stale_timestamp'
                      ? t('verifierStatusStale')
                      : verifierResult.status === 'invalid_signature'
                        ? t('verifierStatusMismatch')
                        : t('verifierStatusInvalidInput')}
                </Badge>
                {verifierResult.errorCode ? (
                  <span className="text-destructive">{verifierErrorMessage(verifierResult.errorCode)}</span>
                ) : (
                  <span className="text-foreground">
                    {verifierResult.signatureMatch && verifierResult.matchedIndex !== null
                      ? t('verifierSignatureMatched', {
                          index: String(verifierResult.matchedIndex + 1),
                          count: String(verifierResult.candidateCount),
                        })
                      : t('verifierSignatureFailed', {
                          count: String(verifierResult.candidateCount),
                        })}
                  </span>
                )}
              </div>

              {verifierResult.skewSeconds !== null && (
                <p
                  className={verifierResult.timestampValid ? 'text-muted-foreground' : 'font-medium text-destructive'}
                  data-testid="email-api-webhook-verifier-skew"
                >
                  {verifierResult.timestampValid
                    ? t('verifierTimestampValid', {
                        tolerance: String(verifierResult.toleranceSeconds),
                        skew: String(verifierResult.skewSeconds),
                      })
                    : t('verifierTimestampStale', {
                        tolerance: String(verifierResult.toleranceSeconds),
                        skew: String(verifierResult.skewSeconds),
                      })}
                </p>
              )}

              {verifierResult.expectedHex && (
                <div className="space-y-1">
                  <p className="font-medium text-foreground">{t('verifierExpectedDigestLabel')}</p>
                  <p
                    className="break-all rounded border border-border bg-background px-2 py-1.5 font-mono text-xs text-foreground"
                    data-testid="email-api-webhook-verifier-digest"
                  >
                    {verifierResult.expectedHex}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {copiedNotice && (
          <p className="sr-only" role="status" data-testid="email-api-playground-copy-status">
            {t('copiedStatus', { target: copiedNotice })}
          </p>
        )}
      </Card>
    </div>
  );
}
