// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub provider creation/update/cancel orchestration (Epic #13354, Refs #13369, ADR-0025).
// Runs on a worker/system credential runtime (FreshCredentialDeps) so sealed OAuth tokens are only opened
// via freshCredential(), never exposed in logs, audit events, or thrown errors, and every returned joinUrl
// is strictly validated with safeProviderJoinUrl() before returning to the caller.
import {
  hasMeetingCreation,
  MeetingPlatformError,
  safeProviderJoinUrl,
  type MeetingPlatformAdapter,
  type MeetingPlatformCreated,
  type MeetingPlatformCreateInput,
  type MeetingPlatformUpdateInput,
} from '@ludy/channel';
import { canCreateMeetingsWith, type MeetingPlatformProvider } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { freshCredential, withinTimeout, type FreshCredentialDeps } from './meeting-platform-credential.ts';

const PROVIDER_CALL_TIMEOUT_MS = 12_000;

export interface MeetingHubCreateRequest {
  orgId: string;
  connectionId: string;
  provider: MeetingPlatformProvider;
  mode: 'instant' | 'scheduled';
  input: MeetingPlatformCreateInput;
  /** Optional granted scopes snapshot for defense-in-depth write-scope verification before opening credentials. */
  scopes?: readonly string[] | undefined;
}

export interface MeetingHubUpdateRequest {
  orgId: string;
  connectionId: string;
  provider: MeetingPlatformProvider;
  input: MeetingPlatformUpdateInput;
  scopes?: readonly string[] | undefined;
}

export interface MeetingHubCancelRequest {
  orgId: string;
  connectionId: string;
  provider: MeetingPlatformProvider;
  externalMeetingId: string;
  scopes?: readonly string[] | undefined;
}

export interface MeetingHubCreator {
  create(req: MeetingHubCreateRequest): Promise<MeetingPlatformCreated>;
  update(req: MeetingHubUpdateRequest): Promise<MeetingPlatformCreated>;
  cancel(req: MeetingHubCancelRequest): Promise<{ cancelled: true }>;
}

export interface MeetingHubCreatorDeps extends FreshCredentialDeps {
  adapters: Readonly<Partial<Record<string, MeetingPlatformAdapter>>>;
  callTimeoutMs?: number | undefined;
}

function mapProviderError(error: unknown): never {
  if (error instanceof DomainError) throw error;
  if (error instanceof MeetingPlatformError) {
    if (error.code === 'connection_expired') {
      throw new DomainError(
        'MEETING_PLATFORM_EXPIRED',
        409,
        'Kết nối nền tảng họp đã hết hạn hoặc bị thu hồi quyền; hãy kết nối lại để tạo phòng họp tự động',
      );
    }
    throw new DomainError(
      'MEETING_PROVIDER_UNAVAILABLE',
      503,
      'Nền tảng họp tạm thời không phản hồi; bạn có thể thử lại hoặc dùng liên kết thủ công',
    );
  }
  throw new DomainError(
    'MEETING_PROVIDER_UNAVAILABLE',
    503,
    'Không thể kết nối tới nền tảng họp; bạn có thể thử lại hoặc dùng liên kết thủ công',
  );
}

function validateCreated(provider: MeetingPlatformProvider, created: MeetingPlatformCreated): MeetingPlatformCreated {
  const safeUrl = safeProviderJoinUrl(provider, created.joinUrl);
  if (safeUrl === null) {
    throw new DomainError(
      'MEETING_PROVIDER_INVALID_URL',
      503,
      'Nền tảng họp trả về liên kết tham gia không hợp lệ',
    );
  }
  return { ...created, joinUrl: safeUrl };
}

function requireCreatorAdapter(
  deps: MeetingHubCreatorDeps,
  provider: MeetingPlatformProvider,
  scopes?: readonly string[],
) {
  if (scopes !== undefined && !canCreateMeetingsWith(provider, scopes)) {
    throw new DomainError(
      'MEETING_PLATFORM_WRITE_SCOPE_MISSING',
      409,
      'Kết nối nền tảng họp chưa được cấp quyền tạo cuộc họp; hãy kết nối lại để cấp quyền',
    );
  }
  const adapter = deps.adapters[provider];
  if (!adapter || !hasMeetingCreation(adapter)) {
    throw new DomainError(
      'MEETING_PROVIDER_CREATE_UNAVAILABLE',
      503,
      'Nền tảng họp này chưa hỗ trợ tạo phòng họp tự động trên hệ thống hiện tại',
    );
  }
  return adapter;
}

export async function createProviderMeeting(
  deps: MeetingHubCreatorDeps,
  req: MeetingHubCreateRequest,
): Promise<MeetingPlatformCreated> {
  const adapter = requireCreatorAdapter(deps, req.provider, req.scopes);
  const timeoutMs = deps.callTimeoutMs ?? PROVIDER_CALL_TIMEOUT_MS;
  try {
    const credential = await freshCredential(deps, req.orgId, req.connectionId, adapter);
    const created = await withinTimeout(
      (signal) =>
        req.mode === 'instant'
          ? adapter.createInstantMeeting(credential, req.input, signal)
          : adapter.scheduleMeeting(credential, req.input, signal),
      timeoutMs,
    );
    return validateCreated(req.provider, created);
  } catch (error: unknown) {
    mapProviderError(error);
  }
}

export async function updateProviderMeeting(
  deps: MeetingHubCreatorDeps,
  req: MeetingHubUpdateRequest,
): Promise<MeetingPlatformCreated> {
  const adapter = requireCreatorAdapter(deps, req.provider, req.scopes);
  const timeoutMs = deps.callTimeoutMs ?? PROVIDER_CALL_TIMEOUT_MS;
  try {
    const credential = await freshCredential(deps, req.orgId, req.connectionId, adapter);
    const updated = await withinTimeout(
      (signal) => adapter.updateMeeting(credential, req.input, signal),
      timeoutMs,
    );
    return validateCreated(req.provider, updated);
  } catch (error: unknown) {
    mapProviderError(error);
  }
}

export async function cancelProviderMeeting(
  deps: MeetingHubCreatorDeps,
  req: MeetingHubCancelRequest,
): Promise<{ cancelled: true }> {
  const adapter = requireCreatorAdapter(deps, req.provider, req.scopes);
  const timeoutMs = deps.callTimeoutMs ?? PROVIDER_CALL_TIMEOUT_MS;
  try {
    const credential = await freshCredential(deps, req.orgId, req.connectionId, adapter);
    return await withinTimeout(
      (signal) => adapter.cancelMeeting(credential, req.externalMeetingId, signal),
      timeoutMs,
    );
  } catch (error: unknown) {
    mapProviderError(error);
  }
}

export function createMeetingHubCreator(deps: MeetingHubCreatorDeps): MeetingHubCreator {
  return {
    create: (req) => createProviderMeeting(deps, req),
    update: (req) => updateProviderMeeting(deps, req),
    cancel: (req) => cancelProviderMeeting(deps, req),
  };
}
