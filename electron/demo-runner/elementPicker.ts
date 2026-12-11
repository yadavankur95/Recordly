import type { BrowserContext, Page } from "playwright";
import { isTransientPageError } from "./playwrightErrors";
import type { AutoRecordEvent, PickedElementPayload, PickerModes } from "./studioTypes";

export type { AutoRecordEvent, PickerModes };

/** Injected into every page frame before navigation. */
export const PICKER_SCRIPT = String.raw`
(() => {
  if (window.__demoRecorderPickerInstalled) return;
  window.__demoRecorderPickerInstalled = true;

  let pickMode = false;
  let hoveredEl = null;
  const OUTLINE = '2px solid #f59e0b';

  function setPickMode(enabled) {
    pickMode = Boolean(enabled);
    if (!pickMode && hoveredEl) {
      hoveredEl.style.outline = hoveredEl.dataset.demoPrevOutline ?? '';
      delete hoveredEl.dataset.demoPrevOutline;
      hoveredEl = null;
    }
  }

  function getAccessibleName(el) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const labelEl = document.getElementById(labelledBy);
      if (labelEl?.textContent?.trim()) return labelEl.textContent.trim();
    }
    const ariaLabel = el.getAttribute('aria-label')?.trim();
    if (ariaLabel) return ariaLabel;
    const title = el.getAttribute('title')?.trim();
    if (title) return title;
    if (el.id) {
      const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label?.textContent?.trim()) return label.textContent.trim();
    }
    const tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
      if (text) return text.slice(0, 120);
    }
    return undefined;
  }

  function getAssociatedLabel(el) {
    if (el.id) {
      const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label?.textContent?.trim()) return label.textContent.trim();
    }
    const parentLabel = el.closest('label');
    if (parentLabel?.textContent?.trim()) return parentLabel.textContent.trim();
    return undefined;
  }

  function inferRole(el) {
    const explicit = el.getAttribute('role')?.trim();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'input') {
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button') return 'button';
      return 'textbox';
    }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'img' && el.hasAttribute('alt')) return 'img';
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      return 'heading';
    }
    return undefined;
  }

  function buildCssSelector(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    const testId = el.getAttribute('data-testid');
    if (testId) return '[data-testid="' + testId.replace(/"/g, '\\"') + '"]';
    const parts = [];
    let current = el;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.body) {
      let part = current.tagName.toLowerCase();
      if (current.id) {
        part += '#' + CSS.escape(current.id);
        parts.unshift(part);
        break;
      }
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === current.tagName);
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1;
          part += ':nth-of-type(' + index + ')';
        }
      }
      parts.unshift(part);
      current = parent;
    }
    return parts.join(' > ');
  }

  function countByRole(el) {
    const role = inferRole(el);
    if (!role) return 1;
    let selector;
    switch (role) {
      case 'button':
        selector = 'button, [role="button"]';
        break;
      case 'link':
        selector = 'a[href], [role="link"]';
        break;
      case 'textbox':
        selector = 'input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="tel"], input[type="url"], input[type="password"], textarea, [role="textbox"]';
        break;
      case 'checkbox':
        selector = 'input[type="checkbox"], [role="checkbox"]';
        break;
      case 'radio':
        selector = 'input[type="radio"], [role="radio"]';
        break;
      case 'combobox':
        selector = 'select, [role="combobox"]';
        break;
      default:
        selector = '[role="' + role + '"]';
    }
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return 1;
    }
  }

  function collectPayload(el) {
    const rect = el.getBoundingClientRect();
    const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120) || undefined;
    const testId = el.getAttribute('data-testid')?.trim() || undefined;
    const role = inferRole(el);
    const name = getAccessibleName(el);
    const label = getAssociatedLabel(el);
    const placeholder = el.getAttribute('placeholder')?.trim() || undefined;
    return {
      testId,
      role,
      name,
      label,
      placeholder,
      css: buildCssSelector(el),
      text: text && text.length > 0 ? text : undefined,
      tagName: el.tagName.toLowerCase(),
      roleCount: countByRole(el),
      rect: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
    };
  }

  function onMouseOver(event) {
    if (!pickMode) return;
    const el = event.target;
    if (!(el instanceof Element)) return;
    if (hoveredEl && hoveredEl !== el) {
      hoveredEl.style.outline = hoveredEl.dataset.demoPrevOutline ?? '';
      delete hoveredEl.dataset.demoPrevOutline;
    }
    hoveredEl = el;
    if (!el.dataset.demoPrevOutline) {
      el.dataset.demoPrevOutline = el.style.outline;
    }
    el.style.outline = OUTLINE;
  }

  function onMouseOut(event) {
    if (!pickMode) return;
    const el = event.target;
    if (!(el instanceof Element) || el !== hoveredEl) return;
    el.style.outline = el.dataset.demoPrevOutline ?? '';
    delete el.dataset.demoPrevOutline;
    hoveredEl = null;
  }

  /** True for the picker's own overlay UI, which must keep working normally. */
  function isIgnored(el) {
    return el instanceof Element && el.closest('[data-demo-recorder-ignore]');
  }

  /**
   * While picking, the pointer selects an element — it must never operate the
   * app. Suppressing only 'click' is not enough: menus, drag handles and many
   * frameworks act on pointerdown/mousedown, and a submit button would still
   * post its form. So the whole interaction family is swallowed in the capture
   * phase, before the page's own listeners can see it.
   */
  function swallow(event) {
    if (!pickMode) return;
    if (isIgnored(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function onClick(event) {
    if (!pickMode) return;
    const el = event.target;
    if (!(el instanceof Element)) return;
    if (isIgnored(el)) return;
    // Swallow first, so the pick cannot also activate whatever was clicked.
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const payload = collectPayload(el);
    window.__demoRecorderPick?.(payload);
  }

  document.addEventListener('mouseover', onMouseOver, true);
  document.addEventListener('mouseout', onMouseOut, true);
  document.addEventListener('click', onClick, true);

  for (const name of [
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'dblclick',
    'auxclick',
    'contextmenu',
    'submit',
  ]) {
    document.addEventListener(name, swallow, true);
  }

  window.__demoRecorderSetPickMode = setPickMode;

  // --- Auto-record mode (codegen-style; clicks pass through) ---
  let recordMode = false;
  let lastTypedEl = null;
  let lastTypedStartValue = '';

  function setRecordMode(enabled) {
    recordMode = Boolean(enabled);
    if (!recordMode) {
      lastTypedEl = null;
      lastTypedStartValue = '';
    }
  }

  function emitAuto(event) {
    if (!recordMode) return;
    window.__demoRecorderAutoEvent?.(event);
  }

  function targetFromEvent(event) {
    const path = event.composedPath && event.composedPath();
    if (path && path.length > 0 && path[0] instanceof Element) return path[0];
    return event.target instanceof Element ? event.target : null;
  }

  document.addEventListener('click', (event) => {
    if (!recordMode || pickMode) return;
    const el = targetFromEvent(event);
    if (!el) return;
    if (el.closest('[data-demo-recorder-ignore]')) return;
    emitAuto({ kind: 'click', element: collectPayload(el) });
  }, false);

  document.addEventListener('contextmenu', (event) => {
    if (!recordMode || pickMode) return;
    const el = targetFromEvent(event);
    if (!el) return;
    if (el.closest('[data-demo-recorder-ignore]')) return;
    // Right-click opens a context menu; the menu item itself is a normal click.
    emitAuto({ kind: 'click', element: collectPayload(el), button: 'right' });
  }, false);

  document.addEventListener('dblclick', (event) => {
    if (!recordMode || pickMode) return;
    const el = targetFromEvent(event);
    if (!el) return;
    emitAuto({ kind: 'doubleClick', element: collectPayload(el) });
  }, false);

  document.addEventListener('change', (event) => {
    if (!recordMode || pickMode) return;
    const el = event.target;
    if (!(el instanceof HTMLSelectElement)) return;
    emitAuto({ kind: 'select', element: collectPayload(el), value: el.value });
  }, false);

  document.addEventListener('focusin', (event) => {
    if (!recordMode || pickMode) return;
    const el = event.target;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      lastTypedEl = el;
      lastTypedStartValue = el.value;
    }
  }, true);

  document.addEventListener('input', (event) => {
    if (!recordMode || pickMode) return;
    const el = event.target;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      lastTypedEl = el;
    }
  }, true);

  document.addEventListener('focusout', (event) => {
    if (!recordMode || pickMode) return;
    const el = event.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
    if (el !== lastTypedEl) return;
    const value = el.value;
    if (!value || value === lastTypedStartValue) return;
    emitAuto({ kind: 'type', element: collectPayload(el), value });
    lastTypedEl = null;
    lastTypedStartValue = '';
  }, true);

  document.addEventListener('keydown', (event) => {
    if (!recordMode || pickMode) return;
    if (event.key !== 'Enter' && event.key !== 'Tab' && event.key !== 'Escape') return;
    const el = event.target;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.value && el === lastTypedEl) {
        emitAuto({ kind: 'type', element: collectPayload(el), value: el.value });
        lastTypedEl = null;
      }
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      emitAuto({ kind: 'press', key: event.key });
    }
  }, true);

  window.__demoRecorderSetRecordMode = setRecordMode;

  /**
   * A full page navigation re-runs this script with fresh state, so both modes
   * would come back off and recording would silently stop after a sign-in
   * redirect. Ask the driver what the modes currently are instead of assuming.
   */
  function restoreModes() {
    const query = window.__demoRecorderQueryModes;
    if (typeof query !== 'function') return;
    try {
      Promise.resolve(query())
        .then((modes) => {
          if (!modes) return;
          setPickMode(modes.pickMode);
          setRecordMode(modes.recordMode);
        })
        .catch(() => {});
    } catch {
      /* binding not ready — the driver re-applies the modes on navigation */
    }
  }

  restoreModes();
})();
`;

declare global {
	interface Window {
		__demoRecorderPick?: (payload: PickedElementPayload) => void | Promise<void>;
		__demoRecorderSetPickMode?: (enabled: boolean) => void;
		__demoRecorderAutoEvent?: (event: AutoRecordEvent) => void | Promise<void>;
		__demoRecorderSetRecordMode?: (enabled: boolean) => void;
		__demoRecorderQueryModes?: () => PickerModes | Promise<PickerModes>;
	}
}

export interface PickerHandlers {
	onPick: (payload: PickedElementPayload) => void | Promise<void>;
	onAutoEvent?: (event: AutoRecordEvent) => void | Promise<void>;
	/** Read back by the page after every navigation so modes survive it. */
	getModes?: () => PickerModes;
}

type PickerTarget = Pick<BrowserContext, "exposeFunction" | "addInitScript">;

/** Registering the same binding twice throws; re-installing must stay harmless. */
async function exposeOnce(
	target: PickerTarget,
	name: string,
	fn: (...args: never[]) => unknown,
): Promise<void> {
	try {
		await target.exposeFunction(name, fn as (...args: unknown[]) => unknown);
	} catch (error) {
		if (!String(error).includes("has been already registered")) throw error;
	}
}

/**
 * Install the picker on the whole browser context, so popups and tabs opened by
 * the app (OAuth/sign-in windows, target=_blank links) are recorded too.
 */
export async function installPicker(
	target: BrowserContext | Page,
	handlers: PickerHandlers,
): Promise<void> {
	const scope = target as unknown as PickerTarget;
	await exposeOnce(scope, "__demoRecorderPick", handlers.onPick as (...args: never[]) => unknown);
	if (handlers.onAutoEvent) {
		await exposeOnce(
			scope,
			"__demoRecorderAutoEvent",
			handlers.onAutoEvent as (...args: never[]) => unknown,
		);
	}
	if (handlers.getModes) {
		await exposeOnce(
			scope,
			"__demoRecorderQueryModes",
			handlers.getModes as (...args: never[]) => unknown,
		);
	}
	await scope.addInitScript(PICKER_SCRIPT);
}

/**
 * Install the picker into a page that is already open.
 *
 * `addInitScript` only affects the *next* document, so without this the first
 * page of a session (and every popup that is handed to us after it loaded) has
 * no picker until something navigates.
 */
export async function ensurePickerOnPage(page: Page): Promise<void> {
	try {
		await page.evaluate(PICKER_SCRIPT);
	} catch (error) {
		if (!isTransientPageError(error)) throw error;
	}
}

async function applyMode(
	page: Page,
	setter: "__demoRecorderSetRecordMode" | "__demoRecorderSetPickMode",
	enabled: boolean,
): Promise<void> {
	try {
		await page.evaluate(
			({ name, active }) => {
				const fn = window[name];
				fn?.(active);
			},
			{ name: setter, active: enabled },
		);
	} catch (error) {
		// Mid-navigation the mode cannot be pushed, and it does not need to be: the
		// freshly injected script pulls it back through `__demoRecorderQueryModes`.
		if (!isTransientPageError(error)) throw error;
	}
}

export async function setPageRecordMode(page: Page, enabled: boolean): Promise<void> {
	await applyMode(page, "__demoRecorderSetRecordMode", enabled);
}

export async function setPagePickMode(page: Page, enabled: boolean): Promise<void> {
	await applyMode(page, "__demoRecorderSetPickMode", enabled);
}
