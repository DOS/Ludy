// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed CommonJS preload for Ludy Desktop's local Consent Window, Recording Pill, and hidden Capture Worker.
// Runs with contextIsolation: true and sandbox: true; exposes only typed IPC methods with zero Node/token/network access.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ludyDesktopBridge', {
  consentInit: () => ipcRenderer.invoke('desktop-capture:consent-init'),
  consentRefreshWindows: () => ipcRenderer.invoke('desktop-capture:refresh-windows'),
  consentRefreshAgenda: () => ipcRenderer.invoke('desktop-capture:refresh-agenda'),
  consentRefreshLinkTargets: () => ipcRenderer.invoke('desktop-capture:refresh-link-targets'),
  consentCopyNotice: (language) => ipcRenderer.invoke('desktop-capture:copy-notice', language),
  consentStart: (draft) => ipcRenderer.invoke('desktop-capture:start', draft),
  consentCancel: () => ipcRenderer.invoke('desktop-capture:cancel'),
  openMacAudioSettings: () => ipcRenderer.invoke('desktop-capture:open-mac-audio-settings'),
  onConsentState: (cb) => {
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('desktop-capture:consent-state', listener);
    return () => ipcRenderer.removeListener('desktop-capture:consent-state', listener);
  },

  pillInit: () => ipcRenderer.invoke('desktop-capture:pill-init'),
  pillPause: () => ipcRenderer.invoke('desktop-capture:pause'),
  pillResume: () => ipcRenderer.invoke('desktop-capture:resume'),
  pillStop: () => ipcRenderer.invoke('desktop-capture:stop'),
  pillDetachEvent: () => ipcRenderer.invoke('desktop-capture:pill-detach-event'),
  pillBookmark: () => ipcRenderer.invoke('desktop-capture:pill-bookmark'),
  pillQuickNote: (text, elapsedSeconds) => ipcRenderer.invoke('desktop-capture:pill-quick-note', text, elapsedSeconds),
  pillSetExpanded: (expanded) => ipcRenderer.invoke('desktop-capture:pill-set-expanded', expanded),
  onPillUpdate: (cb) => {
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('desktop-capture:pill-update', listener);
    return () => ipcRenderer.removeListener('desktop-capture:pill-update', listener);
  },
  onPillFocusNote: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('desktop-capture:pill-focus-note', listener);
    return () => ipcRenderer.removeListener('desktop-capture:pill-focus-note', listener);
  },

  onWorkerStart: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('desktop-capture:worker-start', listener);
    return () => ipcRenderer.removeListener('desktop-capture:worker-start', listener);
  },
  onWorkerStop: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('desktop-capture:worker-stop', listener);
    return () => ipcRenderer.removeListener('desktop-capture:worker-stop', listener);
  },
  onWorkerPause: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('desktop-capture:worker-pause', listener);
    return () => ipcRenderer.removeListener('desktop-capture:worker-pause', listener);
  },
  onWorkerResume: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('desktop-capture:worker-resume', listener);
    return () => ipcRenderer.removeListener('desktop-capture:worker-resume', listener);
  },
  onWorkerPcm: (cb) => {
    const listener = (_event, buffer) => cb(buffer);
    ipcRenderer.on('desktop-capture:worker-pcm', listener);
    return () => ipcRenderer.removeListener('desktop-capture:worker-pcm', listener);
  },
  workerReady: (result) => ipcRenderer.send('desktop-capture:worker-ready', result),
  workerStopped: () => ipcRenderer.send('desktop-capture:worker-stopped'),
  workerChunk: (chunk) => ipcRenderer.send('desktop-capture:worker-chunk', chunk),
  workerLevels: (levels) => ipcRenderer.send('desktop-capture:worker-levels', levels),
  workerUnexpectedEnd: (reason) => ipcRenderer.send('desktop-capture:worker-ended', reason),

  quickAddInit: () => ipcRenderer.invoke('desktop:quick-add-init'),
  quickAddSubmit: (draft) => ipcRenderer.invoke('desktop:quick-add-submit', draft),
  quickAddClose: () => ipcRenderer.invoke('desktop:quick-add-close'),
  quickAddOpenSettings: () => ipcRenderer.invoke('desktop:quick-add-open-settings'),
  onQuickAddState: (cb) => {
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('desktop:quick-add-state', listener);
    return () => ipcRenderer.removeListener('desktop:quick-add-state', listener);
  },

  settingsInit: () => ipcRenderer.invoke('desktop:settings-init'),
  settingsSave: (patch) => ipcRenderer.invoke('desktop:settings-save', patch),
  settingsOpenWebNotifications: () => ipcRenderer.invoke('desktop:settings-open-web-notifications'),
  settingsReconnect: () => ipcRenderer.invoke('desktop:settings-reconnect'),
  settingsClose: () => ipcRenderer.invoke('desktop:settings-close'),
  onSettingsState: (cb) => {
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('desktop:settings-state', listener);
    return () => ipcRenderer.removeListener('desktop:settings-state', listener);
  },

  homeInit: () => ipcRenderer.invoke('desktop:home-init'),
  homeAction: (id) => ipcRenderer.invoke('desktop:home-action', id),
  homeRefreshAgenda: () => ipcRenderer.invoke('desktop:home-refresh-agenda'),
  homeRefreshRecent: () => ipcRenderer.invoke('desktop:home-refresh-recent'),
  homeRecordEvent: (eventId) => ipcRenderer.invoke('desktop:home-record-event', eventId),
  homeOpenPrepMeeting: (meetingId) => ipcRenderer.invoke('desktop:home-open-prep-meeting', meetingId),
  homeOpenRecentMeeting: (meetingId) => ipcRenderer.invoke('desktop:home-open-recent-meeting', meetingId),
  homeRefreshPermissions: () => ipcRenderer.invoke('desktop:home-refresh-permissions'),
  homeRequestMacMic: () => ipcRenderer.invoke('desktop:home-request-mac-mic'),
  homeOpenMacSettings: (target) => ipcRenderer.invoke('desktop:home-open-mac-settings', target),
  onHomeState: (cb) => {
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('desktop:home-state', listener);
    return () => ipcRenderer.removeListener('desktop:home-state', listener);
  },
});
