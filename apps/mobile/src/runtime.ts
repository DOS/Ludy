// SPDX-License-Identifier: AGPL-3.0-only
// The app's wiring: the real ports (expo modules) into the session manager and the step-up gate, and the one QueryClient. Nothing
// here has logic worth testing on its own; the logic is in auth/ and is tested with fake ports.
import { QueryCache, QueryClient } from '@tanstack/react-query';
import { createLudyClient, isMfaRequired, isOrgAccessRevoked, isUnauthenticated, requestHeaders, type LudyClient } from '@ludy/client';
import { createSessionManager } from './auth/session.ts';
import { createStepUpGate } from './auth/step-up.ts';
import { createVault } from './auth/vault.ts';
import { serverAllowed, serverPolicy } from './config.ts';
import { revokeCurrentSession } from './auth/revoke.ts';
import { createTranslator, deviceLocale } from './i18n.ts';
import { createMeetingAudioPlayerPort, type MeetingAudioPlayerPort } from './platform/audio-player.ts';
import { deviceAudioFilePort, deviceAudioRecorder } from './platform/audio-recorder.ts';
import { systemBrowser } from './platform/browser.ts';
import { deviceCrypto } from './platform/crypto.ts';
import { deviceLocalAuth } from './platform/local-auth.ts';
import { deviceReceiptBlobPort } from './platform/media.ts';
import { secureKeyValue } from './platform/secure-store.ts';
import { createApprovalsCache, type ApprovalsCache } from './screens/approvals/cache.ts';
import { createCaptureQueueStore, type CaptureQueueStore } from './screens/capture/queue.ts';
import { createCaptureQueueController, type CaptureQueueController } from './screens/capture/uploader.ts';
import { createContactsCache, type ContactsCache } from './screens/contacts/cache.ts';
import { createConversationsCache, type ConversationsCache } from './screens/conversations/cache.ts';
import { createDealsCache, type DealsCache } from './screens/deals/cache.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
  type ActiveRecordingStore,
  type HeldRecordingStore,
} from './screens/meetings/active-recording.ts';
import { createMeetingsCache, type MeetingsCache } from './screens/meetings/cache.ts';
import {
  bindTodayChecklistCacheSessionWipe,
  createTodayChecklistCache,
  registerTodayChecklistCache,
  type TodayChecklistCache,
} from './screens/meetings/today-checklist-cache.ts';
import {
  bindMomentsSearchCacheSessionWipe,
  createMomentsSearchCache,
  registerMomentsSearchCache,
  type MomentsSearchCache,
} from './screens/meetings/moments-search-cache.ts';
import {
  bindScorecardCacheSessionWipe,
  createScorecardOfflineCache,
  registerScorecardOfflineCache,
  type ScorecardOfflineCache,
} from './screens/meetings/scorecard-offline-cache.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingQueueStore,
} from './screens/meetings/recording-queue.ts';
import { createDroppedFileCleaner, createRecordingSweeper, type RecordingSweeper } from './screens/meetings/recording-sweep.ts';
import {
  createMeetingRecordingController,
  type MeetingRecordingController,
} from './screens/meetings/recording-uploader.ts';
import { createTeamworkBriefCache, type TeamworkBriefCache } from './screens/teamwork/brief-cache.ts';
import { createTeamworkCache, type TeamworkCache } from './screens/teamwork/cache.ts';
import { createTeamworkEodCache, type TeamworkEodCache } from './screens/teamwork/eod-cache.ts';
import { createTeamworkCaptureQueue, type TeamworkCaptureQueue } from './screens/teamwork/offline-queue.ts';
import {
  createTeamworkManagerApprovalsCache,
  type TeamworkManagerApprovalsCache,
} from './screens/teamwork/manager-approvals-cache.ts';
import {
  bindBoqCacheSessionWipe,
  createTeamworkBoqCache,
  type TeamworkBoqCache,
} from './screens/teamwork/boq-cache.ts';
import { sharedBoqIdempotencyStore } from './screens/teamwork/boq-model.ts';
import { sharedSubcontractsIdempotencyStore } from './screens/teamwork/subcontracts-model.ts';
import {
  bindMaterialReceiptsQueueSessionWipe,
  createTeamworkMaterialReceiptsQueue,
  sharedMaterialReceiptsIdempotencyStore,
  type TeamworkMaterialReceiptsQueue,
} from './screens/teamwork/materials-model.ts';
import {
  bindPunchHandoverQueueSessionWipe,
  createTeamworkPunchHandoverQueue,
  sharedPunchHandoverIdempotencyStore,
  type TeamworkPunchHandoverQueue,
} from './screens/teamwork/punch-handover-model.ts';
import {
  bindEquipmentQueueSessionWipe,
  createTeamworkEquipmentQueue,
  sharedEquipmentIdempotencyStore,
  type TeamworkEquipmentQueue,
} from './screens/teamwork/equipment-model.ts';
import {
  bindDrawingsSessionWipe,
  createTeamworkDrawingsCache,
  createTeamworkDrawingsQueue,
  type TeamworkDrawingsCache,
  type TeamworkDrawingsQueue,
} from './screens/teamwork/drawings-model.ts';
import {
  bindFieldOpsCacheSessionWipe,
  createTeamworkFieldOpsCache,
  type TeamworkFieldOpsCache,
} from './screens/teamwork/field-ops-cache.ts';
import { sharedFieldOpsIdempotencyStore } from './screens/teamwork/field-ops-model.ts';
import {
  bindSnagsWarrantyCacheSessionWipe,
  createTeamworkSnagsWarrantyCache,
  type TeamworkSnagsWarrantyCache,
} from './screens/teamwork/snags-warranty-cache.ts';
import { sharedSnagsWarrantyIdempotencyStore } from './screens/teamwork/snags-warranty-model.ts';
import {
  bindProofsCacheSessionWipe,
  createTeamworkProofsCache,
  type TeamworkProofsCache,
} from './screens/teamwork/proofs-cache.ts';
import { sharedProofsIdempotencyStore } from './screens/teamwork/proofs-model.ts';
import {
  bindSiteLogsCacheSessionWipe,
  createTeamworkSiteLogsCache,
  type TeamworkSiteLogsCache,
} from './screens/teamwork/site-logs-cache.ts';
import { sharedSiteLogsIdempotencyStore } from './screens/teamwork/site-logs-model.ts';
import {
  createSiteLogPhotoUploadController,
  createTeamworkSiteLogPhotoQueue,
  type SiteLogPhotoUploadController,
  type TeamworkSiteLogPhotoQueue,
} from './screens/teamwork/site-log-photo-queue.ts';
import {
  createTeamworkProjectsCache,
  type TeamworkProjectsCache,
} from './screens/teamwork/projects-cache.ts';
import {
  createTeamworkSopCache,
  type TeamworkSopCache,
} from './screens/teamwork/sop-cache.ts';
import {
  createTeamworkPhotoQueue,
  type TeamworkPhotoQueue,
} from './screens/teamwork/photo-queue.ts';
import {
  createTaskPhotoUploadController,
  type TaskPhotoUploadController,
} from './screens/teamwork/task-photo-uploader.ts';
import {
  createTeamworkTimeQueue,
  type TeamworkTimeQueue,
} from './screens/teamwork/time-queue.ts';

export const locale = deviceLocale();
export const t = createTranslator(locale);
export const approvalsCache: ApprovalsCache = createApprovalsCache(secureKeyValue);
export const contactsCache: ContactsCache = createContactsCache(secureKeyValue);
export const conversationsCache: ConversationsCache = createConversationsCache(secureKeyValue);
export const dealsCache: DealsCache = createDealsCache(secureKeyValue);
const rawMeetingsCache: MeetingsCache = createMeetingsCache(secureKeyValue);
export const todayChecklistCache: TodayChecklistCache = createTodayChecklistCache(secureKeyValue);
registerTodayChecklistCache(todayChecklistCache);
export const momentsSearchCache: MomentsSearchCache = createMomentsSearchCache(secureKeyValue);
registerMomentsSearchCache(momentsSearchCache);
export const scorecardOfflineCache: ScorecardOfflineCache = createScorecardOfflineCache(secureKeyValue);
registerScorecardOfflineCache(scorecardOfflineCache);
export const meetingsCache: MeetingsCache = {
  ...rawMeetingsCache,
  evictMeeting: async (params) => {
    await Promise.all([
      rawMeetingsCache.evictMeeting(params),
      momentsSearchCache.evictMeeting({
        serverUrl: params.serverUrl,
        orgSlug: params.orgSlug,
        userId: params.userId,
        meetingId: params.meetingId,
      }),
      scorecardOfflineCache.evictMeeting({
        serverUrl: params.serverUrl,
        orgSlug: params.orgSlug,
        userId: params.userId,
        meetingId: params.meetingId,
      }),
    ]);
  },
  clearScope: async (params) => {
    await Promise.all([
      rawMeetingsCache.clearScope(params),
      todayChecklistCache.clearScope(params),
      momentsSearchCache.clearScope(params),
      scorecardOfflineCache.clearScope(params),
    ]);
  },
  clear: async () => {
    await Promise.all([
      rawMeetingsCache.clear(),
      todayChecklistCache.clear(),
      momentsSearchCache.clear(),
      scorecardOfflineCache.clear(),
    ]);
  },
};
export const teamworkCache: TeamworkCache = createTeamworkCache(secureKeyValue);
export const teamworkBriefCache: TeamworkBriefCache = createTeamworkBriefCache(secureKeyValue);
export const teamworkEodCache: TeamworkEodCache = createTeamworkEodCache(secureKeyValue);
export const teamworkProjectsCache: TeamworkProjectsCache = createTeamworkProjectsCache(secureKeyValue);
export const teamworkBoqCache: TeamworkBoqCache = createTeamworkBoqCache(secureKeyValue);
export const teamworkFieldOpsCache: TeamworkFieldOpsCache = createTeamworkFieldOpsCache(secureKeyValue);
export const teamworkSnagsWarrantyCache: TeamworkSnagsWarrantyCache =
  createTeamworkSnagsWarrantyCache(secureKeyValue);
export const teamworkProofsCache: TeamworkProofsCache =
  createTeamworkProofsCache(secureKeyValue);
export const teamworkSiteLogsCache: TeamworkSiteLogsCache =
  createTeamworkSiteLogsCache(secureKeyValue);
export const teamworkSiteLogPhotoQueue: TeamworkSiteLogPhotoQueue =
  createTeamworkSiteLogPhotoQueue(secureKeyValue);
export const teamworkManagerApprovalsCache: TeamworkManagerApprovalsCache =
  createTeamworkManagerApprovalsCache(secureKeyValue);
export const teamworkSopCache: TeamworkSopCache = createTeamworkSopCache(secureKeyValue);
export const teamworkCaptureQueue: TeamworkCaptureQueue = createTeamworkCaptureQueue(secureKeyValue);
export const teamworkMaterialsQueue: TeamworkMaterialReceiptsQueue =
  createTeamworkMaterialReceiptsQueue(secureKeyValue);
export const teamworkPunchHandoverQueue: TeamworkPunchHandoverQueue =
  createTeamworkPunchHandoverQueue(secureKeyValue);
export const teamworkEquipmentQueue: TeamworkEquipmentQueue =
  createTeamworkEquipmentQueue(secureKeyValue);
export const teamworkDrawingsCache: TeamworkDrawingsCache =
  createTeamworkDrawingsCache(secureKeyValue);
export const teamworkDrawingsQueue: TeamworkDrawingsQueue =
  createTeamworkDrawingsQueue(secureKeyValue);
export const teamworkPhotoQueue: TeamworkPhotoQueue = createTeamworkPhotoQueue(secureKeyValue);
export const teamworkTimeQueue: TeamworkTimeQueue = createTeamworkTimeQueue(secureKeyValue);
export const activeRecordingStore: ActiveRecordingStore = createActiveRecordingStore();
export const heldRecordingStore: HeldRecordingStore = createHeldRecordingStore();
export const deviceAudioPlayer: MeetingAudioPlayerPort = createMeetingAudioPlayerPort({
  fetchFn: (input, init) => fetch(input, init),
  getAccessToken: () => session.accessToken(),
  isOffline: () => {
    const cur = session.state();
    return cur.status !== 'active' || Boolean(cur.readOnly);
  },
  isRecordingActive: () => activeRecordingStore.get() !== null,
  isActive: (scope) => {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      cur.serverUrl === scope.serverUrl &&
      cur.orgSlug === scope.orgSlug
    );
  },
  onKernelError: (error) => {
    void session.reportKernelError(error);
  },
});
export const captureQueueStore: CaptureQueueStore = createCaptureQueueStore(secureKeyValue);
// An uploaded entry the queue drops to make room takes its audio file with it, unless an entry of any account still names that file or the queue cannot be read to tell.
const droppedFiles = createDroppedFileCleaner({
  snapshot: () => meetingRecordingQueueStore.snapshot(),
  deleteFile: (uri) => deviceAudioRecorder.deleteLocalFile(uri),
  // Read only when a drop is reported, after the module has finished loading.
  heldUris: () => {
    const uri = heldRecordingStore.get()?.asset.uri;
    return uri ? [uri] : [];
  },
  isBusy: () => activeRecordingStore.get() !== null || meetingRecordingController.isBusy(),
});
export const meetingRecordingQueueStore: MeetingRecordingQueueStore = createMeetingRecordingQueueStore(secureKeyValue, {
  onDropped: (items) => droppedFiles(items),
});

// Inlined by Expo at build time; public settings, never secrets (config.ts serverPolicy).
export const SERVER_POLICY = serverPolicy(process.env['EXPO_PUBLIC_LUDY_URL'], process.env['EXPO_PUBLIC_LUDY_CUSTOM_SERVER']);

export const session = createSessionManager({
  vault: createVault(secureKeyValue),
  crypto: deviceCrypto,
  browser: systemBrowser,
  localAuth: deviceLocalAuth,
  fetchFn: (input, init) => fetch(input, init),
  now: () => Date.now(),
  unlockPrompt: t('lock.prompt'),
  serverAllowed: (serverUrl) => serverAllowed(SERVER_POLICY, serverUrl),
  // Ends the session on the server before the phone forgets it (auth/revoke.ts).
  revokeOnServer: async (accessToken) => {
    const state = session.state();
    if (state.status === 'active') await revokeCurrentSession(state.serverUrl, accessToken);
  },
});

bindFieldOpsCacheSessionWipe(session, teamworkFieldOpsCache, () => {
  sharedFieldOpsIdempotencyStore.clearAll();
});

bindSnagsWarrantyCacheSessionWipe(session, teamworkSnagsWarrantyCache, () => {
  sharedSnagsWarrantyIdempotencyStore.clearAll();
});

bindBoqCacheSessionWipe(session, teamworkBoqCache, () => {
  sharedBoqIdempotencyStore.clearAll();
  sharedSubcontractsIdempotencyStore.clearAll();
});

bindProofsCacheSessionWipe(session, teamworkProofsCache, () => {
  sharedProofsIdempotencyStore.clearAll();
});

bindTodayChecklistCacheSessionWipe(session, todayChecklistCache);
bindMomentsSearchCacheSessionWipe(session, momentsSearchCache);
bindScorecardCacheSessionWipe(session, scorecardOfflineCache);

export const stepUp = createStepUpGate({
  localAuth: deviceLocalAuth,
  now: () => Date.now(),
  serverStepUp: () => session.stepUpMfa(),
});

export const captureController: CaptureQueueController = createCaptureQueueController({
  store: captureQueueStore,
  crypto: deviceCrypto,
  blobPort: deviceReceiptBlobPort,
  fetchFn: (input, init) => fetch(input, init),
  getAccessToken: () => session.accessToken(),
  now: () => Date.now(),
  onKernelError: (error) => {
    void session.reportKernelError(error);
  },
  isScopeActive: (scope) => {
    const cur = session.state();
    if (cur.status !== 'active' || cur.serverUrl !== scope.serverUrl || cur.orgSlug !== scope.orgSlug) {
      return false;
    }
    const bound = session.boundUserId();
    return bound === null || bound === scope.userId;
  },
});

export const meetingRecordingController: MeetingRecordingController = createMeetingRecordingController({
  store: meetingRecordingQueueStore,
  crypto: deviceCrypto,
  createClient: (serverUrl, orgSlug, accessToken) =>
    createLudyClient({
      origin: serverUrl,
      headers: () => requestHeaders(accessToken, orgSlug),
    }),
  blobPort: deviceReceiptBlobPort,
  deleteLocalFile: (uri) => deviceAudioRecorder.deleteLocalFile(uri),
  streamLocalFileInFormData: true,
  fetchFn: (input, init) => fetch(input, init),
  getAccessToken: () => session.accessToken(),
  now: () => Date.now(),
  onKernelError: (error) => {
    void session.reportKernelError(error);
  },
  isScopeActive: (scope) => {
    const cur = session.state();
    if (cur.status !== 'active' || cur.serverUrl !== scope.serverUrl || cur.orgSlug !== scope.orgSlug) {
      return false;
    }
    const bound = session.boundUserId();
    return bound === null || bound === scope.userId;
  },
});

export const teamworkPhotoController: TaskPhotoUploadController = createTaskPhotoUploadController({
  store: teamworkPhotoQueue,
  crypto: deviceCrypto,
  createClient: (serverUrl, orgSlug, accessToken) =>
    createLudyClient({
      origin: serverUrl,
      headers: () => requestHeaders(accessToken, orgSlug),
    }),
  blobPort: deviceReceiptBlobPort,
  fetchFn: (input, init) => fetch(input, init),
  getAccessToken: () => session.accessToken(),
  now: () => Date.now(),
  onKernelError: (error) => {
    void session.reportKernelError(error);
  },
  isScopeActive: (scope) => {
    const cur = session.state();
    if (cur.status !== 'active' || cur.serverUrl !== scope.serverUrl || cur.orgSlug !== scope.orgSlug) {
      return false;
    }
    const bound = session.boundUserId();
    return bound === null || bound === scope.userId;
  },
});

export const teamworkSiteLogPhotoController: SiteLogPhotoUploadController =
  createSiteLogPhotoUploadController({
    store: teamworkSiteLogPhotoQueue,
    crypto: deviceCrypto,
    createClient: (serverUrl, orgSlug, accessToken) =>
      createLudyClient({
        origin: serverUrl,
        headers: () => requestHeaders(accessToken, orgSlug),
      }),
    blobPort: deviceReceiptBlobPort,
    fetchFn: (input, init) => fetch(input, init),
    getAccessToken: () => session.accessToken(),
    now: () => Date.now(),
    onKernelError: (error) => {
      void session.reportKernelError(error);
    },
    isScopeActive: (scope) => {
      const cur = session.state();
      if (
        cur.status !== 'active' ||
        cur.serverUrl !== scope.serverUrl ||
        cur.orgSlug !== scope.orgSlug
      ) {
        return false;
      }
      const bound = session.boundUserId();
      return bound === null || bound === scope.userId;
    },
  });

bindSiteLogsCacheSessionWipe(session, teamworkSiteLogsCache, () => {
  sharedSiteLogsIdempotencyStore.clearAll();
  void teamworkSiteLogPhotoController.clearAll();
});

bindMaterialReceiptsQueueSessionWipe(session, teamworkMaterialsQueue, () => {
  sharedMaterialReceiptsIdempotencyStore.clearAll();
});

bindPunchHandoverQueueSessionWipe(session, teamworkPunchHandoverQueue, () => {
  sharedPunchHandoverIdempotencyStore.clearAll();
});

bindEquipmentQueueSessionWipe(session, teamworkEquipmentQueue, () => {
  sharedEquipmentIdempotencyStore.clearAll();
});

bindDrawingsSessionWipe(session, teamworkDrawingsCache, teamworkDrawingsQueue);

// What the phone keeps of a recording once the queue is done with it: failed entries expire after 7 days, and a file no entry names goes after a grace period (#5867).
export const meetingRecordingSweeper: RecordingSweeper = createRecordingSweeper({
  store: meetingRecordingQueueStore,
  port: deviceAudioFilePort,
  isBusy: () => activeRecordingStore.get() !== null || meetingRecordingController.isBusy(),
  onChanged: () => meetingRecordingController.refresh(),
  heldUris: () => {
    const uri = heldRecordingStore.get()?.asset.uri;
    return uri ? [uri] : [];
  },
});

// A request refused because the session is over signs the phone out; the other refusals are the screen's to show.
export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (error) => void session.reportKernelError(error) }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, error) => !isUnauthenticated(error) && !isMfaRequired(error) && !isOrgAccessRevoked(error) && count < 1,
    },
  },
});

// The kernel's client for the session this phone holds. The address is the one stored with the session and the token is asked
// for on every request, so a refreshed token is used at once and no token is kept here.
export function clientFor(serverUrl: string): LudyClient {
  return createLudyClient({
    origin: serverUrl,
    headers: async () => {
      const state = session.state();
      const token = await session.accessToken();
      // No token (a refresh that did not work, a lock): the request is not sent. Sent without one, the kernel would answer 401 and
      // the phone would sign out a session that is still good.
      if (!token) throw new Error('no session token');
      return requestHeaders(token, state.status === 'active' ? state.orgSlug : null);
    },
  });
}
