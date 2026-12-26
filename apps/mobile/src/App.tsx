// SPDX-License-Identifier: AGPL-3.0-only
// The root of the app: which screen the session state calls for, and the rules that follow the phone's own events (issue #4880).
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { ActivityIndicator, AppState, View } from 'react-native';
import { shouldAutoLock } from './auth/auto-lock.ts';
import { deviceAudioRecorder } from './platform/audio-recorder.ts';
import {
  activeRecordingStore,
  approvalsCache,
  captureController,
  contactsCache,
  conversationsCache,
  dealsCache,
  deviceAudioPlayer,
  heldRecordingStore,
  meetingRecordingController,
  meetingRecordingSweeper,
  meetingsCache,
  queryClient,
  session,
  stepUp,
  teamworkBriefCache,
  teamworkBoqCache,
  teamworkCache,
  teamworkCaptureQueue,
  teamworkMaterialsQueue,
  teamworkPunchHandoverQueue,
  teamworkEquipmentQueue,
  teamworkDrawingsCache,
  teamworkDrawingsQueue,
  teamworkEodCache,
  teamworkFieldOpsCache,
  teamworkProofsCache,
  teamworkSiteLogPhotoController,
  teamworkSiteLogsCache,
  teamworkSnagsWarrantyCache,
  teamworkManagerApprovalsCache,
  teamworkPhotoController,
  teamworkProjectsCache,
  teamworkSopCache,
  teamworkTimeQueue,
} from './runtime.ts';
import { wipeLocalMobileData } from './screens/account/model.ts';
import { sharedMaterialReceiptsIdempotencyStore } from './screens/teamwork/materials-model.ts';
import { sharedPunchHandoverIdempotencyStore } from './screens/teamwork/punch-handover-model.ts';
import { sharedEquipmentIdempotencyStore } from './screens/teamwork/equipment-model.ts';
import { sharedDrawingsIdempotencyStore } from './screens/teamwork/drawings-model.ts';
import { clearDeploymentAiCache } from './screens/conversations/model.ts';
import { wipeVyAndMessengerQueries } from './screens/vy/model.ts';
import { HomeScreen, LockScreen, SignInScreen } from './ui/screens.tsx';
import { usePalette } from './ui/theme.ts';

// A recording the queue refused belongs to the account that made it: when the session ends its audio file goes with it, as the queued audio does (wipeLocalMobileData). An org switch or a lock keeps it: the member saves it when back in that org, or discards it.
function releaseHeldRecording(): void {
  const held = heldRecordingStore.get();
  heldRecordingStore.clear();
  if (held?.asset.uri) void deviceAudioRecorder.deleteLocalFile(held.asset.uri).catch(() => undefined);
}

export default function App() {
  const state = useSyncExternalStore(session.subscribe, session.state);
  const palette = usePalette();
  const backgroundedAt = useRef<number | null>(null);

  useEffect(() => {
    void session.start();
  }, []);

  // Once the member is in: failed recordings past their 7 days, and audio files no queue entry names, are cleaned (waits while a recording is made or sent).
  useEffect(() => {
    if (state.status === 'active') void meetingRecordingSweeper.run();
  }, [state.status]);

  // Locks after a while in the background, and forgets everything a lock or a sign-out should: the step-up confirmation and the
  // cached answers of the server (they belong to the person who was signed in).
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') backgroundedAt.current = Date.now();
      if (next === 'active') {
        if (shouldAutoLock(backgroundedAt.current, Date.now())) session.lock();
        backgroundedAt.current = null;
      }
    });
    return () => subscription.remove();
  }, []);
  const activeScope = state.status === 'active' ? `${state.serverUrl}|${state.orgSlug ?? ''}` : null;
  const previousScope = useRef<string | null>(activeScope);

  useEffect(() => {
    if (state.status !== 'active') {
      stepUp.reset();
      void deviceAudioPlayer.dispose();
      queryClient.removeQueries({ queryKey: ['hr'] });
      queryClient.removeQueries({ queryKey: ['teamwork'] });
      wipeVyAndMessengerQueries((filter) => queryClient.removeQueries(filter));
      previousScope.current = null;
    } else {
      if (previousScope.current !== null && previousScope.current !== activeScope) {
        stepUp.reset();
        activeRecordingStore.clear();
        void deviceAudioRecorder.dispose();
        void deviceAudioPlayer.dispose();
        queryClient.removeQueries({ queryKey: ['contacts'] });
        queryClient.removeQueries({ queryKey: ['deals'] });
        queryClient.removeQueries({ queryKey: ['meetings'] });
        queryClient.removeQueries({ queryKey: ['hr'] });
        queryClient.removeQueries({ queryKey: ['teamwork'] });
        wipeVyAndMessengerQueries((filter) => queryClient.removeQueries(filter));
        void dealsCache.clear();
        void meetingsCache.clear();
        // Issue #10091 tenancy requirement: strictly wipe both Teamwork read cache and offline quick-capture queue on org switch so no org data lingers across tenants.
        void teamworkCache.clear();
        void teamworkBriefCache.clear();
        void teamworkEodCache.clear();
        void teamworkProjectsCache.clear();
        void teamworkBoqCache.clear();
        void teamworkFieldOpsCache.clear();
        void teamworkProofsCache.clear();
        void teamworkSiteLogsCache.clear();
        void teamworkSnagsWarrantyCache.clear();
        void teamworkManagerApprovalsCache.clear();
        void teamworkSopCache.clear();
        void teamworkCaptureQueue.clear();
        void teamworkMaterialsQueue.clear();
        sharedMaterialReceiptsIdempotencyStore.clearAll();
        void teamworkPunchHandoverQueue.clear();
        sharedPunchHandoverIdempotencyStore.clearAll();
        void teamworkEquipmentQueue.clear();
        sharedEquipmentIdempotencyStore.clearAll();
        void teamworkDrawingsCache.clear();
        void teamworkDrawingsQueue.clear();
        sharedDrawingsIdempotencyStore.clearAll();
        void teamworkPhotoController.clearAll();
        void teamworkSiteLogPhotoController.clearAll();
        void teamworkTimeQueue.clear();
      }
      previousScope.current = activeScope;
    }
    if (state.status === 'signed-out') {
      activeRecordingStore.clear();
      releaseHeldRecording();
      void deviceAudioRecorder.dispose();
      void wipeLocalMobileData({
        clearQueryCache: () => queryClient.clear(),
        clearApprovalsCache: () => approvalsCache.clear(),
        clearContactsCache: () => contactsCache.clear(),
        clearConversationsCache: () => conversationsCache.clear(),
        clearDealsCache: () => dealsCache.clear(),
        clearMeetingsCache: () => meetingsCache.clear(),
        clearMeetingRecordingQueue: () => meetingRecordingController.clearAll(),
        clearCaptureQueue: () => captureController.clearAll(),
        clearTeamworkCache: () => teamworkCache.clear(),
        clearTeamworkBriefCache: () => teamworkBriefCache.clear(),
        clearTeamworkEodCache: () => teamworkEodCache.clear(),
        clearTeamworkProjectsCache: () => teamworkProjectsCache.clear(),
        clearTeamworkBoqCache: () => teamworkBoqCache.clear(),
        clearTeamworkFieldOpsCache: () => teamworkFieldOpsCache.clear(),
        clearTeamworkSnagsWarrantyCache: () => teamworkSnagsWarrantyCache.clear(),
        clearTeamworkProofsCache: () => teamworkProofsCache.clear(),
        clearTeamworkSiteLogsCache: () => teamworkSiteLogsCache.clear(),
        clearTeamworkManagerApprovalsCache: () => teamworkManagerApprovalsCache.clear(),
        clearTeamworkSopCache: () => teamworkSopCache.clear(),
        clearTeamworkCaptureQueue: () => teamworkCaptureQueue.clear(),
        clearTeamworkMaterialsQueue: async () => {
          sharedMaterialReceiptsIdempotencyStore.clearAll();
          await teamworkMaterialsQueue.clear();
        },
        clearTeamworkPunchHandoverQueue: async () => {
          sharedPunchHandoverIdempotencyStore.clearAll();
          await teamworkPunchHandoverQueue.clear();
        },
        clearTeamworkEquipmentQueue: async () => {
          sharedEquipmentIdempotencyStore.clearAll();
          await teamworkEquipmentQueue.clear();
        },
        clearTeamworkDrawingsCache: () => teamworkDrawingsCache.clear(),
        clearTeamworkDrawingsQueue: async () => {
          sharedDrawingsIdempotencyStore.clearAll();
          await teamworkDrawingsQueue.clear();
        },
        clearTeamworkPhotoQueue: () => teamworkPhotoController.clearAll(),
        clearTeamworkSiteLogPhotoQueue: () => teamworkSiteLogPhotoController.clearAll(),
        clearTeamworkTimeQueue: () => teamworkTimeQueue.clear(),
        clearDeploymentAi: () => clearDeploymentAiCache(),
      });
    }
  }, [state.status, activeScope]);

  return (
    <QueryClientProvider client={queryClient}>
      {state.status === 'loading' ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: palette.background }}>
          <ActivityIndicator />
        </View>
      ) : state.status === 'signed-out' ? (
        <SignInScreen notice={state.notice} />
      ) : state.status === 'locked' ? (
        <LockScreen />
      ) : (
        <HomeScreen state={state} />
      )}
    </QueryClientProvider>
  );
}
