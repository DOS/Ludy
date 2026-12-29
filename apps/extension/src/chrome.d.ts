// SPDX-License-Identifier: AGPL-3.0-only
// The few `chrome.*` calls the extension makes, typed by hand so the package carries no third-party dependency
// (ADR-0047 point 10: dependencies pinned and few). Add a member here only when the code uses it.
declare namespace chrome {
  namespace runtime {
    const id: string | undefined;
    const lastError: { message?: string } | undefined;
    function getURL(path: string): string;
    function getManifest(): {
      name?: string;
      description?: string;
      version: string;
      permissions?: string[];
      optional_permissions?: string[];
      optional_host_permissions?: string[];
      host_permissions?: string[];
      web_accessible_resources?: Array<{ resources?: string[]; matches?: string[] }>;
      icons?: Record<string, string>;
    };
    interface MessageSender {
      id?: string;
      tab?: chrome.tabs.Tab;
      url?: string;
      frameId?: number;
    }
    function sendMessage(message: unknown): Promise<unknown>;
    const onMessage: {
      addListener(listener: (message: unknown, sender: MessageSender, sendResponse: (response?: unknown) => void) => boolean | void): void;
      removeListener(listener: (message: unknown, sender: MessageSender, sendResponse: (response?: unknown) => void) => boolean | void): void;
    };
    const onStartup:
      | {
          addListener(listener: () => void): void;
        }
      | undefined;
    const onInstalled:
      | {
          addListener(listener: (details: { reason?: string }) => void): void;
        }
      | undefined;
    function getContexts(filter: { contextTypes: string[] }): Promise<unknown[]>;
  }
  namespace i18n {
    function getUILanguage(): string;
  }
  namespace storage {
    interface Area {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
      clear(): Promise<void>;
      // Who may read the area (Chrome 102+, no permission needed): 'TRUSTED_CONTEXTS' keeps content scripts out.
      setAccessLevel(options: { accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }): Promise<void>;
    }
    const local: Area;
    // Kept in memory for the browser session, readable by the extension's own pages only (not by content scripts).
    const session: Area;
    const onChanged: {
      addListener(listener: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void): void;
      removeListener(listener: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void): void;
    };
  }
  namespace identity {
    function launchWebAuthFlow(details: { url: string; interactive: boolean }): Promise<string | undefined>;
    function getRedirectURL(path?: string): string;
  }
  namespace permissions {
    interface Permissions {
      permissions?: string[];
      origins?: string[];
    }
    function contains(request: Permissions): Promise<boolean>;
    function request(request: Permissions): Promise<boolean>;
    function remove(request: Permissions): Promise<boolean>;
    const onAdded: { addListener(listener: (permissions: Permissions) => void): void };
    const onRemoved: { addListener(listener: (permissions: Permissions) => void): void };
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
      active?: boolean;
      windowId?: number;
    }
    function query(query: { active: boolean; currentWindow?: boolean; lastFocusedWindow?: boolean }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function sendMessage(tabId: number, message: unknown): Promise<unknown>;
    function create(properties: { url: string }): Promise<Tab>;
    // The tab of the extension page that asks, and closing a tab: neither needs the `tabs` permission.
    function getCurrent(): Promise<Tab | undefined>;
    function remove(tabId: number): Promise<void>;
    const onUpdated: {
      addListener(listener: (tabId: number, changeInfo: { url?: string; title?: string; status?: string }, tab: Tab) => void): void;
    };
    const onActivated: {
      addListener(listener: (activeInfo: { tabId: number; windowId: number }) => void): void;
    };
    const onRemoved: {
      addListener(listener: (tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void): void;
    };
  }
  namespace windows {
    const WINDOW_ID_NONE: number;
    const onFocusChanged: {
      addListener(listener: (windowId: number) => void): void;
    };
  }
  namespace scripting {
    interface InjectionResult<T = unknown> {
      result?: T;
    }
    function executeScript<Args extends unknown[], Result>(injection: {
      target: { tabId: number };
      func: (...args: Args) => Result;
      args?: Args;
    }): Promise<Array<InjectionResult<Result>>>;
  }
  namespace tabCapture {
    function getMediaStreamId(options: { targetTabId: number }): Promise<string>;
  }
  namespace offscreen {
    function createDocument(parameters: { url: string; reasons: string[]; justification: string }): Promise<void>;
    function closeDocument(): Promise<void>;
  }
  namespace action {
    function setBadgeText(details: { text: string }): Promise<void>;
    function getBadgeText(details: object): Promise<string>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
    function setTitle(details: { title: string }): Promise<void>;
    const openPopup: (() => Promise<void>) | undefined;
  }
}
