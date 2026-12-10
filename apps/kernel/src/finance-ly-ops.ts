// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated SSE endpoint for Wave 67b: Interactive Finance Coworker (Ly) Operations Drawer (#7934).
// Enforces session auth, non-extension token, browser origin/CSRF, tenant membership, vy.use permission,
// kill-switch scopes, per-member concurrency limits, withAiScope budget metering, request-scoped PiiShield,
// and strictly read-only Runtime.query() tool execution via @ludy/mod-finance.
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  runLyOpsTurn,
  withAiScope,
  type AiConfig,
  type AiMeter,
  type LyOpsAgentCallerRole,
  type LyOpsAgentSseEvent,
  type LyOpsStepDecider,
} from '@ludy/agent';
import {
  VY_USE_PERMISSION,
  vietnamToday,
  zId,
  zLyOpsStreamRequest,
  type LyOpsFallbackReason,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { executeLyFinanceTool } from '@ludy/mod-finance';
import { guardAiMeter } from './ai-meter.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { ConcurrencyLimiter } from './concurrency.ts';
import type { Config } from './config.ts';

const LY_OPS_MAX_BODY_BYTES = 32 * 1024;
const LY_OPS_CONCURRENT_TOTAL = 32;
const LY_OPS_CONCURRENT_PER_MEMBER = 2;
const LY_OPS_BUSY_RETRY_SECONDS = 2;

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
} as const;

export interface FinanceLyOpsRouteDeps {
  config: Config;
  runtime: Runtime;
  aiMeter?: ((actor: UserActor) => AiMeter) | undefined;
  aiEnabled?: boolean | undefined;
  turnSlots?: ConcurrencyLimiter | undefined;
  decider?: LyOpsStepDecider | undefined;
  problem: (c: Context, error: unknown) => Response;
}

function assertAllowedBrowserOrigin(c: Context, config: Config): void {
  const origin = c.req.header('origin');
  if (origin !== undefined) {
    const reqOrigin = new URL(c.req.url).origin;
    const publicOrigin = URL.canParse(config.PUBLIC_URL) ? new URL(config.PUBLIC_URL).origin : null;
    const appOrigin = config.APP_URL !== undefined && URL.canParse(config.APP_URL) ? new URL(config.APP_URL).origin : null;
    const permitted =
      origin === reqOrigin ||
      origin === publicOrigin ||
      origin === appOrigin ||
      config.CORS_ALLOWED_ORIGINS.includes(origin);
    if (!permitted) {
      throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu không hợp lệ');
    }
    return;
  }
  if (c.req.header('sec-fetch-site') === 'cross-site') {
    throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu không hợp lệ');
  }
}

function requireParamOrgId(c: Context): string {
  const parsed = zId.safeParse(c.req.param('orgId'));
  if (!parsed.success) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tổ chức này');
  }
  return parsed.data;
}

async function readJsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DomainError('INVALID', 422, 'Dữ liệu JSON không hợp lệ');
  }
}

function resolveAiConfig(config: Config): AiConfig | undefined {
  if (!config.AI_BASE_URL || !config.AI_MODEL) return undefined;
  return {
    baseURL: config.AI_BASE_URL,
    apiKey: config.AI_API_KEY ?? null,
    model: config.AI_MODEL,
    supportsStructuredOutputs: config.AI_STRUCTURED_OUTPUTS === 'true',
    maxRetries: config.AI_MAX_RETRIES,
  };
}

function encodeSseEvent(encoder: TextEncoder, event: LyOpsAgentSseEvent): Uint8Array {
  return encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function fallbackSseResponse(encoder: TextEncoder, reason: LyOpsFallbackReason): Response {
  const doneEvent: LyOpsAgentSseEvent = {
    type: 'done',
    stepsUsed: 0,
    privacyShield: { maskedCount: 0 },
    mode: 'deterministic_fallback',
    fallbackReason: reason,
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encodeSseEvent(encoder, doneEvent));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: SSE_HEADERS });
}

function normalizeRole(role: string | undefined): LyOpsAgentCallerRole {
  if (role === 'owner' || role === 'admin' || role === 'member' || role === 'viewer') return role;
  return 'viewer';
}

/**
 * Mounts POST /api/orgs/:orgId/finance/ly-ops/stream for the Interactive Ly Finance Drawer.
 * Must be mounted after the global /api/* bearer authentication middleware.
 */
export function mountFinanceLyOpsRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: FinanceLyOpsRouteDeps,
): void {
  const { config, runtime, aiMeter, problem } = deps;
  const aiEnabled = deps.aiEnabled ?? Boolean(config.AI_BASE_URL && config.AI_MODEL);
  const aiConfig = resolveAiConfig(config);
  const turnSlots =
    deps.turnSlots ??
    new ConcurrencyLimiter({
      total: LY_OPS_CONCURRENT_TOTAL,
      perKey: LY_OPS_CONCURRENT_PER_MEMBER,
    });
  const encoder = new TextEncoder();

  app.post(
    '/api/orgs/:orgId/finance/ly-ops/stream',
    bodyLimit({ maxSize: LY_OPS_MAX_BODY_BYTES }),
    async (c) => {
      c.header('cache-control', 'no-store');
      try {
        if (!runtime.installed('finance')) {
          throw new DomainError('NOT_FOUND', 404, 'Ứng dụng Tài chính chưa được bật');
        }
        const user = c.get('user');
        if (user.extension) {
          throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
            rule: 'extension_scope',
          });
        }
        assertAllowedBrowserOrigin(c, config);
        const orgId = requireParamOrgId(c);

        const rawBody = await readJsonBody(c);
        const parsed = zLyOpsStreamRequest.safeParse(rawBody);
        if (!parsed.success) {
          throw new DomainError('INVALID', 422, 'Nội dung câu hỏi cho Ly không hợp lệ');
        }

        const actor = actorOf(user);
        const orgView = await runtime.query<{ role?: string; permissions?: string[] }>(
          'kernel.org.get',
          {},
          { actor, orgId },
        );
        const permissions = orgView.permissions ?? [];
        if (!permissions.includes(VY_USE_PERMISSION)) {
          throw new DomainError('FORBIDDEN', 403, 'Bạn chưa có quyền sử dụng đồng nghiệp AI trong tổ chức này');
        }
        const callerRole = normalizeRole(orgView.role);

        if (!aiEnabled) {
          return fallbackSseResponse(encoder, 'AI_OFF');
        }
        if (!aiConfig && !deps.decider) {
          return fallbackSseResponse(encoder, 'AI_NOT_CONFIGURED');
        }

        const killCheck = await runtime.query<{ stopped: boolean }>(
          'finance.ly_ops.kill_switch.check',
          {},
          { actor, orgId },
        );
        if (killCheck.stopped) {
          return fallbackSseResponse(encoder, 'KILL_SWITCH_ON');
        }

        const releaseSlot = turnSlots.tryAcquire(`${orgId}:${user.userId}`);
        if (!releaseSlot) {
          c.header('retry-after', String(LY_OPS_BUSY_RETRY_SECONDS));
          throw new DomainError('RATE_LIMITED', 429, 'Ly đang xử lý câu hỏi khác của bạn, vui lòng thử lại sau vài giây');
        }

        const turnAbort = new AbortController();
        const onClientAbort = () => turnAbort.abort();
        c.req.raw.signal.addEventListener('abort', onClientAbort, { once: true });

        const cleanup = () => {
          c.req.raw.signal.removeEventListener('abort', onClientAbort);
          releaseSlot();
        };

        const baseMeter = aiMeter ? aiMeter(actor) : undefined;
        const guardedMeter = baseMeter
          ? guardAiMeter(baseMeter, {
              isStopped: async () => {
                const check = await runtime.query<{ stopped: boolean }>(
                  'finance.ly_ops.kill_switch.check',
                  {},
                  { actor, orgId },
                );
                return check.stopped;
              },
              stoppedError: () => new DomainError('KILL_SWITCH_ON', 422, 'Đồng nghiệp AI đang tạm dừng'),
              checkStoppedAfterAdmit: true,
            })
          : undefined;

        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const safeEmit = (event: LyOpsAgentSseEvent) => {
              if (turnAbort.signal.aborted) return;
              try {
                controller.enqueue(encodeSseEvent(encoder, event));
              } catch {
                // Stream closed by client.
              }
            };

            const executeTurn = () =>
              runLyOpsTurn({
                message: parsed.data.message,
                language: parsed.data.language,
                callerRole,
                todayIso: vietnamToday(),
                ...(aiConfig ? { aiConfig } : {}),
                ...(deps.decider ? { decider: deps.decider } : {}),
                signal: turnAbort.signal,
                emit: safeEmit,
                executeTool: async (toolName, input, { shield, step }) => {
                  const res = await executeLyFinanceTool(runtime, toolName, input, {
                    actor,
                    orgId,
                    ...(parsed.data.legalEntityId ? { legalEntityId: parsed.data.legalEntityId } : {}),
                    shield,
                    step,
                  });
                  return {
                    status: res.traceChip.status,
                    ...(res.traceChip.periodLabel !== undefined ? { periodLabel: res.traceChip.periodLabel } : {}),
                    rowCount: res.traceChip.rowCount,
                    durationMs: res.traceChip.durationMs,
                    maskedPayload: res.maskedPayload,
                  };
                },
              });

            try {
              if (guardedMeter) {
                await withAiScope({ orgId, meter: guardedMeter }, executeTurn);
              } else if (deps.decider) {
                await executeTurn();
              } else {
                safeEmit({
                  type: 'done',
                  stepsUsed: 0,
                  privacyShield: { maskedCount: 0 },
                  mode: 'deterministic_fallback',
                  fallbackReason: 'AI_NOT_CONFIGURED',
                });
              }
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            } catch (err: unknown) {
              if (!turnAbort.signal.aborted) {
                let code = 'LY_OPS_STREAM_ERROR';
                if (err instanceof AiBudgetExhaustedError) code = 'AI_BUDGET_EXHAUSTED';
                else if (err instanceof AiMeterMissingError) code = 'AI_METER_MISSING';
                else if (err instanceof DomainError) code = err.code;
                safeEmit({ type: 'error', code });
              }
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            } finally {
              cleanup();
            }
          },
          cancel() {
            turnAbort.abort();
            cleanup();
          },
        });

        return new Response(body, { status: 200, headers: SSE_HEADERS });
      } catch (error: unknown) {
        return problem(c, error);
      }
    },
  );
}
