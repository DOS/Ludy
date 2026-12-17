// SPDX-License-Identifier: AGPL-3.0-only
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ludyWorkspace', {
  setBadgeCount: (count) => {
    if (typeof count === 'number' && count >= 0 && Number.isInteger(count)) {
      ipcRenderer.send('workspace-set-badge-count', count);
    }
  },
  showNotification: (title, options) => {
    if (typeof title !== 'string') return;
    const safeOptions = {};
    if (options && typeof options === 'object') {
      if (typeof options.body === 'string') safeOptions.body = options.body;
      if (typeof options.tag === 'string') safeOptions.tag = options.tag;
      if (typeof options.route === 'string') safeOptions.route = options.route;
    }
    ipcRenderer.send('workspace-show-notification', title, safeOptions);
  },
  onNavigateRoute: (callback) => {
    const handler = (_event, route) => callback(route);
    ipcRenderer.on('workspace-navigate-route', handler);
    return () => ipcRenderer.removeListener('workspace-navigate-route', handler);
  }
});
