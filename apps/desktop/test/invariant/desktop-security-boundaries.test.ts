// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant guardrails for Ludy Desktop fuses, packaging, renderer sandboxing, IPC/session permissions,
// and WASAPI helper boundaries (#6596). Self-contained under test/invariant/ with no imports outside Node and Vitest.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DESKTOP_ROOT = new URL('../../', import.meta.url);
const readDesktopFile = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, DESKTOP_ROOT)), 'utf8').replace(/\r\n/g, '\n');

const extractFunctionBody = (src: string, fnName: string): string | null => {
  const sigRe = new RegExp(`\\bfunction\\s+${fnName}\\s*\\([^)]*\\)\\s*(?::\\s*[^{]+)?\\{`);
  const match = sigRe.exec(src);
  if (!match) return null;
  const openIdx = match.index + match[0].length - 1;
  let depth = 0;
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(match.index, i + 1);
    }
  }
  return null;
};

describe('desktop security boundaries invariants', () => {
  it('enforces all six hardened Electron fuses in scripts/fuses.mjs and wires them into package.mjs and package-mac.mjs', () => {
    const fusesSrc = readDesktopFile('scripts/fuses.mjs');
    const winPkgSrc = readDesktopFile('scripts/package.mjs');
    const macPkgSrc = readDesktopFile('scripts/package-mac.mjs');

    expect(fusesSrc).toContain('[FuseV1Options.RunAsNode]: false');
    expect(fusesSrc).toContain('[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false');
    expect(fusesSrc).toContain('[FuseV1Options.EnableNodeCliInspectArguments]: false');
    expect(fusesSrc).toContain('[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true');
    expect(fusesSrc).toContain('[FuseV1Options.OnlyLoadAppFromAsar]: true');
    expect(fusesSrc).toContain('[FuseV1Options.GrantFileProtocolExtraPrivileges]: false');

    expect(fusesSrc).toContain("{ name: 'RunAsNode', option: FuseV1Options.RunAsNode, state: FuseState.DISABLE }");
    expect(fusesSrc).toContain('option: FuseV1Options.EnableNodeOptionsEnvironmentVariable,\n    state: FuseState.DISABLE');
    expect(fusesSrc).toContain("{ name: 'EnableNodeCliInspectArguments', option: FuseV1Options.EnableNodeCliInspectArguments, state: FuseState.DISABLE }");
    expect(fusesSrc).toContain("{ name: 'EnableEmbeddedAsarIntegrityValidation', option: FuseV1Options.EnableEmbeddedAsarIntegrityValidation, state: FuseState.ENABLE }");
    expect(fusesSrc).toContain("{ name: 'OnlyLoadAppFromAsar', option: FuseV1Options.OnlyLoadAppFromAsar, state: FuseState.ENABLE }");
    expect(fusesSrc).toContain("{ name: 'GrantFileProtocolExtraPrivileges', option: FuseV1Options.GrantFileProtocolExtraPrivileges, state: FuseState.DISABLE }");

    for (const [label, pkgSrc] of [
      ['scripts/package.mjs', winPkgSrc],
      ['scripts/package-mac.mjs', macPkgSrc],
    ] as const) {
      expect(pkgSrc, label).toContain("import { buildDesktopFusesAfterExtract, verifyDesktopFuses } from './fuses.mjs';");
      expect(pkgSrc, label).toContain('afterExtract: buildDesktopFusesAfterExtract()');
      expect(pkgSrc, label).toContain('await verifyDesktopFuses(');
      expect(pkgSrc, label).toMatch(/\basar:\s*(true|\{\s*unpackDir:\s*'bin'\s*\})/);
    }
  });

  it('locks BrowserWindow webPreferences, navigation, window-open, CSP, and preload surface in main.ts and preload.cjs', () => {
    const mainSrc = readDesktopFile('src/main.ts');
    const preloadSrc = readDesktopFile('src/capture/preload.cjs');
    const uiBundleSrc = readDesktopFile('src/capture/ui-bundle.ts');

    const browserWindows = mainSrc.match(/new BrowserWindow\(/g) ?? [];
    const hardenedWebPrefs =
      mainSrc.match(/webPreferences:\s*\{\s*preload:\s*preloadPath,\s*contextIsolation:\s*true,\s*nodeIntegration:\s*false,\s*sandbox:\s*true\s*\}/g) ?? [];
    expect(browserWindows.length).toBeGreaterThanOrEqual(5);
    expect(hardenedWebPrefs).toHaveLength(browserWindows.length);

    expect(mainSrc).not.toContain('nodeIntegration: true');
    expect(mainSrc).not.toContain('contextIsolation: false');
    expect(mainSrc).not.toContain('sandbox: false');
    expect(mainSrc).not.toContain('webSecurity: false');
    const guardBody = extractFunctionBody(mainSrc, 'isAllowedDesktopNavigationOrigin');
    const workspaceFilePath = fileURLToPath(new URL('src/workspace-window.ts', DESKTOP_ROOT));
    if (guardBody !== null) {
      expect(mainSrc).toContain("contents.on('will-navigate', (event, url) => {\n      if (!isAllowedDesktopNavigationOrigin(contents, url)) event.preventDefault();\n    });");
      expect(mainSrc).toContain("contents.on('will-redirect', (event, url) => {\n      if (!isAllowedDesktopNavigationOrigin(contents, url)) event.preventDefault();\n    });");
      expect(guardBody).toContain('isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin)');
      expect(guardBody).toContain('getWorkspaceWindow()');
      expect(guardBody).toContain('contents === workspaceWin.webContents');
      expect(guardBody).toContain('isExpectedUiOrigin(url, allowedOrigin)');
      expect(guardBody).toMatch(/return\s+false\s*;/);
      expect(guardBody).not.toMatch(/return\s+true\s*;/);
      expect(existsSync(workspaceFilePath), 'src/workspace-window.ts must exist when isAllowedDesktopNavigationOrigin is present').toBe(true);
    } else {
      expect(mainSrc).toContain("contents.on('will-navigate', (event, url) => {\n      if (!isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin)) event.preventDefault();\n    });");
    }
    expect(mainSrc).toContain("contents.setWindowOpenHandler(() => ({ action: 'deny' }));");

    if (existsSync(workspaceFilePath)) {
      const workspaceSrc = readDesktopFile('src/workspace-window.ts');
      expect(workspaceSrc).toContain("webPreferences: {\n        nodeIntegration: false,\n        contextIsolation: true,\n        sandbox: true,\n        webviewTag: false,\n        preload: preloadPath,\n      }");
      expect(workspaceSrc).toContain("win.webContents.on('will-attach-webview'");
      expect(workspaceSrc).toContain("win.webContents.on('will-redirect'");
      expect(workspaceSrc).toContain('isWindowMainFrameSender(event, getWorkspaceWindow(), allowedOrigin)');
      expect(workspaceSrc).toContain("if (target.protocol === 'https:')");
      expect(workspaceSrc).not.toContain("target.protocol === 'mailto:'");
      expect(workspaceSrc).not.toContain("target.protocol === 'tel:'");
      expect(workspaceSrc).toContain("return { action: 'deny' };");
      expect(workspaceSrc).toContain('void win.loadURL(url)');
    }

    expect(uiBundleSrc).toContain("default-src 'self'");
    expect(uiBundleSrc).toContain("script-src 'self'");
    expect(uiBundleSrc).toContain("connect-src 'none'");
    expect(uiBundleSrc).toContain("object-src 'none'");
    expect(uiBundleSrc).toContain("base-uri 'none'");
    expect(uiBundleSrc).toContain("form-action 'none'");
    expect(uiBundleSrc).toContain("frame-ancestors 'none'");

    expect(preloadSrc).toContain("contextBridge.exposeInMainWorld('ludyDesktopBridge'");
    expect(preloadSrc).not.toContain('node:fs');
    expect(preloadSrc).not.toContain('node:child_process');
    expect(preloadSrc).not.toMatch(/\brequire\(['"](?:fs|child_process|net|http|https|os|path)['"]\)/);
  });

  it('restricts capture permissions and one-shot system fallback to the active worker main frame', () => {
    const handlersSrc = readDesktopFile('src/capture/session-handlers.ts');
    const mainSrc = readDesktopFile('src/main.ts');

    expect(handlersSrc).toContain("if (permission !== 'media' && permission !== 'display-capture') return false;");
    expect(handlersSrc).toContain("if (permission !== 'media' && permission !== 'display-capture') return callback(false);");
    expect(handlersSrc).toContain("details?.isMainFrame === true");
    expect(handlersSrc).toContain('frame && frame.parent === null && frameWc?.mainFrame === frame');
    expect(handlersSrc).toContain('!state.consumeSystemFallbackArmed()');

    expect(mainSrc).toContain('installCaptureSessionHandlers(');
    expect(mainSrc).toContain('consumeSystemFallbackArmed: () => {\n      if (!systemFallbackArmed) return false;\n      systemFallbackArmed = false;\n      return true;\n    }');
  });

  it('enforces packaged helper fail-closed resolution and C++ native helper safety checks', () => {
    const windowsSrc = readDesktopFile('src/capture/windows.ts');
    const cppSrc = readDesktopFile('native/ludy-wasapi-loopback.cpp');

    expect(windowsSrc).toContain("join(options.resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-wasapi-loopback.exe')");
    expect(windowsSrc).toMatch(/if \(options\.isPackaged === true\)[\s\S]*?return exists\(unpacked\) \? unpacked : null;/);

    expect(cppSrc).toContain("arg[0] < L'0' || arg[0] > L'9'");
    expect(cppSrc).toContain('errno = 0;');
    expect(cppSrc).toContain('errno == ERANGE');
    expect(cppSrc).toContain('static_cast<IAgileObject*>(this)');
    expect(cppSrc).toContain('DEVICE_INVALIDATED\\n');
    expect(cppSrc).toContain('std::fflush(stderr);');
  });
});
