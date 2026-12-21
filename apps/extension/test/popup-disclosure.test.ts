// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for popup disclosure accessibility hardening, atomic onToggle rollback, re-entrancy protection, and input normalization (#10391).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPopupDisclosureState,
  createPopupDisclosureController,
  type PopupDisclosureBodyTarget,
  type PopupDisclosureConfig,
  type PopupDisclosureDocumentLike,
  type PopupDisclosureToggleTarget,
} from '../src/popup-disclosure.ts';

interface FullHarness {
  toggleAttrs: Record<string, string>;
  bodyAttrs: Record<string, string>;
  events: string[];
  toggle: PopupDisclosureToggleTarget & { focusCalls: number };
  body: PopupDisclosureBodyTarget & { inert: boolean };
}

function createHarness(options: {
  bodyId?: string;
  initialAriaControls?: string;
  descendants?: ReadonlySet<unknown>;
  ownerDocument?: PopupDisclosureDocumentLike | null;
  rootNode?: unknown;
} = {}): FullHarness {
  const toggleAttrs: Record<string, string> = {};
  const bodyAttrs: Record<string, string> = {};
  const events: string[] = [];

  if (options.initialAriaControls !== undefined) {
    toggleAttrs['aria-controls'] = options.initialAriaControls;
  }

  const toggle: PopupDisclosureToggleTarget & { focusCalls: number } = {
    textContent: null,
    focusCalls: 0,
    setAttribute(name: string, value: string) {
      toggleAttrs[name] = value;
      events.push(`toggle.setAttribute(${name}=${value})`);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(toggleAttrs, name) ? (toggleAttrs[name] ?? null) : null;
    },
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(toggleAttrs, name);
    },
    focus() {
      this.focusCalls += 1;
      events.push('toggle.focus()');
    },
  };

  const body: PopupDisclosureBodyTarget & { inert: boolean } = {
    inert: false,
    setAttribute(name: string, value: string) {
      bodyAttrs[name] = value;
      events.push(`body.setAttribute(${name}=${value})`);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(bodyAttrs, name) ? (bodyAttrs[name] ?? null) : null;
    },
    removeAttribute(name: string) {
      delete bodyAttrs[name];
      events.push(`body.removeAttribute(${name})`);
    },
    contains(other: Node | null) {
      return options.descendants ? options.descendants.has(other) : false;
    },
  };

  if (options.bodyId !== undefined) {
    body.id = options.bodyId;
  }
  if (options.ownerDocument !== undefined) {
    body.ownerDocument = options.ownerDocument;
  }
  if (options.rootNode !== undefined) {
    body.getRootNode = () => options.rootNode;
  }

  return { toggleAttrs, bodyAttrs, events, toggle, body };
}

describe('popup-disclosure accessibility hardening (#10391)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('synchronizes aria-expanded, aria-hidden, data-open, inert attribute, and inert boolean property across expand and collapse', () => {
    const { toggleAttrs, bodyAttrs, toggle, body } = createHarness({ bodyId: 'agenda-body' });
    const updates: boolean[] = [];

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
      onToggle: (next) => updates.push(next),
    });

    expect(ctrl.isOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(toggleAttrs['aria-controls']).toBe('agenda-body');
    expect(toggle.textContent).toBe('Thu gọn');
    expect(toggleAttrs['aria-label']).toBe('Thu gọn: Sắp họp');
    expect(bodyAttrs['data-open']).toBe('true');
    expect('aria-hidden' in bodyAttrs).toBe(false);
    expect('inert' in bodyAttrs).toBe(false);
    expect(body.inert).toBe(false);

    expect(ctrl.toggleOpen()).toBe(false);
    expect(ctrl.isOpen()).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(toggle.textContent).toBe('Mở rộng');
    expect(toggleAttrs['aria-label']).toBe('Mở rộng: Sắp họp');
    expect(bodyAttrs['data-open']).toBe('false');
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(bodyAttrs.inert).toBe('');
    expect(body.inert).toBe(true);

    expect(ctrl.toggleOpen()).toBe(true);
    expect(ctrl.isOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(bodyAttrs['data-open']).toBe('true');
    expect('aria-hidden' in bodyAttrs).toBe(false);
    expect('inert' in bodyAttrs).toBe(false);
    expect(body.inert).toBe(false);
    expect(updates).toEqual([false, true]);
  });

  it('syncs inert boolean property and aria-hidden="false" on minimal targets without removeAttribute', () => {
    const toggleAttrs: Record<string, string> = {};
    const bodyAttrs: Record<string, string> = {};

    const toggle: PopupDisclosureToggleTarget = {
      textContent: null,
      setAttribute(name, value) {
        toggleAttrs[name] = value;
      },
    };
    const body: PopupDisclosureBodyTarget & { inert: boolean } = {
      id: 'minimal-panel',
      inert: true,
      setAttribute(name, value) {
        bodyAttrs[name] = value;
      },
    };

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Collapse',
      expandLabel: 'Expand',
      sectionLabel: 'Recent',
      initialOpen: false,
    });

    expect(toggleAttrs['aria-controls']).toBe('minimal-panel');
    expect(bodyAttrs['data-open']).toBe('false');
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(bodyAttrs.inert).toBe('');
    expect(body.inert).toBe(true);

    expect(ctrl.toggleOpen()).toBe(true);
    expect(bodyAttrs['data-open']).toBe('true');
    expect(bodyAttrs['aria-hidden']).toBe('false');
    expect(body.inert).toBe(false);
  });

  it('works cleanly with minimal targets lacking removeAttribute, inert property, getAttribute, contains, and focus', () => {
    const toggleAttrs: Record<string, string> = {};
    const bodyAttrs: Record<string, string> = {};
    const toggle: PopupDisclosureToggleTarget = {
      textContent: null,
      setAttribute(name, value) {
        toggleAttrs[name] = value;
      },
    };
    const body: PopupDisclosureBodyTarget = {
      setAttribute(name, value) {
        bodyAttrs[name] = value;
      },
    };

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Details',
      initialOpen: true,
    });

    expect('inert' in body).toBe(false);
    expect('aria-controls' in toggleAttrs).toBe(false);
    expect(bodyAttrs['aria-hidden']).toBe('false');
    expect(ctrl.toggleOpen()).toBe(false);
    expect('inert' in body).toBe(false);
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(bodyAttrs.inert).toBe('');
    expect(ctrl.toggleOpen()).toBe(true);
    expect(bodyAttrs['aria-hidden']).toBe('false');
  });

  it('wires aria-controls from body.id only when toggle lacks a non-empty aria-controls and body.id is non-empty', () => {
    const alreadyWired = createHarness({
      bodyId: 'panel-a',
      initialAriaControls: 'custom-controls-id',
    });
    createPopupDisclosureController({
      toggle: alreadyWired.toggle,
      body: alreadyWired.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Panel A',
      initialOpen: true,
    });
    expect(alreadyWired.toggleAttrs['aria-controls']).toBe('custom-controls-id');

    const emptyExistingControls = createHarness({
      bodyId: 'panel-b',
      initialAriaControls: '   ',
    });
    createPopupDisclosureController({
      toggle: emptyExistingControls.toggle,
      body: emptyExistingControls.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Panel B',
      initialOpen: true,
    });
    expect(emptyExistingControls.toggleAttrs['aria-controls']).toBe('panel-b');

    const malformedIds = [' \t\n\x00 ', '  panel-c\n ', 'panel with spaces'];
    for (const badId of malformedIds) {
      const malformed = createHarness({ bodyId: badId });
      createPopupDisclosureController({
        toggle: malformed.toggle,
        body: malformed.body,
        collapseLabel: 'Hide',
        expandLabel: 'Show',
        sectionLabel: 'Panel C',
        initialOpen: true,
      });
      expect('aria-controls' in malformed.toggleAttrs).toBe(false);
    }

    const hasAttrOnlyAttrs: Record<string, string> = { 'aria-controls': 'preset-id' };
    const hasAttrOnlyToggle: PopupDisclosureToggleTarget = {
      textContent: null,
      setAttribute(name, value) {
        hasAttrOnlyAttrs[name] = value;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(hasAttrOnlyAttrs, name);
      },
    };
    const attrIdBodyAttrs: Record<string, string> = { id: 'attr-body-id' };
    const attrIdBody: PopupDisclosureBodyTarget = {
      setAttribute(name, value) {
        attrIdBodyAttrs[name] = value;
      },
      getAttribute(name) {
        return attrIdBodyAttrs[name] ?? null;
      },
    };
    applyPopupDisclosureState(hasAttrOnlyToggle, attrIdBody, true, {
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Panel D',
    });
    expect(hasAttrOnlyAttrs['aria-controls']).toBe('preset-id');

    delete hasAttrOnlyAttrs['aria-controls'];
    applyPopupDisclosureState(hasAttrOnlyToggle, attrIdBody, true, {
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Panel D',
    });
    expect(hasAttrOnlyAttrs['aria-controls']).toBe('attr-body-id');
  });

  it('rescues focus from inside a collapsing body back to toggle before setting aria-hidden and inert', () => {
    const innerButton = { nodeName: 'BUTTON' } as unknown as Node;
    vi.stubGlobal('document', { activeElement: innerButton });

    const { toggle, body, events } = createHarness({
      bodyId: 'recent-body',
      descendants: new Set([innerButton]),
    });

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Recent',
      initialOpen: true,
    });

    expect(toggle.focusCalls).toBe(0);
    events.length = 0;

    ctrl.toggleOpen();

    expect(toggle.focusCalls).toBe(1);
    const focusIndex = events.indexOf('toggle.focus()');
    const expandedIndex = events.indexOf('toggle.setAttribute(aria-expanded=false)');
    const ariaHiddenIndex = events.indexOf('body.setAttribute(aria-hidden=true)');
    const inertIndex = events.indexOf('body.setAttribute(inert=)');
    expect(focusIndex).toBeGreaterThan(expandedIndex);
    expect(focusIndex).toBeLessThan(ariaHiddenIndex);
    expect(focusIndex).toBeLessThan(inertIndex);
  });

  it('rescues focus via ownerDocument and ShadowRoot getRootNode, and ignores focus outside body or on expand', () => {
    const insideChild = { nodeName: 'INPUT' } as unknown as Node;
    const outsideEl = { nodeName: 'BUTTON' } as unknown as Node;
    const ownerDoc: { activeElement: Node | null } = { activeElement: insideChild };

    const viaOwnerDoc = createHarness({
      descendants: new Set([insideChild]),
      ownerDocument: ownerDoc,
    });
    const ctrl = createPopupDisclosureController({
      toggle: viaOwnerDoc.toggle,
      body: viaOwnerDoc.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Owner',
      initialOpen: true,
    });

    ctrl.setOpen(false);
    expect(viaOwnerDoc.toggle.focusCalls).toBe(1);

    // Expanding should not steal focus.
    ctrl.setOpen(true);
    expect(viaOwnerDoc.toggle.focusCalls).toBe(1);

    // Focus outside body should not call toggle.focus().
    ownerDoc.activeElement = outsideEl;
    ctrl.setOpen(false);
    expect(viaOwnerDoc.toggle.focusCalls).toBe(1);

    // Focus already on toggle should not re-call toggle.focus(), even if body.contains(toggle) is true.
    const selfContainedDescendants = new Set<unknown>();
    const selfContainedDoc: { activeElement: Node | null } = { activeElement: null };
    const selfContained = createHarness({
      descendants: selfContainedDescendants,
      ownerDocument: selfContainedDoc,
    });
    selfContainedDescendants.add(selfContained.toggle);
    selfContainedDoc.activeElement = selfContained.toggle as unknown as Node;
    const selfContainedCtrl = createPopupDisclosureController({
      toggle: selfContained.toggle,
      body: selfContained.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Self',
      initialOpen: true,
    });
    selfContainedCtrl.setOpen(false);
    expect(selfContained.toggle.focusCalls).toBe(0);

    // ShadowRoot getRootNode() with activeElement inside body should rescue focus.
    const shadowInner = { nodeName: 'A' } as unknown as Node;
    const shadowHarness = createHarness({
      descendants: new Set([shadowInner]),
      rootNode: { activeElement: shadowInner },
    });
    const shadowCtrl = createPopupDisclosureController({
      toggle: shadowHarness.toggle,
      body: shadowHarness.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Shadow',
      initialOpen: true,
    });
    shadowCtrl.toggleOpen();
    expect(shadowHarness.toggle.focusCalls).toBe(1);
  });
});

describe('popup-disclosure atomic rollback, re-entrancy guard, and idempotent setOpen (#10391)', () => {
  it('makes setOpen(next) idempotent without re-invoking onToggle or mutating DOM when state is unchanged', () => {
    const { toggle, body, events } = createHarness({ bodyId: 'idempotent-body' });
    const onToggle = vi.fn();

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Items',
      initialOpen: true,
      onToggle,
    });

    events.length = 0;
    expect(ctrl.setOpen(true)).toBe(true);
    expect(ctrl.setOpen(1 as unknown as boolean)).toBe(true);
    expect(onToggle).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    expect(ctrl.setOpen(0 as unknown as boolean)).toBe(false);
    expect(ctrl.isOpen()).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenLastCalledWith(false);

    events.length = 0;
    expect(ctrl.setOpen(false)).toBe(false);
    expect(ctrl.setOpen('' as unknown as boolean)).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it('guards against re-entrant toggleOpen() and setOpen() calls from inside onToggle', () => {
    const { toggleAttrs, bodyAttrs, toggle, body } = createHarness();
    const observed: boolean[] = [];
    let reentrantResults: boolean[] = [];

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Guarded',
      initialOpen: true,
      onToggle(nextOpen) {
        observed.push(nextOpen);
        reentrantResults = [ctrl.toggleOpen(), ctrl.setOpen(!nextOpen), ctrl.setOpen(nextOpen)];
      },
    });

    expect(ctrl.toggleOpen()).toBe(false);
    expect(observed).toEqual([false]);
    expect(reentrantResults).toEqual([false, false, false]);
    expect(ctrl.isOpen()).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(body.inert).toBe(true);

    // Controller remains usable once onToggle returns.
    expect(ctrl.setOpen(true)).toBe(true);
    expect(observed).toEqual([false, true]);
    expect(ctrl.isOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect('aria-hidden' in bodyAttrs).toBe(false);
    expect(body.inert).toBe(false);
  });

  it('guards against synchronous re-entrancy triggered from toggle.focus() during focus rescue', () => {
    const innerInput = { nodeName: 'INPUT' } as unknown as Node;
    const ownerDoc: { activeElement: Node | null } = { activeElement: innerInput };
    const { toggleAttrs, bodyAttrs, toggle, body } = createHarness({
      bodyId: 'focus-reentrant-body',
      descendants: new Set([innerInput]),
      ownerDocument: ownerDoc,
    });
    const observed: boolean[] = [];
    let focusReentrantReturn: boolean | null = null;
    let ctrlRef: ReturnType<typeof createPopupDisclosureController> | null = null;

    const origFocus = toggle.focus?.bind(toggle);
    toggle.focus = () => {
      origFocus?.();
      if (ctrlRef) {
        focusReentrantReturn = ctrlRef.toggleOpen();
      }
    };

    ctrlRef = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Focus Reentrant',
      initialOpen: true,
      onToggle(nextOpen) {
        observed.push(nextOpen);
      },
    });

    expect(ctrlRef.toggleOpen()).toBe(false);
    expect(toggle.focusCalls).toBe(1);
    expect(focusReentrantReturn).toBe(true);
    expect(observed).toEqual([false]);
    expect(ctrlRef.isOpen()).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(body.inert).toBe(true);
  });

  it('rolls back internal state and DOM attributes atomically when onToggle throws on collapse or expand', () => {
    const { toggleAttrs, bodyAttrs, toggle, body } = createHarness({ bodyId: 'atomic-body' });
    const boom = new Error('storage write failed');
    let shouldThrow = true;

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Gần đây',
      initialOpen: true,
      onToggle() {
        if (shouldThrow) {
          // Attempt re-entrant call right before throwing to ensure lock and state both recover.
          ctrl.toggleOpen();
          throw boom;
        }
      },
    });

    // Failing collapse (true -> false) rolls back to open (true).
    expect(() => ctrl.toggleOpen()).toThrow(boom);
    expect(ctrl.isOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(toggle.textContent).toBe('Thu gọn');
    expect(toggleAttrs['aria-label']).toBe('Thu gọn: Gần đây');
    expect(bodyAttrs['data-open']).toBe('true');
    expect('aria-hidden' in bodyAttrs).toBe(false);
    expect('inert' in bodyAttrs).toBe(false);
    expect(body.inert).toBe(false);

    // Next valid collapse succeeds once callback stops throwing.
    shouldThrow = false;
    expect(ctrl.setOpen(false)).toBe(false);
    expect(ctrl.isOpen()).toBe(false);

    // Failing expand (false -> true) rolls back to collapsed (false).
    shouldThrow = true;
    expect(() => ctrl.setOpen(true)).toThrow(boom);
    expect(ctrl.isOpen()).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(toggle.textContent).toBe('Mở rộng');
    expect(toggleAttrs['aria-label']).toBe('Mở rộng: Gần đây');
    expect(bodyAttrs['data-open']).toBe('false');
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(bodyAttrs.inert).toBe('');
    expect(body.inert).toBe(true);

    // Subsequent valid expand succeeds (notifying lock was released in finally).
    shouldThrow = false;
    expect(ctrl.toggleOpen()).toBe(true);
    expect(ctrl.isOpen()).toBe(true);
    expect(body.inert).toBe(false);
  });
});

describe('popup-disclosure boolean coercion, config snapshotting, and label sanitization (#10391)', () => {
  it('coerces non-boolean initialOpen values to strict booleans', () => {
    const truthy = createHarness();
    const truthyCtrl = createPopupDisclosureController({
      toggle: truthy.toggle,
      body: truthy.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Section',
      initialOpen: 'yes' as unknown as boolean,
    });
    expect(truthyCtrl.isOpen()).toBe(true);
    expect(truthy.toggleAttrs['aria-expanded']).toBe('true');
    expect(truthy.bodyAttrs['data-open']).toBe('true');

    const falsy = createHarness();
    const falsyCtrl = createPopupDisclosureController({
      toggle: falsy.toggle,
      body: falsy.body,
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Section',
      initialOpen: 0 as unknown as boolean,
    });
    expect(falsyCtrl.isOpen()).toBe(false);
    expect(falsy.toggleAttrs['aria-expanded']).toBe('false');
    expect(falsy.bodyAttrs['data-open']).toBe('false');
    expect(falsy.bodyAttrs['aria-hidden']).toBe('true');
    expect(falsy.body.inert).toBe(true);

    const directResult = applyPopupDisclosureState(
      falsy.toggle,
      falsy.body,
      1 as unknown as boolean,
      { collapseLabel: 'Hide', expandLabel: 'Show', sectionLabel: 'Section' },
    );
    expect(directResult).toBe(true);
  });

  it('snapshots labels, targets, and onToggle at creation so mutating config has no effect', () => {
    const original = createHarness({ bodyId: 'orig-body' });
    const replacement = createHarness({ bodyId: 'other-body' });
    const firstSpy = vi.fn();
    const secondSpy = vi.fn();

    const mutableConfig: {
      toggle: PopupDisclosureToggleTarget;
      body: PopupDisclosureBodyTarget;
      collapseLabel: string;
      expandLabel: string;
      sectionLabel: string;
      initialOpen: boolean;
      onToggle?: (nextOpen: boolean) => void;
    } = {
      toggle: original.toggle,
      body: original.body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
      onToggle: firstSpy,
    };

    const ctrl = createPopupDisclosureController(mutableConfig as PopupDisclosureConfig);

    mutableConfig.toggle = replacement.toggle;
    mutableConfig.body = replacement.body;
    mutableConfig.collapseLabel = 'MUTATED_COLLAPSE';
    mutableConfig.expandLabel = 'MUTATED_EXPAND';
    mutableConfig.sectionLabel = 'MUTATED_SECTION';
    mutableConfig.initialOpen = false;
    mutableConfig.onToggle = secondSpy;

    expect(ctrl.toggleOpen()).toBe(false);
    expect(original.toggle.textContent).toBe('Mở rộng');
    expect(original.toggleAttrs['aria-label']).toBe('Mở rộng: Sắp họp');
    expect(original.bodyAttrs['data-open']).toBe('false');
    expect(replacement.toggle.textContent).toBeNull();
    expect(Object.keys(replacement.toggleAttrs)).toEqual([]);
    expect(firstSpy).toHaveBeenCalledTimes(1);
    expect(firstSpy).toHaveBeenLastCalledWith(false);
    expect(secondSpy).not.toHaveBeenCalled();

    expect(ctrl.toggleOpen()).toBe(true);
    expect(original.toggle.textContent).toBe('Thu gọn');
    expect(original.toggleAttrs['aria-label']).toBe('Thu gọn: Sắp họp');
    expect(firstSpy).toHaveBeenCalledTimes(2);
    expect(firstSpy).toHaveBeenLastCalledWith(true);
    expect(secondSpy).not.toHaveBeenCalled();
  });

  it('trims and strips ASCII control characters and omits ": " when sectionLabel or actionLabel is empty', () => {
    const clean = createHarness();
    const ctrl = createPopupDisclosureController({
      toggle: clean.toggle,
      body: clean.body,
      collapseLabel: ' \u0000Thu\x07 gọn\n\t ',
      expandLabel: '\r\x1bMở\x7f rộng  ',
      sectionLabel: ' \tSắp\x00 họp\r\n ',
      initialOpen: true,
    });

    expect(clean.toggle.textContent).toBe('Thu gọn');
    expect(clean.toggleAttrs['aria-label']).toBe('Thu gọn: Sắp họp');
    ctrl.toggleOpen();
    expect(clean.toggle.textContent).toBe('Mở rộng');
    expect(clean.toggleAttrs['aria-label']).toBe('Mở rộng: Sắp họp');

    // Empty / control-char-only sectionLabel must never leave a dangling ": ".
    const noSection = createHarness();
    const noSectionCtrl = createPopupDisclosureController({
      toggle: noSection.toggle,
      body: noSection.body,
      collapseLabel: '  Thu gọn  ',
      expandLabel: '  Mở rộng  ',
      sectionLabel: ' \x00\x1f\x7f\t\n ',
      initialOpen: true,
    });

    expect(noSection.toggle.textContent).toBe('Thu gọn');
    expect(noSection.toggleAttrs['aria-label']).toBe('Thu gọn');
    noSectionCtrl.toggleOpen();
    expect(noSection.toggle.textContent).toBe('Mở rộng');
    expect(noSection.toggleAttrs['aria-label']).toBe('Mở rộng');

    // Empty actionLabel with non-empty sectionLabel omits leading ": ".
    const noAction = createHarness();
    applyPopupDisclosureState(noAction.toggle, noAction.body, true, {
      collapseLabel: ' \n\x00 ',
      expandLabel: 'Show',
      sectionLabel: 'Sắp họp',
    });
    expect(noAction.toggle.textContent).toBe('');
    expect(noAction.toggleAttrs['aria-label']).toBe('Sắp họp');

    // Both empty yields "".
    applyPopupDisclosureState(noAction.toggle, noAction.body, true, {
      collapseLabel: '',
      expandLabel: '',
      sectionLabel: '',
    });
    expect(noAction.toggleAttrs['aria-label']).toBe('');
  });
});
