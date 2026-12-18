// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): HR chat channel setup & test trigger (API side).
// Enforces owner/admin authorization before any outbound Telegram probe, seals targets inside
// CredentialBroker under binding (orgId, 'hr-chat', channelId), and passes only the sealed envelope
// to hr.chat.channel_save. Raw secrets never enter the database log or API responses.
import { randomUUID } from 'node:crypto';
import {
  checkTelegramChat,
  ConnectorError,
  parseMinutesUrl,
  TelegramError,
  telegramChatLogin,
  type Fetch,
} from '@ludy/channel';
import type { MemberRole } from '@ludy/db';
import {
  buildHrDeepLinkPath,
  HR_CHAT_PROVIDER,
  type HrChatChannel,
  type HrChatChannelListResult,
  type HrChatDeliveryStatus,
  type HrChatSaveInput,
  type HrChatTestInput,
  type HrChatTestResult,
  type HrSelfChatLinkState,
  type MessengerChannelView,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { RateLimiter } from './rate-limit.ts';

export class HrChatSaveBudget {
  private readonly limiter: RateLimiter;
  constructor(perMinute = 10, now?: () => number) {
    this.limiter = new RateLimiter({ perMinute, ...(now ? { now } : {}) });
  }
  take(key: string) {
    const decision = this.limiter.take(key);
    if (!decision.allowed) {
      throw new DomainError(
        'HR_CHAT_SAVE_LIMIT',
        429,
        'Bạn vừa lưu kênh thông báo nhiều lần; hãy đợi một phút rồi thử lại',
        { retryAfterSeconds: decision.retryAfterSeconds },
      );
    }
  }
}

export class HrChatTestBudget {
  private readonly limiter: RateLimiter;
  constructor(perMinute = 5, now?: () => number) {
    this.limiter = new RateLimiter({ perMinute, ...(now ? { now } : {}) });
  }
  take(key: string) {
    const decision = this.limiter.take(key);
    if (!decision.allowed) {
      throw new DomainError(
        'HR_CHAT_TEST_LIMIT',
        429,
        'Bạn vừa gửi tin nhắn thử nghiệm nhiều lần; hãy đợi một phút rồi thử lại',
        { retryAfterSeconds: decision.retryAfterSeconds },
      );
    }
  }
}

const defaultSaves = new HrChatSaveBudget();
const defaultTests = new HrChatTestBudget();

export interface HrChatDeps {
  runtime: Runtime;
  broker?: Pick<CredentialBroker, 'id' | 'seal'> | null;
  publicUrl?: string;
  fetch?: Fetch;
  saves?: HrChatSaveBudget;
  tests?: HrChatTestBudget;
}

export interface HrChatScope {
  orgId: string;
  orgSlug: string | null;
  actor: UserActor;
  role: MemberRole;
}

const NO_KEY = () =>
  new DomainError(
    'BROKER_NOT_CONFIGURED',
    503,
    'Chưa cấu hình khóa mã hóa thông tin kết nối',
  );

function requireOrgAdmin(role: MemberRole): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình hoặc kiểm tra được kênh thông báo HR',
    );
  }
}

function mapTelegramSaveError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof ConnectorError) {
    if (error.kind === 'denied') {
      if (error.code === 'TELEGRAM_TOKEN_INVALID' || error.code === 'TELEGRAM_TOKEN_REFUSED') {
        return new DomainError(
          'TELEGRAM_BOT_INVALID',
          422,
          'Mã Bot Telegram không hợp lệ hoặc đã bị thu hồi',
        );
      }
      return new DomainError(
        error.code ?? 'TELEGRAM_CHAT_UNREACHABLE',
        422,
        'Bot chưa truy cập được nhóm hoặc ID trò chuyện Telegram này; hãy thêm Bot vào nhóm hoặc gửi /start trước',
      );
    }
    return new DomainError(
      'TELEGRAM_CHECK_FAILED',
      503,
      'Không kiểm tra được kết nối Telegram lúc này; hãy thử lại sau',
    );
  }
  if (error instanceof TelegramError) {
    if (error.status === 401 || error.status === 404) {
      return new DomainError(
        'TELEGRAM_BOT_INVALID',
        422,
        'Mã Bot Telegram không hợp lệ hoặc đã bị thu hồi',
      );
    }
    if (error.status === 400 || error.status === 403) {
      return new DomainError(
        'TELEGRAM_CHAT_UNREACHABLE',
        422,
        'Bot chưa truy cập được nhóm hoặc ID trò chuyện Telegram này; hãy thêm Bot vào nhóm hoặc gửi /start trước',
      );
    }
    return new DomainError(
      'TELEGRAM_CHECK_FAILED',
      503,
      'Không kiểm tra được kết nối Telegram lúc này; hãy thử lại sau',
    );
  }
  return new DomainError(
    'TELEGRAM_CHECK_FAILED',
    503,
    'Không kiểm tra được kết nối Telegram lúc này; hãy thử lại sau',
  );
}

export async function saveHrChatChannel(
  deps: HrChatDeps,
  scope: HrChatScope,
  input: HrChatSaveInput,
): Promise<HrChatChannel> {
  requireOrgAdmin(scope.role);
  if (!(await deps.runtime.appOn(scope.orgId, 'hr', { fresh: true }))) {
    throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Nhân sự đang tắt cho tổ chức này', { module: 'hr' });
  }
  (deps.saves ?? defaultSaves).take(`${scope.orgId}:${scope.actor.userId}`);

  if (input.kind === 'ludy_messenger') {
    if (!deps.runtime.installed('messenger') || !(await deps.runtime.appOn(scope.orgId, 'messenger', { fresh: true }))) {
      throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Ludy Messenger đang tắt cho tổ chức này', { module: 'messenger' });
    }
    let messengerChannel: MessengerChannelView;
    try {
      messengerChannel = await deps.runtime.query<MessengerChannelView>(
        'messenger.channel.get',
        { channelId: input.messengerChannelId },
        { actor: scope.actor, orgId: scope.orgId },
      );
    } catch (error) {
      if (error instanceof DomainError && error.code === 'NOT_FOUND') {
        throw new DomainError(
          'HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND',
          404,
          'Không tìm thấy kênh Ludy Messenger hoặc bạn chưa có quyền truy cập kênh này',
        );
      }
      throw error;
    }
    if (messengerChannel.kind === 'dm') {
      throw new DomainError(
        'HR_CHAT_MESSENGER_CHANNEL_KIND_INVALID',
        422,
        'Chỉ hỗ trợ kết nối kênh nhóm công khai hoặc riêng tư trên Ludy Messenger',
      );
    }
    if (messengerChannel.archivedAt !== null) {
      throw new DomainError(
        'HR_CHAT_MESSENGER_CHANNEL_ARCHIVED',
        409,
        'Không thể kết nối kênh Ludy Messenger đã lưu trữ',
      );
    }

    const id = randomUUID();
    return deps.runtime.execute<HrChatChannel>(
      'hr.chat.channel_save',
      {
        id,
        kind: 'ludy_messenger',
        label: input.label,
        messengerChannelId: input.messengerChannelId,
      },
      { actor: scope.actor, orgId: scope.orgId },
    );
  }

  if (!deps.broker || deps.broker.id === 'none') throw NO_KEY();

  let payloadSecret: string;
  if (input.kind === 'telegram') {
    try {
      const checked = await checkTelegramChat(
        telegramChatLogin({ botToken: input.botToken, chatId: input.chatId }),
        deps.fetch,
      );
      payloadSecret = JSON.stringify({
        kind: 'telegram',
        botToken: checked.target.botToken,
        chatId: checked.target.chatId,
      });
    } catch (error) {
      throw mapTelegramSaveError(error);
    }
  } else if (input.kind === 'slack') {
    const parsed = parseMinutesUrl('slack', input.webhookUrl);
    if (!parsed) {
      throw new DomainError(
        'HR_CHAT_URL_INVALID',
        422,
        'Hãy dán địa chỉ Slack Incoming Webhook hợp lệ, dạng https://hooks.slack.com/services/...',
      );
    }
    payloadSecret = JSON.stringify({
      kind: 'slack',
      webhookUrl: parsed.url,
    });
  } else {
    const oaAccessToken = input.oaAccessToken.trim();
    const hasUnsafeChar = [...oaAccessToken].some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    });
    if (oaAccessToken.length < 10 || oaAccessToken.length > 1024 || hasUnsafeChar) {
      throw new DomainError(
        'HR_CHAT_ZALO_TOKEN_INVALID',
        422,
        'Mã truy cập Zalo OA không hợp lệ',
      );
    }
    const oaId = input.oaId?.trim();
    payloadSecret = JSON.stringify({
      kind: 'zalo_oa',
      oaAccessToken,
      ...(oaId ? { oaId } : {}),
    });
  }

  const id = randomUUID();
  const sealed = deps.broker.seal(payloadSecret, {
    orgId: scope.orgId,
    provider: HR_CHAT_PROVIDER,
    externalAccountId: id,
  });

  return deps.runtime.execute<HrChatChannel>(
    'hr.chat.channel_save',
    {
      id,
      kind: input.kind,
      label: input.label,
      keyId: sealed.keyId,
      envelope: Buffer.from(sealed.envelope).toString('base64'),
    },
    { actor: scope.actor, orgId: scope.orgId },
  );
}

export async function testHrChatChannel(
  deps: HrChatDeps,
  scope: HrChatScope,
  input: HrChatTestInput,
): Promise<HrChatTestResult> {
  requireOrgAdmin(scope.role);
  if (!(await deps.runtime.appOn(scope.orgId, 'hr', { fresh: true }))) {
    throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Nhân sự đang tắt cho tổ chức này', { module: 'hr' });
  }
  (deps.tests ?? defaultTests).take(`${scope.orgId}:${scope.actor.userId}`);

  const deepLinkPath = buildHrDeepLinkPath(scope.orgSlug, '/hr/my');
  if (!deepLinkPath) {
    throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
  }

  let recipientUserId: string | null = null;
  const listed = await deps.runtime.query<HrChatChannelListResult>(
    'hr.chat.channels',
    {},
    { actor: scope.actor, orgId: scope.orgId },
  );
  const targetChannel = listed.channels.find((c) => c.id === input.channelId);
  if (targetChannel?.kind !== 'ludy_messenger' && (!deps.broker || deps.broker.id === 'none')) {
    throw NO_KEY();
  }
  if (targetChannel?.kind === 'zalo_oa') {
    const selfState = await deps.runtime.query<HrSelfChatLinkState>(
      'hr.self.chat_link.get',
      {},
      { actor: scope.actor, orgId: scope.orgId },
    );
    if (selfState.activeLink?.channelId !== input.channelId) {
      throw new DomainError(
        'HR_CHAT_ZALO_TEST_REQUIRES_LINK',
        422,
        'Hãy liên kết mã người nhận Zalo OA của bạn tại /hr/my trước khi gửi tin nhắn thử nghiệm',
      );
    }
    recipientUserId = scope.actor.userId;
  }

  const queued = await deps.runtime.execute<{
    deliveryId: string;
    status: HrChatDeliveryStatus;
    deduplicated: boolean;
  }>(
    'hr.chat.enqueue',
    {
      channelId: input.channelId,
      recipientUserId,
      kind: 'test',
      dedupeKey: `hr-chat-test:${input.channelId}:${randomUUID()}`,
      deepLinkPath,
      summaryMeta: {
        event: 'test',
        title: 'Ludy HR: Thong bao thu nghiem ket noi kenh thanh cong',
      },
    },
    { actor: scope.actor, orgId: scope.orgId },
  );

  return {
    ok: true,
    deliveryId: queued.deliveryId,
    status: queued.status,
    message: 'Đã đưa tin nhắn thử nghiệm vào hàng đợi gửi.',
  };
}
