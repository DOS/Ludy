// SPDX-License-Identifier: AGPL-3.0-only
// Runtime OpenAPI 3.1.0 specification builder for the External Email API v1.2 (#11196).
// Self-contained under apps/kernel/src so Docker images (which exclude docs/) serve the spec
// with validated host-aware `servers` derived strictly from config allowlists, never raw Host headers.
import {
  EMAIL_API_MAX_SCHEDULE_DAYS,
  EMAIL_LINT_CODES,
  EMAIL_TEMPLATE_LOCALES,
  EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES,
  type EmailWebhookDeliveryEventType,
} from '@ludy/kernel-contract';

export interface EmailApiOpenApiServer {
  url: string;
  description: string;
}

export interface EmailApiOpenApiOptions {
  activeOrigin: string;
  allowedOrigins?: readonly string[] | undefined;
}

export interface EmailApiOpenApiDocument {
  openapi: '3.1.0';
  info: {
    title: string;
    version: string;
    summary: string;
    description: string;
    license: {
      name: string;
      identifier: string;
    };
  };
  servers: EmailApiOpenApiServer[];
  security: Array<{ bearerAuth: string[] }>;
  tags: Array<{ name: string; description: string }>;
  paths: Record<string, Record<string, unknown>>;
  webhooks: Record<EmailWebhookDeliveryEventType, Record<string, unknown>>;
  components: Record<string, unknown>;
}

function normalizeServerOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.username === '' && parsed.password === '') {
      return parsed.origin;
    }
  }
  return 'https://api.example.com';
}

function buildServers(activeOrigin: string, allowedOrigins?: readonly string[]): EmailApiOpenApiServer[] {
  const primary = normalizeServerOrigin(activeOrigin);
  const seen = new Set<string>([primary]);
  const servers: EmailApiOpenApiServer[] = [
    {
      url: primary,
      description: 'Active validated Ludy API server origin',
    },
  ];
  for (const raw of allowedOrigins ?? []) {
    const normalized = normalizeServerOrigin(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    servers.push({
      url: normalized,
      description: 'Additional configured Ludy API server origin',
    });
  }
  return servers;
}

const WEBHOOK_DESCRIPTIONS: Record<EmailWebhookDeliveryEventType, { operationId: string; summary: string; status: string }> = {
  'email.delivered': {
    operationId: 'onEmailDelivered',
    summary: 'Transactional email delivered',
    status: 'delivered',
  },
  'email.bounced': {
    operationId: 'onEmailBounced',
    summary: 'Transactional email bounced (hard or soft)',
    status: 'bounced',
  },
  'email.complained': {
    operationId: 'onEmailComplained',
    summary: 'Recipient reported transactional email as spam',
    status: 'complained',
  },
  'email.unsubscribed': {
    operationId: 'onEmailUnsubscribed',
    summary: 'API-managed contact opted out of marketing email',
    status: 'unsubscribed',
  },
  ping: {
    operationId: 'onEmailWebhookPing',
    summary: 'Manual signed test ping from Email API Playground',
    status: 'ok',
  },
};

function buildWebhookOperations(): Record<EmailWebhookDeliveryEventType, Record<string, unknown>> {
  const entries: Partial<Record<EmailWebhookDeliveryEventType, Record<string, unknown>>> = {};
  for (const eventType of EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES) {
    const meta = WEBHOOK_DESCRIPTIONS[eventType];
    const extraProperties: Record<string, unknown> =
      eventType === 'email.unsubscribed'
        ? {
            contactId: { type: 'string', format: 'uuid' },
            topicId: { type: 'string', format: 'uuid' },
          }
        : eventType === 'ping'
          ? {}
          : {
              messageId: { type: 'string', format: 'uuid' },
              ...(eventType === 'email.bounced'
                ? { bounceType: { type: 'string', enum: ['hard', 'soft'] } }
                : {}),
              tags: { $ref: '#/components/schemas/EmailTagList' },
            };
    entries[eventType] = {
      post: {
        tags: ['Webhooks'],
        operationId: meta.operationId,
        summary: meta.summary,
        description:
          'Outbound HTTP POST signed with HMAC-SHA256 over `${ludy-timestamp}.${rawBody}` in `ludy-signature` (`v1=<hex>`).',
        security: [],
        parameters: [
          { $ref: '#/components/parameters/WebhookEventIdHeader' },
          { $ref: '#/components/parameters/WebhookTimestampHeader' },
          { $ref: '#/components/parameters/WebhookSignatureHeader' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['eventId', 'eventType', 'occurredAt', 'orgId', 'status'],
                properties: {
                  eventId: { type: 'string', format: 'uuid' },
                  eventType: { type: 'string', const: eventType },
                  occurredAt: { type: 'string', format: 'date-time' },
                  orgId: { type: 'string', format: 'uuid' },
                  status: { type: 'string', const: meta.status },
                  ...extraProperties,
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Webhook receiver acknowledged the event',
          },
        },
      },
    };
  }
  return entries as Record<EmailWebhookDeliveryEventType, Record<string, unknown>>;
}

const EMAIL_API_V1_OPENAPI_STATIC: Omit<EmailApiOpenApiDocument, 'servers'> = {
  openapi: '3.1.0',
  info: {
    title: 'Ludy External Email API',
    version: '1.3.0',
    summary: 'Scoped transactional Email REST API and signed outbound delivery webhooks',
    description:
      'External Email API v1.3 for single and batch transactional email sending, scheduled delivery and cancellation, custom ASCII attribution tags, delivery status and org suppression lookup, published template and sender domain discovery, CRM contact upsert, consent subscriptions, static audience membership, sequence enrollment, and HMAC-SHA256 signed delivery webhooks.',
    license: {
      name: 'AGPL-3.0-only',
      identifier: 'AGPL-3.0-only',
    },
  },
  security: [{ bearerAuth: [] }],
    tags: [
      { name: 'Transactional', description: 'Send transactional emails and inspect delivery state' },
      { name: 'Discovery', description: 'Read published API templates and verified sender domains' },
      { name: 'Contacts', description: 'Upsert contacts, record consent subscriptions, manage list audiences, and enroll sequences' },
      { name: 'Webhooks', description: 'Outbound HMAC-SHA256 signed delivery events' },
    ],
    paths: {
      '/api/v1/email/send': {
        post: {
          tags: ['Transactional'],
          operationId: 'sendTransactionalEmail',
          summary: 'Queue a transactional email',
          description:
            'Requires scope `email:send` and a required `Idempotency-Key` header. Accepts either a published transactional template (`templateSlug` or `templateId`) or inline structured content (`subject` plus `text` or `blocks`), plus optional `sendAt` (ISO-8601 up to 30 days ahead) and up to 5 safe ASCII `tags`. Raw HTML is forbidden.',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKeyRequired' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailSendRequest' },
              },
            },
          },
          responses: {
            '202': {
              description: 'Message accepted and queued (or suppressed if recipient is on the suppression list)',
              headers: {
                'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' },
                'X-RateLimit-Limit': { $ref: '#/components/headers/RateLimitLimit' },
                'X-RateLimit-Remaining': { $ref: '#/components/headers/RateLimitRemaining' },
                'X-RateLimit-Reset': { $ref: '#/components/headers/RateLimitReset' },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailSendResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/send-batch': {
        post: {
          tags: ['Transactional'],
          operationId: 'sendTransactionalEmailBatch',
          summary: 'Queue or schedule a batch of 1 to 100 transactional emails',
          description:
            'Requires scope `email:send` and a required `Idempotency-Key` header. Accepts 1 to 100 transactional email items (up to 512 KiB total), returning per-item `{ index, id, status, error }` while enforcing verified sender domain policy, suppression checks, atomic daily send quota, optional `sendAt`, and custom ASCII `tags`.',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKeyRequired' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailSendBatchRequest' },
              },
            },
          },
          responses: {
            '202': {
              description: 'Batch processed with per-item queued, scheduled, suppressed, or error statuses',
              headers: {
                'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' },
                'X-RateLimit-Limit': { $ref: '#/components/headers/RateLimitLimit' },
                'X-RateLimit-Remaining': { $ref: '#/components/headers/RateLimitRemaining' },
                'X-RateLimit-Reset': { $ref: '#/components/headers/RateLimitReset' },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailSendBatchResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/messages/{id}': {
        get: {
          tags: ['Transactional'],
          operationId: 'getEmailMessage',
          summary: 'Get transactional email message status',
          description:
            'Requires scope `email:read`. Returns delivery status, optional `scheduledAt`, custom `tags`, attempt count, error code, and ordered mail events for a message sent via `/api/v1/email/send` or `/api/v1/email/send-batch`.',
          parameters: [{ $ref: '#/components/parameters/MessageIdParam' }],
          responses: {
            '200': {
              description: 'Message delivery details',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailMessageDetailResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/messages/{id}/cancel': {
        post: {
          tags: ['Transactional'],
          operationId: 'cancelScheduledEmailMessage',
          summary: 'Cancel a scheduled transactional email before dispatch',
          description:
            'Requires scope `email:send`. Atomically transitions a still-scheduled transactional API message from `scheduled` to `cancelled`. Returns `409` if the message is already queued, sending, sent, delivered, failed, or cancelled.',
          parameters: [{ $ref: '#/components/parameters/MessageIdParam' }],
          responses: {
            '200': {
              description: 'Scheduled message cancelled before dispatch',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailMessageCancelResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/suppressions': {
        get: {
          tags: ['Discovery'],
          operationId: 'listEmailSuppressions',
          summary: 'List active organization email suppressions (masked hash prefixes)',
          description:
            'Requires scope `email:read`. Returns paginated active organization suppressions with masked recipient hash prefixes (never raw email addresses or cross-tenant rows).',
          parameters: [
            {
              name: 'scope',
              in: 'query',
              required: false,
              description: 'Filter by suppression scope (`all` or `marketing`)',
              schema: { type: 'string', enum: ['all', 'marketing'] },
            },
            {
              name: 'reason',
              in: 'query',
              required: false,
              description: 'Filter by suppression reason',
              schema: {
                type: 'string',
                enum: ['hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure'],
              },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Maximum suppressions to return (1 to 100, default 25)',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
            },
            {
              name: 'offset',
              in: 'query',
              required: false,
              description: 'Pagination offset (0 to 5000, default 0)',
              schema: { type: 'integer', minimum: 0, maximum: 5000, default: 0 },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated active organization suppressions',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailSuppressionsListResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/templates': {
        get: {
          tags: ['Discovery'],
          operationId: 'listEmailTemplates',
          summary: 'List published transactional API templates',
          description: 'Requires scope `email:read`. Lists published, non-archived transactional templates with an `apiSlug`.',
          parameters: [
            {
              name: 'slug',
              in: 'query',
              required: false,
              description: 'Filter by exact template API slug',
              schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{1,63}$' },
            },
            {
              name: 'locale',
              in: 'query',
              required: false,
              description: 'Filter by template locale',
              schema: { $ref: '#/components/schemas/EmailTemplateLocale' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              description: 'Maximum templates to return (1 to 50, default 25)',
              schema: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
            },
            {
              name: 'offset',
              in: 'query',
              required: false,
              description: 'Pagination offset (0 to 500, default 0)',
              schema: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated list of published API templates',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailTemplatesListResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/templates/{id}': {
        get: {
          tags: ['Discovery'],
          operationId: 'getEmailTemplate',
          summary: 'Get published transactional API template detail',
          description: 'Requires scope `email:read`. Returns blocks, plain-text snapshot, extracted variables, and SHA-256 digest.',
          parameters: [{ $ref: '#/components/parameters/TemplateIdParam' }],
          responses: {
            '200': {
              description: 'Published API template detail',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailTemplateDetailResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/domains': {
        get: {
          tags: ['Discovery'],
          operationId: 'listEmailDomains',
          summary: 'List organization sender domains and verification readiness',
          description: 'Requires scope `email:read`. Returns sender domains, verification status, DNS checks, and default sender policy.',
          responses: {
            '200': {
              description: 'Organization sender domains',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EmailDomainsListResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/contacts/upsert': {
        post: {
          tags: ['Contacts'],
          operationId: 'upsertEmailContact',
          summary: 'Upsert CRM party and normalized email contact point',
          description: 'Requires scope `email:contacts`. Optional `Idempotency-Key` header enables safe retries.',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKeyOptional' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailContactUpsertRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Existing CRM party matched or updated',
              headers: { 'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailContactUpsertResponse' } } },
            },
            '201': {
              description: 'New CRM party and email contact point created',
              headers: { 'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailContactUpsertResponse' } } },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/subscriptions': {
        post: {
          tags: ['Contacts'],
          operationId: 'recordEmailSubscription',
          summary: 'Record topic opt-in or opt-out consent',
          description:
            'Requires scope `email:contacts`. Supports attested `api` opt-in, `double_opt_in` confirmation queueing, and immediate `opt_out`.',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKeyOptional' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailSubscriptionRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Subscription state recorded immediately',
              headers: { 'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailSubscriptionResponse' } } },
            },
            '202': {
              description: 'Double opt-in confirmation email queued',
              headers: { 'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailSubscriptionResponse' } } },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/audiences/{id}/members': {
        post: {
          tags: ['Contacts'],
          operationId: 'addEmailAudienceMembers',
          summary: 'Add contact points to a static list audience',
          description: 'Requires scope `email:contacts`. Adds 1 to 100 deduplicated email contact point UUIDs.',
          parameters: [{ $ref: '#/components/parameters/AudienceIdParam' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailAudienceMembersRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Audience membership updated',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailAudienceMembersResponse' } } },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
        delete: {
          tags: ['Contacts'],
          operationId: 'removeEmailAudienceMembers',
          summary: 'Remove contact points from a static list audience',
          description: 'Requires scope `email:contacts`. Removes 1 to 100 deduplicated email contact point UUIDs.',
          parameters: [{ $ref: '#/components/parameters/AudienceIdParam' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailAudienceMembersRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Audience membership updated',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailAudienceMembersResponse' } } },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
      '/api/v1/email/sequences/{id}/enroll': {
        post: {
          tags: ['Contacts'],
          operationId: 'enrollEmailSequence',
          summary: 'Enroll a subscribed contact into an approved active sequence',
          description: 'Requires scope `email:contacts`. Enforces sequence approval, active status, topic consent, and suppression refusal.',
          parameters: [
            { $ref: '#/components/parameters/SequenceIdParam' },
            { $ref: '#/components/parameters/IdempotencyKeyOptional' },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EmailSequenceEnrollRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Contact was already enrolled in this sequence',
              headers: { 'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailSequenceEnrollResponse' } } },
            },
            '201': {
              description: 'Contact enrolled in sequence',
              headers: { 'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailSequenceEnrollResponse' } } },
            },
            '400': { $ref: '#/components/responses/BadRequest' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '413': { $ref: '#/components/responses/PayloadTooLarge' },
            '422': { $ref: '#/components/responses/UnprocessableEntity' },
            '429': { $ref: '#/components/responses/TooManyRequests' },
          },
        },
      },
    },
    webhooks: buildWebhookOperations(),
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'ludy_ak_...',
          description: 'Organization API key sent in `Authorization: Bearer ludy_ak_...`. Query parameters are rejected.',
        },
      },
      parameters: {
        IdempotencyKeyRequired: {
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          description: 'Caller-generated retry key (1 to 128 printable characters).',
          schema: { type: 'string', minLength: 1, maxLength: 128 },
        },
        IdempotencyKeyOptional: {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          description: 'Optional caller-generated retry key (1 to 128 printable characters).',
          schema: { type: 'string', minLength: 1, maxLength: 128 },
        },
        MessageIdParam: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
        TemplateIdParam: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
        AudienceIdParam: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
        SequenceIdParam: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        },
        WebhookEventIdHeader: {
          name: 'Ludy-Event-Id',
          in: 'header',
          required: true,
          description: 'Stable delivery UUID across retries.',
          schema: { type: 'string', format: 'uuid' },
        },
        WebhookTimestampHeader: {
          name: 'Ludy-Timestamp',
          in: 'header',
          required: true,
          description: 'Unix epoch seconds when this attempt was signed.',
          schema: { type: 'string', pattern: '^\\d{1,12}$' },
        },
        WebhookSignatureHeader: {
          name: 'ludy-signature',
          in: 'header',
          required: true,
          description: 'Comma-separated `v1=<hex>` HMAC-SHA256 signatures over `${Ludy-Timestamp}.${rawBody}`.',
          schema: { type: 'string' },
        },
      },
      headers: {
        IdempotencyReplayed: {
          description: 'Set to `true` when the response is replayed from a previous request with the same Idempotency-Key.',
          schema: { type: 'string', enum: ['true'] },
        },
        RateLimitLimit: {
          description: 'Active rate-limit window ceiling.',
          schema: { type: 'integer' },
        },
        RateLimitRemaining: {
          description: 'Remaining requests in the active rate-limit window.',
          schema: { type: 'integer' },
        },
        RateLimitReset: {
          description: 'Unix epoch seconds when the active rate-limit window resets.',
          schema: { type: 'integer' },
        },
        RetryAfter: {
          description: 'Seconds to wait before retrying after a 429 response.',
          schema: { type: 'integer' },
        },
      },
      responses: {
        BadRequest: {
          description: 'Malformed request or forbidden query parameter token',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        Unauthorized: {
          description: 'Missing, malformed, revoked, or expired Bearer API key',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        Forbidden: {
          description: 'API key lacks the required scope',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        NotFound: {
          description: 'Resource not found, or Email app/entitlement unavailable',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        Conflict: {
          description: 'Idempotency conflict, suppression refusal, or invalid state',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        PayloadTooLarge: {
          description: 'Request body exceeded route payload size limit (64 KiB default, 512 KiB for send-batch, 4 KiB for cancel)',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        UnprocessableEntity: {
          description: 'Validation error or blocking transactional content lint violation',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        TooManyRequests: {
          description: 'Per-IP, per-key, daily cap, or double opt-in rate limit exceeded',
          headers: { 'Retry-After': { $ref: '#/components/headers/RetryAfter' } },
          content: { 'application/json': { schema: { $ref: '#/components/schemas/RateLimitErrorResponse' } } },
        },
      },
      schemas: {
        EmailTemplateLocale: {
          type: 'string',
          enum: [...EMAIL_TEMPLATE_LOCALES],
        },
        EmailLintCode: {
          type: 'string',
          enum: [...EMAIL_LINT_CODES],
        },
        ErrorResponse: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
          },
        },
        RateLimitErrorResponse: {
          type: 'object',
          required: ['code', 'message', 'retryAfterSeconds'],
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
            retryAfterSeconds: { type: 'integer' },
          },
        },
        EmailSendRequest: {
          oneOf: [
            { $ref: '#/components/schemas/EmailSendTemplateRequest' },
            { $ref: '#/components/schemas/EmailSendInlineRequest' },
          ],
        },
        EmailSendTemplateRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['to'],
          oneOf: [
            { required: ['templateSlug'], not: { required: ['templateId'] } },
            { required: ['templateId'], not: { required: ['templateSlug'] } },
          ],
          properties: {
            to: { type: 'string', format: 'email', maxLength: 320 },
            fromDomain: {
              type: 'string',
              minLength: 1,
              maxLength: 253,
              pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$',
            },
            fromLocalPart: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' },
            fromName: { type: 'string', minLength: 1, maxLength: 120 },
            replyTo: { type: 'string', format: 'email', maxLength: 320 },
            sendAt: {
              type: 'string',
              format: 'date-time',
              description: `Optional ISO-8601 UTC/offset timestamp up to ${EMAIL_API_MAX_SCHEDULE_DAYS} days in the future for scheduled dispatch.`,
            },
            tags: { $ref: '#/components/schemas/EmailTagList' },
            templateSlug: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{1,63}$' },
            templateId: { type: 'string', format: 'uuid' },
            variables: {
              type: 'object',
              maxProperties: 50,
              propertyNames: { pattern: '^[a-zA-Z0-9_]{1,40}$' },
              additionalProperties: {
                oneOf: [
                  { type: 'string', maxLength: 4000 },
                  { type: 'number' },
                  { type: 'boolean' },
                ],
              },
            },
          },
        },
        EmailSendInlineRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['to', 'subject'],
          oneOf: [
            { required: ['text'], not: { required: ['blocks'] } },
            { required: ['blocks'], not: { required: ['text'] } },
          ],
          properties: {
            to: { type: 'string', format: 'email', maxLength: 320 },
            fromDomain: {
              type: 'string',
              minLength: 1,
              maxLength: 253,
              pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$',
            },
            fromLocalPart: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' },
            fromName: { type: 'string', minLength: 1, maxLength: 120 },
            replyTo: { type: 'string', format: 'email', maxLength: 320 },
            sendAt: {
              type: 'string',
              format: 'date-time',
              description: `Optional ISO-8601 UTC/offset timestamp up to ${EMAIL_API_MAX_SCHEDULE_DAYS} days in the future for scheduled dispatch.`,
            },
            tags: { $ref: '#/components/schemas/EmailTagList' },
            subject: { type: 'string', minLength: 1, maxLength: 240 },
            preheader: { type: 'string', maxLength: 240 },
            locale: { $ref: '#/components/schemas/EmailTemplateLocale' },
            text: { type: 'string', minLength: 1, maxLength: 20000 },
            blocks: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object' } },
          },
        },
        EmailTag: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'value'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]{1,64}$' },
            value: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_.:/-]{1,64}$' },
          },
        },
        EmailTagList: {
          type: 'array',
          maxItems: 5,
          items: { $ref: '#/components/schemas/EmailTag' },
        },
        EmailSendResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['messageId', 'status', 'suppressed', 'queuedAt'],
          properties: {
            messageId: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['queued', 'scheduled', 'suppressed'] },
            suppressed: { type: 'boolean' },
            queuedAt: { type: 'string', format: 'date-time' },
            scheduledAt: { type: 'string', format: 'date-time' },
            tags: { $ref: '#/components/schemas/EmailTagList' },
          },
        },
        EmailSendBatchRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: { $ref: '#/components/schemas/EmailSendRequest' },
            },
          },
        },
        EmailSendBatchItemResult: {
          type: 'object',
          additionalProperties: false,
          required: ['index', 'id', 'status', 'error'],
          properties: {
            index: { type: 'integer', minimum: 0 },
            id: { type: ['string', 'null'], format: 'uuid' },
            status: { type: 'string', enum: ['queued', 'scheduled', 'suppressed', 'error'] },
            error: {
              oneOf: [{ type: 'null' }, { $ref: '#/components/schemas/ErrorResponse' }],
            },
          },
        },
        EmailSendBatchResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['results', 'total', 'accepted', 'scheduled', 'suppressed', 'failed', 'queuedAt'],
          properties: {
            results: {
              type: 'array',
              items: { $ref: '#/components/schemas/EmailSendBatchItemResult' },
            },
            total: { type: 'integer', minimum: 1, maximum: 100 },
            accepted: { type: 'integer', minimum: 0 },
            scheduled: { type: 'integer', minimum: 0 },
            suppressed: { type: 'integer', minimum: 0 },
            failed: { type: 'integer', minimum: 0 },
            queuedAt: { type: 'string', format: 'date-time' },
          },
        },
        EmailMessageCancelResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['message'],
          properties: {
            message: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'status', 'scheduledAt', 'cancelledAt'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                status: { type: 'string', const: 'cancelled' },
                scheduledAt: { type: ['string', 'null'], format: 'date-time' },
                cancelledAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
        EmailSuppressionItem: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'recipientHashPrefix', 'scope', 'reason', 'createdAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            recipientHashPrefix: { type: 'string', pattern: '^[0-9a-f]{12}\\.\\.\\.$' },
            scope: { type: 'string', enum: ['all', 'marketing'] },
            reason: {
              type: 'string',
              enum: ['hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure'],
            },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        EmailSuppressionsListResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['suppressions', 'total', 'limit', 'offset'],
          properties: {
            suppressions: {
              type: 'array',
              items: { $ref: '#/components/schemas/EmailSuppressionItem' },
            },
            total: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0, maximum: 5000 },
          },
        },
        EmailMessageDetailResponse: {
          type: 'object',
          required: ['message'],
          properties: {
            message: {
              type: 'object',
              required: ['id', 'status', 'attempts', 'errorCode', 'createdAt', 'scheduledAt', 'sentAt', 'updatedAt', 'tags', 'events'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                status: { type: 'string' },
                attempts: { type: 'integer', minimum: 0 },
                errorCode: { type: ['string', 'null'] },
                createdAt: { type: 'string', format: 'date-time' },
                scheduledAt: { type: ['string', 'null'], format: 'date-time' },
                sentAt: { type: ['string', 'null'], format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
                tags: { $ref: '#/components/schemas/EmailTagList' },
                events: { type: 'array', items: { type: 'object' } },
              },
            },
          },
        },
        EmailTemplatesListResponse: {
          type: 'object',
          required: ['templates', 'total', 'limit', 'offset'],
          properties: {
            templates: { type: 'array', items: { type: 'object' } },
            total: { type: 'integer' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
          },
        },
        EmailTemplateDetailResponse: {
          type: 'object',
          required: ['template'],
          properties: {
            template: { type: 'object' },
          },
        },
        EmailDomainsListResponse: {
          type: 'object',
          required: ['domains', 'verifiedCount', 'requireVerifiedDomain'],
          properties: {
            domains: { type: 'array', items: { type: 'object' } },
            verifiedCount: { type: 'integer' },
            requireVerifiedDomain: { type: 'boolean' },
          },
        },
        EmailContactUpsertRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            name: { type: 'string', minLength: 1, maxLength: 200 },
            partyKind: { type: 'string', enum: ['person', 'organization'] },
            phone: { type: 'string', minLength: 6, maxLength: 40 },
          },
        },
        EmailContactUpsertResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['partyId', 'contactPointId', 'email', 'name', 'partyKind', 'phone', 'created', 'contactPointCreated'],
          properties: {
            partyId: { type: 'string', format: 'uuid' },
            contactPointId: { type: 'string', format: 'uuid' },
            email: { type: ['string', 'null'] },
            name: { type: ['string', 'null'] },
            partyKind: { type: ['string', 'null'], enum: ['person', 'organization', null] },
            phone: { type: ['string', 'null'] },
            created: { type: 'boolean' },
            contactPointCreated: { type: 'boolean' },
          },
        },
        EmailSubscriptionRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          oneOf: [
            { required: ['contactPointId'], not: { required: ['email'] } },
            { required: ['email'], not: { required: ['contactPointId'] } },
          ],
          properties: {
            contactPointId: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email', maxLength: 254 },
            topicId: { type: 'string', format: 'uuid' },
            action: { type: 'string', enum: ['opt_in', 'opt_out'] },
            basis: { type: 'string', enum: ['api', 'double_opt_in'] },
            consentTextVersion: { type: 'string', minLength: 1, maxLength: 64 },
            evidence: { type: 'object' },
          },
        },
        EmailSubscriptionResponse: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string' },
            confirmationQueued: { type: 'boolean' },
            confirmationMessageId: { type: ['string', 'null'], format: 'uuid' },
          },
        },
        EmailAudienceMembersRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['contactPointIds'],
          properties: {
            contactPointIds: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: { type: 'string', format: 'uuid' },
            },
          },
        },
        EmailAudienceMembersResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['audienceId', 'op', 'requested', 'changed', 'totalMembers'],
          properties: {
            audienceId: { type: 'string', format: 'uuid' },
            op: { type: 'string', enum: ['add', 'remove'] },
            requested: { type: 'integer', minimum: 0 },
            changed: { type: 'integer', minimum: 0 },
            totalMembers: { type: 'integer', minimum: 0 },
          },
        },
        EmailSequenceEnrollRequest: {
          type: 'object',
          additionalProperties: false,
          oneOf: [
            { required: ['contactPointId'], not: { required: ['email'] } },
            { required: ['email'], not: { required: ['contactPointId'] } },
          ],
          properties: {
            contactPointId: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email', maxLength: 254 },
          },
        },
        EmailSequenceEnrollResponse: {
          type: 'object',
          additionalProperties: false,
          required: [
            'enrollmentId',
            'sequenceId',
            'contactPointId',
            'status',
            'currentStep',
            'nextSendAt',
            'enrolledAt',
            'alreadyEnrolled',
          ],
          properties: {
            enrollmentId: { type: 'string', format: 'uuid' },
            sequenceId: { type: 'string', format: 'uuid' },
            contactPointId: { type: 'string', format: 'uuid' },
            status: { type: 'string' },
            currentStep: { type: 'integer', minimum: 0 },
            nextSendAt: { type: ['string', 'null'], format: 'date-time' },
            enrolledAt: { type: 'string', format: 'date-time' },
            alreadyEnrolled: { type: 'boolean' },
          },
        },
      },
    },
};

export function buildEmailApiV1OpenApiSpec(options: EmailApiOpenApiOptions): EmailApiOpenApiDocument {
  return {
    ...EMAIL_API_V1_OPENAPI_STATIC,
    servers: buildServers(options.activeOrigin, options.allowedOrigins),
  };
}
