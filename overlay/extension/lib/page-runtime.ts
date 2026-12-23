// Runs inside the web page (content script). Perceives the page as a compact list of
// interactive elements and performs actions on them by ref.
import type { PageElement, PageSnapshot, UploadGrant } from '../../shared/protocol';
import type { LocalFile } from './files';
import { validateFile } from '../../shared/files';

const MAX_ELEMENTS = 300;
const MAX_TEXT = 4000;

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
  '[contenteditable=""]', '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
  '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]',
  '[role=menuitem]', '[role=option]', '[role=combobox]', '[role=textbox]', '[role=switch]',
].join(',');

let refs = new Map<string, Element>();
const documentId = crypto.randomUUID();
let snapshotId = '';
let signature = '';
let activeExecution = '';
const revoked = new Set<string>();
interface Scope { executionId?: string; documentId?: string; snapshotId?: string; expiresAt?: number }

function pageSignature() {
  const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input,textarea,select')]
    .map(el => [el.tagName, el.name, el.id, el.value, el instanceof HTMLInputElement ? el.checked : null, el.disabled, 'readOnly' in el ? el.readOnly : false]);
  const bindings = [...refs].map(([ref, el]) => [ref, el.isConnected, nameOf(el), el.getAttribute('href'),
    el.getAttribute('formaction'), (el as HTMLInputElement).form?.action, (el as HTMLInputElement).disabled]);
  // This signature stays local, including any sensitive field state. Only the random token is sent.
  return JSON.stringify([location.href, document.body?.innerText, fields, bindings]);
}
function assertScope(scope: Scope) {
  if (scope.executionId) {
    if (revoked.has(scope.executionId)) throw new Error('Execution was stopped.');
    activeExecution = scope.executionId;
  }
  if (scope.expiresAt !== undefined && scope.expiresAt <= Date.now()) throw new Error('Action expired.');
  if (scope.documentId && scope.documentId !== documentId) throw new Error('Document changed. Call read_page again.');
  if ((scope.snapshotId && scope.snapshotId !== snapshotId) || !snapshotId || signature !== pageSignature())
    throw new Error('Page changed. Call read_page for fresh refs before acting.');
}
export function revoke(executionId?: string) {
  const id = executionId || activeExecution;
  if (id) revoked.add(id);
  setRunning(false);
}

// ---------- perception ----------

function isVisible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
}

function inViewport(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
}

function clip(s: string | null | undefined, n = 80): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function roleOf(el: Element): string {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') return 'link';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    const t = (el as HTMLInputElement).type;
    if (t === 'checkbox' || t === 'radio') return t;
    if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
    if (t === 'file') return 'file_input';
    return 'textbox';
  }
  if ((el as HTMLElement).isContentEditable) return 'textbox';
  return tag;
}

function nameOf(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria) return clip(aria);
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const text = labelledBy.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    if (text.trim()) return clip(text);
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const label = el.labels?.[0];
    if (label) {
      // A wrapping <label> also contains the control itself (and a select's options).
      const copy = label.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('input,select,textarea,button').forEach((c) => c.remove());
      if (copy.textContent?.trim()) return clip(copy.textContent);
    }
    if ('placeholder' in el && el.placeholder) return clip(el.placeholder);
    if (el instanceof HTMLInputElement && ['submit', 'button'].includes(el.type)) return clip(el.value);
  }
  const text = (el as HTMLElement).innerText;
  if (text?.trim()) return clip(text);
  return clip(el.getAttribute('title') ?? el.getAttribute('alt') ?? el.getAttribute('name') ?? '');
}

/** Password, card and one-time-code fields: never read or typed by the agent. */
function isSensitive(el: Element): boolean {
  if (!(el instanceof HTMLInputElement)) return false;
  if (el.type === 'password') return true;
  const ac = (el.autocomplete || '').toLowerCase();
  if (ac.startsWith('cc-') || ac === 'one-time-code' || ac.includes('password')) return true;
  return /card.?number|cvv|cvc|security.?code/i.test(`${el.name} ${el.id}`);
}

export function snapshot(): PageSnapshot {
  refs = new Map();
  const elements: PageElement[] = [];
  const seen = new Set<Element>();
  let n = 0;

  for (const el of document.querySelectorAll(INTERACTIVE)) {
    if (elements.length >= MAX_ELEMENTS) break;
    if (seen.has(el) || !isVisible(el)) continue;
    seen.add(el);

    const ref = `e${++n}`;
    refs.set(ref, el);
    const sensitive = isSensitive(el);
    const item: PageElement = { ref, role: roleOf(el), name: nameOf(el), inViewport: inViewport(el) };

    if (el instanceof HTMLInputElement) {
      item.type = el.type;
      if (el.type === 'checkbox' || el.type === 'radio') item.checked = el.checked;
      else if (el.type !== 'file' && el.value) item.value = sensitive ? '[hidden]' : clip(el.value, 120);
    } else if (el instanceof HTMLTextAreaElement && el.value) {
      item.value = clip(el.value, 120);
    } else if (el instanceof HTMLSelectElement) {
      item.value = clip(el.selectedOptions[0]?.text ?? '');
    }
    if (el instanceof HTMLAnchorElement) item.href = clip(el.href, 120);
    if ((el as HTMLButtonElement).disabled) item.disabled = true;
    if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.readOnly) item.readOnly = true;
    if (sensitive) item.sensitive = true;
    elements.push(item);
  }

  snapshotId = crypto.randomUUID();
  signature = pageSignature();
  return {
    documentId,
    snapshotId,
    url: location.href,
    title: document.title,
    text: clip(document.body?.innerText ?? '', MAX_TEXT),
    elements,
  };
}

// ---------- actions ----------

function resolve(ref: unknown): HTMLElement {
  const el = typeof ref === 'string' ? refs.get(ref) : undefined;
  if (!el || !el.isConnected) {
    throw new Error(`Element ${String(ref)} is gone. Call read_page for fresh refs.`);
  }
  return el as HTMLElement;
}

async function reveal(el: HTMLElement) {
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  highlight(el);
  await sleep(250);
}

/** Set a value the way frameworks (React, Vue) detect it: through the native setter. */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
function assertEditable(el: HTMLElement) {
  if ((el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly ||
      el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-readonly') === 'true') {
    throw new Error('This field is disabled or read-only. Ask the user to enable editing.');
  }
}

export async function click(args: { ref: string } & Scope): Promise<string> {
  assertScope(args);
  const el = resolve(args.ref);
  if ((el as HTMLButtonElement).disabled) throw new Error('This control is disabled.');
  await reveal(el);
  assertScope(args);
  el.focus({ preventScroll: true });
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup'] as const) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  el.click();
  return `Clicked ${args.ref}.`;
}

export async function typeText(args: { ref: string; text: string; clear?: boolean } & Scope): Promise<string> {
  assertScope(args);
  const el = resolve(args.ref);
  assertEditable(el);
  if (isSensitive(el)) {
    throw new Error('This is a password, card or code field. Ask the user to fill it in themselves.');
  }
  await reveal(el);
  assertScope(args);
  assertEditable(el);
  el.focus({ preventScroll: true });
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el instanceof HTMLInputElement && ['file', 'submit', 'button', 'checkbox', 'radio'].includes(el.type)) throw new Error('This is not a text input.');
    setNativeValue(el, args.clear === false ? el.value + args.text : args.text);
  } else if (el.isContentEditable) {
    if (args.clear !== false) document.execCommand('selectAll');
    document.execCommand('insertText', false, args.text);
  } else {
    throw new Error(`${args.ref} is not a text field.`);
  }
  return `Typed into ${args.ref}.`;
}

export async function selectOption(args: { ref: string; option: string } & Scope): Promise<string> {
  assertScope(args);
  const el = resolve(args.ref);
  if (!(el instanceof HTMLSelectElement)) {
    throw new Error(`${args.ref} is not a <select>. Click it to open the menu, then click the option.`);
  }
  assertEditable(el);
  await reveal(el);
  assertScope(args);
  assertEditable(el);
  const want = args.option.trim().toLowerCase();
  const match = [...el.options].find(
    (o) => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want,
  ) ?? [...el.options].find((o) => o.text.toLowerCase().includes(want));
  if (!match) throw new Error(`No option "${args.option}". Options: ${[...el.options].map((o) => o.text.trim()).join(', ')}`);
  el.value = match.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return `Selected "${match.text.trim()}" in ${args.ref}.`;
}

export async function pressKey(args: { key: string; ref?: string } & Scope): Promise<string> {
  assertScope(args);
  const target = args.ref ? resolve(args.ref) : (document.activeElement as HTMLElement | null) ?? document.body;
  if (isSensitive(target)) throw new Error('Protected field: hand control to the user.');
  if (args.ref) await reveal(target);
  assertScope(args);
  const init = { key: args.key, bubbles: true, cancelable: true };
  const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  // Synthetic Enter does not submit forms on its own, so do what the browser would.
  if (proceed && args.key === 'Enter' && target instanceof HTMLInputElement && target.form) {
    target.form.requestSubmit();
  }
  return `Pressed ${args.key}.`;
}

export async function scroll(args: { direction?: 'up' | 'down'; ref?: string } & Scope): Promise<string> {
  assertScope(args);
  if (args.ref) {
    await reveal(resolve(args.ref));
    return `Scrolled to ${args.ref}.`;
  }
  const dy = (args.direction === 'up' ? -1 : 1) * innerHeight * 0.8;
  window.scrollBy({ top: dy, behavior: 'instant' });
  return `Scrolled ${args.direction ?? 'down'}.`;
}

export async function uploadFile(args: { ref: string; localFile: LocalFile; grant: UploadGrant } & Scope): Promise<string> {
  assertScope(args);
  const file = validateFile(args.localFile.file);
  const grant = args.grant;
  if (!grant || grant.fileId !== file.id || grant.sha256 !== file.sha256 || grant.expiresAt <= Date.now() ||
      grant.origin !== location.origin || grant.documentId !== documentId || grant.snapshotId !== snapshotId) {
    throw new Error('Upload authorization does not match this file and page.');
  }
  const el = resolve(args.ref);
  if (!(el instanceof HTMLInputElement) || el.type !== 'file' || el.disabled) throw new Error('Choose an available file input.');
  const bytes = Uint8Array.from(atob(args.localFile.data), char => char.charCodeAt(0));
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  if (hash !== file.sha256 || bytes.length !== file.size) throw new Error('File content changed.');
  await reveal(el);
  assertScope(args);
  if (grant.expiresAt <= Date.now()) throw new Error('Upload authorization expired.');
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], file.name, { type: file.mime }));
  el.files = transfer.files;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return `Attached ${file.name} (${file.size} bytes). Read the page to verify the website accepted it; attachment is not proof of submission.`;
}

// ---------- overlay: highlight box + running indicator ----------

let shadow: ShadowRoot | null = null;

function overlayRoot(): ShadowRoot {
  if (shadow?.host.isConnected) return shadow;
  const host = document.createElement('browser-agent-overlay');
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  shadow = host.attachShadow({ mode: 'closed' });
  // A constructed sheet, not a <style> element, so a page CSP without 'unsafe-inline' cannot block it.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .box{position:fixed;border:2px solid #7F77DD;border-radius:6px;background:rgba(127,119,221,.12);transition:all .15s}
    .pill{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:#26215C;color:#fff;
      font:13px system-ui;padding:6px 12px;border-radius:999px}
    /* Phones: no Esc key, and the chat covers the bottom. */
    @media (pointer:coarse){.pill{bottom:auto;top:8px}.esc{display:none}}
  `);
  shadow.adoptedStyleSheets = [sheet];
  shadow.innerHTML = '<div class="box" hidden></div><div class="pill" hidden>Agent is working<span class="esc"> · press Esc to stop</span></div>';
  document.documentElement.append(host);
  return shadow;
}

function highlight(el: Element) {
  const box = overlayRoot().querySelector<HTMLElement>('.box')!;
  const r = el.getBoundingClientRect();
  Object.assign(box.style, { top: `${r.top - 3}px`, left: `${r.left - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
  box.hidden = false;
}

export function setRunning(running: boolean) {
  const root = overlayRoot();
  root.querySelector<HTMLElement>('.pill')!.hidden = !running;
  if (!running) root.querySelector<HTMLElement>('.box')!.hidden = true;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
