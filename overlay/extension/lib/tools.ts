// Executes the agent's browser tools against one target tab (used by the background hub).
import type { PageSnapshot, ToolName, UploadGrant } from '../../shared/protocol';
import type { PageOp, PageResponse } from './messages';
import type { LocalFile } from './files';

const CONTENT_SCRIPT = 'content-scripts/content.js';

export class TabDriver {
  private controller = new AbortController();
  private executionId = crypto.randomUUID();
  private latest?: PageSnapshot;
  private usedGrants = new Set<string>();
  constructor(public tabId: number, private getFile: (id: string) => LocalFile = () => { throw new Error('No local attachment registry.'); }) {}

  stop() {
    this.controller.abort();
    void chrome.tabs.sendMessage(this.tabId, { target: 'page', op: 'revoke', args: { executionId: this.executionId } }).catch(() => {});
  }
  private assertActive() { if (this.controller.signal.aborted) throw new Error('Execution was stopped.'); }

  async run(name: ToolName, input: Record<string, any>, grant?: UploadGrant): Promise<string> {
    this.assertActive();
    switch (name) {
      case 'read_page': {
        this.latest = (await this.page('snapshot')) as PageSnapshot;
        return formatSnapshot(this.latest);
      }
      case 'navigate':
        return this.navigate(String(input.url));
      case 'click':
      case 'press_key': {
        const result = String(await this.page(name, input));
        await this.settle();
        return result;
      }
      case 'type_text':
      case 'select_option':
      case 'scroll':
        return String(await this.page(name, input));
      case 'upload_file': {
        const local = this.getFile(String(input.file_id));
        if (!grant || grant.fileId !== local.file.id || grant.sha256 !== local.file.sha256 ||
            grant.expiresAt <= Date.now() || grant.documentId !== this.latest?.documentId ||
            grant.snapshotId !== this.latest?.snapshotId || grant.origin !== new URL(this.latest.url).origin) {
          throw new Error('A current file- and destination-specific upload approval is required.');
        }
        const key = JSON.stringify(grant);
        if (this.usedGrants.has(key)) throw new Error('This upload approval was already consumed.');
        this.usedGrants.add(key);
        return String(await this.page('upload_file', { ref: input.ref, localFile: local, grant }));
      }
      case 'wait':
        if (!Number.isFinite(Number(input.seconds ?? 1))) throw new Error('Invalid wait duration.');
        await this.sleep(Math.max(0, Math.min(Number(input.seconds ?? 1), 10)) * 1000);
        return 'Waited.';
      default:
        throw new Error(`Unknown tool ${String(name)}`);
    }
  }

  setRunning(running: boolean) {
    if (running && this.controller.signal.aborted) return Promise.resolve();
    return chrome.tabs.sendMessage(this.tabId, { target: 'page', op: 'set_running', args: { running } }).catch(() => {});
  }

  private async navigate(url: string): Promise<string> {
    if (!/^[a-z][a-z\d+.-]*:/i.test(url)) url = `https://${url}`;
    const target = new URL(url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Only HTTP(S) website navigation is supported.');
    this.assertActive();
    await chrome.tabs.update(this.tabId, { url: target.href });
    await this.waitForLoad();
    this.latest = (await this.page('snapshot')) as PageSnapshot;
    return formatSnapshot(this.latest);
  }

  /** Send an op to the content script, injecting it first if the tab predates the extension. */
  private async page(op: PageOp, args: Record<string, unknown> = {}): Promise<unknown> {
    this.assertActive();
    // Only the read-only readiness probe may be retried. A failed action response
    // can mean the action committed during navigation; never send it twice.
    try {
      await chrome.tabs.sendMessage(this.tabId, { target: 'page', op: 'ping', args: {} });
    } catch {
      this.assertActive();
      await chrome.scripting.executeScript({ target: { tabId: this.tabId }, files: [CONTENT_SCRIPT] });
    }
    this.assertActive();
    const scoped = !['snapshot', 'ping'].includes(op);
    if (scoped && !this.latest) throw new Error('Call read_page before acting.');
    let res: PageResponse | undefined;
    try {
      res = await chrome.tabs.sendMessage(this.tabId, { target: 'page', op, args: {
        ...args, executionId: this.executionId, expiresAt: Date.now() + 25000,
        ...(scoped ? { documentId: this.latest!.documentId, snapshotId: this.latest!.snapshotId } : {}),
      } });
    } catch {
      throw new Error(scoped ? 'Outcome unknown: the page response was lost. Read the page before retrying; do not repeat a submission blindly.' : 'The page changed while reading. Try read_page again.');
    }
    this.assertActive();
    if (!res) throw new Error('The page did not respond. It may be a browser page the agent cannot access.');
    if (!res.ok) throw new Error(res.error);
    return res.result;
  }

  /** After a click or Enter, give a navigation or re-render a moment to happen. */
  private async settle() {
    await this.sleep(400);
    const tab = await chrome.tabs.get(this.tabId);
    if (tab.status === 'loading') await this.waitForLoad();
    else await this.sleep(400);
  }

  private waitForLoad(timeoutMs = 20000): Promise<void> {
    this.assertActive();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timer);
        this.controller.signal.removeEventListener('abort', aborted);
        if (error) reject(error);
        else this.sleep(300).then(resolve, reject);
      };
      const aborted = () => done(new Error('Execution was stopped.'));
      const listener = (id: number, info: { status?: string }) => {
        if (id === this.tabId && info.status === 'complete') done();
      };
      const timer = setTimeout(() => done(new Error('Navigation timed out. Inspect the current page before continuing.')), timeoutMs);
      chrome.tabs.onUpdated.addListener(listener);
      this.controller.signal.addEventListener('abort', aborted, { once: true });
      chrome.tabs.get(this.tabId).then((t) => t.status === 'complete' && done(), error => done(new Error(`Cannot inspect the target tab: ${error instanceof Error ? error.message : String(error)}`)));
    });
  }
  private sleep(ms: number): Promise<void> {
    this.assertActive();
    return new Promise((resolve, reject) => {
      const aborted = () => { clearTimeout(timer); this.controller.signal.removeEventListener('abort', aborted); reject(new Error('Execution was stopped.')); };
      const timer = setTimeout(() => { this.controller.signal.removeEventListener('abort', aborted); resolve(); }, ms);
      this.controller.signal.addEventListener('abort', aborted, { once: true });
    });
  }
}

/** Compact text form of a snapshot: cheap in tokens, easy for the model to cite refs. */
export function formatSnapshot(s: PageSnapshot): string {
  const lines = s.elements.map((e) => {
    const bits = [`[${e.ref}] ${e.role}`, e.name ? `"${e.name}"` : ''];
    if (e.type && e.role === 'textbox' && e.type !== 'text') bits.push(`type=${e.type}`);
    if (e.value !== undefined) bits.push(`value="${e.value}"`);
    if (e.checked !== undefined) bits.push(e.checked ? 'checked' : 'unchecked');
    if (e.disabled) bits.push('disabled');
    if (e.readOnly) bits.push('read-only');
    if (e.sensitive) bits.push('SENSITIVE');
    if (e.href) bits.push(`-> ${e.href}`);
    if (!e.inViewport) bits.push('(offscreen)');
    return bits.filter(Boolean).join(' ');
  });
  return [
    `URL: ${s.url}`,
    `Document: ${s.documentId}`,
    `Snapshot: ${s.snapshotId}`,
    `Title: ${s.title}`,
    '',
    '<page_text>',
    s.text,
    '</page_text>',
    '',
    `Interactive elements (${s.elements.length}):`,
    ...lines,
  ].join('\n');
}
