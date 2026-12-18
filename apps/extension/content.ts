import {
  CommandSchema,
  TOP_FRAME,
  type Snapshot,
  type PageElement,
  type AgentFile,
} from '../../packages/contracts.js';

(() => {
  const global = globalThis as typeof globalThis & { __browserAgentInstalled?: boolean };
  if (global.__browserAgentInstalled) return;
  global.__browserAgentInstalled = true;
  const documentId = crypto.randomUUID();
  const refs = new WeakMap<Element, string>();
  const nodes = new Map<string, HTMLElement>();
  let lastSignature = '';
  let snapshotId = '';
  let overlay: HTMLDivElement | undefined;
  let localVersion = -1;
  let localTaskId = '';
  let owned = false;
  let mutationVersion = 0;
  new MutationObserver((records) => {
    if (records.some((r) => !(r.target as Element).closest?.('[data-browser-agent-overlay]')))
      mutationVersion++;
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  function stop() {
    owned = false;
    localVersion++;
  }
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.isTrusted && owned) {
        stop();
        void chrome.runtime.sendMessage({ type: 'manual-input' }).catch(() => {});
      }
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.isTrusted && owned) {
        stop();
        void chrome.runtime.sendMessage({ type: 'manual-input' }).catch(() => {});
      }
    },
    true,
  );
  function visible(node: HTMLElement) {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
  }
  function secret(node: HTMLElement) {
    const type = node.getAttribute('type') ?? '';
    const identity = [
      node.id,
      node.getAttribute('name'),
      node.getAttribute('autocomplete'),
      node.getAttribute('aria-label'),
      ...Array.from((node as HTMLInputElement).labels ?? []).map((label) => label.textContent),
    ].join(' ');
    return (
      /password|hidden/i.test(type) ||
      /password|token|secret|credit.?card|cc-number|cc-csc|one-time-code|otp|ssn/i.test(identity)
    );
  }
  function observe(tabId: number, browserSessionId: string): Snapshot {
    const elements: PageElement[] = [];
    nodes.clear();
    const candidates = document.querySelectorAll<HTMLElement>(
      'a[href],button,input,textarea,select,[role="button"],[contenteditable="true"]',
    );
    for (const node of candidates) {
      if (elements.length >= 150) break;
      if (!visible(node) || secret(node) || node.closest('[data-browser-agent-overlay]')) continue;
      let ref = refs.get(node);
      if (!ref) {
        ref = crypto.randomUUID();
        refs.set(node, ref);
      }
      nodes.set(ref, node);
      const labels = (node as HTMLInputElement).labels;
      const labelled = node
        .getAttribute('aria-labelledby')
        ?.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      const label = (
        node.getAttribute('aria-label') ||
        labelled ||
        (labels?.length
          ? Array.from(labels)
              .map((l) => l.textContent)
              .join(' ')
          : '') ||
        node.getAttribute('placeholder') ||
        node.innerText ||
        node.getAttribute('name') ||
        node.tagName
      )
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 300);
      const type =
        node instanceof HTMLButtonElement ? node.type : (node.getAttribute('type') ?? '');
      const value =
        node instanceof HTMLInputElement && type !== 'file'
          ? ['checkbox', 'radio'].includes(type)
            ? String(node.checked)
            : node.value
          : node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement
            ? node.value
            : undefined;
      elements.push({
        boundingBox: (() => {
          const r = node.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        })(),
        ref,
        tag: node.tagName.toLowerCase(),
        role: node.getAttribute('role') ?? '',
        label,
        type,
        value: value?.slice(0, 1000),
        options:
          node instanceof HTMLSelectElement
            ? Array.from(node.options).map((o) => o.value)
            : undefined,
        effect:
          type === 'file' ||
          node instanceof HTMLButtonElement ||
          node.tagName === 'A' ||
          node.getAttribute('role') === 'button'
            ? 'external'
            : 'write',
        href: node instanceof HTMLAnchorElement ? node.href : undefined,
        formAction:
          (node instanceof HTMLButtonElement || node instanceof HTMLInputElement) &&
          ['submit', 'image'].includes(type) &&
          node.form
            ? node.hasAttribute('formaction')
              ? node.formAction
              : node.form.action
            : undefined,
      });
    }
    if (overlay) overlay.hidden = true;
    const text = (document.body?.innerText ?? '').slice(0, 16000);
    if (overlay) overlay.hidden = false;
    const signature = JSON.stringify([
      location.href,
      document.title,
      text,
      elements,
      mutationVersion,
      scrollX,
      scrollY,
      innerWidth,
      innerHeight,
      devicePixelRatio,
    ]);
    if (signature !== lastSignature) {
      snapshotId = crypto.randomUUID();
      lastSignature = signature;
    }
    return {
      id: snapshotId,
      documentId,
      browserSessionId,
      tabId,
      url: location.href,
      title: document.title.slice(0, 500),
      text,
      elements,
      observedAt: Date.now(),
      warnings: document.querySelector('iframe')
        ? ['This version controls only the top document. Embedded frames need manual handling.']
        : [],
      frameId: TOP_FRAME,
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio || 1 },
      capabilities: ['dom'],
    };
  }
  async function settle() {
    const started = Date.now();
    let change = mutationVersion;
    let quietSince = started;
    while (Date.now() - started < 1800) {
      await new Promise((resolve) => setTimeout(resolve, 70));
      if (change !== mutationVersion) {
        change = mutationVersion;
        quietSince = Date.now();
      }
      if (Date.now() - started > 350 && Date.now() - quietSince > 200) break;
    }
  }
  function highlight(node: HTMLElement) {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.dataset.browserAgentOverlay = 'true';
      document.documentElement.append(overlay);
    }
    const rect = node.getBoundingClientRect();
    overlay.style.cssText = `position:fixed;pointer-events:none;z-index:2147483647;border:3px solid #46bd91;box-shadow:0 0 0 5px #46bd9126;border-radius:6px;left:${rect.left - 3}px;top:${rect.top - 3}px;width:${rect.width + 6}px;height:${rect.height + 6}px;`;
    setTimeout(() => {
      if (overlay) overlay.hidden = true;
    }, 1800);
  }
  async function execute(raw: unknown, file?: AgentFile & { base64: string }) {
    const command = CommandSchema.parse(raw);
    // This script runs in the top document only; it must not act on another frame's command.
    if ((command.frameId ?? TOP_FRAME) !== TOP_FRAME)
      throw new Error('Target frame is unavailable.');
    const before = observe(command.tabId, command.browserSessionId);
    if (!owned || command.controlVersion !== localVersion || command.expiresAt <= Date.now())
      throw new Error('Local control was revoked or command expired.');
    if (command.snapshotId !== before.id || command.documentId !== before.documentId)
      throw new Error('Page observation is stale.');
    const action = command.action;
    if (action.tool === 'navigate')
      throw new Error('Navigation is dispatched by the background controller.');
    if (action.tool === 'scroll')
      window.scrollBy({
        top: (action.direction === 'down' ? 1 : -1) * innerHeight * 0.7,
        behavior: 'instant',
      });
    else {
      const node = nodes.get(action.ref);
      if (!node || !node.isConnected || !visible(node) || secret(node))
        throw new Error('Target is unavailable or protected.');
      if ((node as HTMLInputElement).disabled) throw new Error('Target is disabled.');
      const policyElement = before.elements.find((e) => e.ref === action.ref)!;
      if (
        (action.tool === 'upload' ||
          (action.tool === 'click' && !['checkbox', 'radio'].includes(policyElement.type))) &&
        !command.authorization
      )
        throw new Error('This effect needs authorization.');
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      highlight(node);
      if (action.tool === 'click') node.click();
      else if (action.tool === 'fill') {
        if (
          !(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) ||
          ['file', 'submit', 'button', 'checkbox', 'radio'].includes(policyElement.type)
        )
          throw new Error('This control does not support text entry.');
        const prototype =
          node instanceof HTMLInputElement
            ? HTMLInputElement.prototype
            : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, action.value);
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
        if (node.value !== action.value)
          throw new Error('The website did not retain the field value.');
      } else if (action.tool === 'select') {
        if (
          !(node instanceof HTMLSelectElement) ||
          !Array.from(node.options).some((o) => o.value === action.value)
        )
          throw new Error('Select option is unavailable.');
        node.value = action.value;
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (action.tool === 'upload') {
        if (
          !(node instanceof HTMLInputElement) ||
          node.type !== 'file' ||
          !file ||
          file.ref !== action.fileRef
        )
          throw new Error('File or file input is unavailable.');
        const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('');
        if (hash !== file.hash || bytes.length !== file.size)
          throw new Error('File content identity changed.');
        if (!owned || command.controlVersion !== localVersion || command.expiresAt <= Date.now())
          throw new Error('Control changed while preparing the file.');
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], file.name, { type: file.type }));
        node.files = transfer.files;
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    await settle();
    return observe(command.tabId, command.browserSessionId);
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === 'revoke') {
      stop();
      respond({ ok: true });
      return;
    }
    if (message.type === 'observe') {
      respond({ ok: true, snapshot: observe(message.tabId, message.browserSessionId) });
      return;
    }
    if (message.type === 'execute') {
      // The worker is the only caller. A revoked epoch can never be restored by an older execute message.
      if (message.command.taskId !== localTaskId) {
        localTaskId = message.command.taskId;
        localVersion = -1;
      }
      if (message.command.controlVersion < localVersion) {
        respond({ ok: false, error: 'Control epoch is stale.' });
        return;
      }
      localVersion = message.command.controlVersion;
      owned = true;
      void execute(message.command, message.file)
        .then((snapshot) => respond({ ok: true, snapshot }))
        .catch((error) => respond({ ok: false, error: error.message }));
      return true;
    }
  });
})();
