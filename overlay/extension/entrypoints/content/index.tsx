import type { PageOp, PageRequest, PageResponse } from '../../lib/messages';
import { mountOverlay } from '../../lib/overlay/mount';
import * as runtime from '../../lib/page-runtime';

const ops: Record<PageOp, (args: any) => unknown> = {
  ping: () => true,
  snapshot: () => runtime.snapshot(),
  click: runtime.click,
  type_text: runtime.typeText,
  select_option: runtime.selectOption,
  press_key: runtime.pressKey,
  scroll: runtime.scroll,
  upload_file: runtime.uploadFile,
  revoke: (a: { executionId?: string }) => runtime.revoke(a.executionId),
  set_running: (a: { running: boolean }) => runtime.setRunning(a.running),
};

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  main() {
    // The hub may inject this script again into tabs opened before install; run once.
    const w = window as unknown as { __browserAgent?: boolean };
    if (w.__browserAgent) return;
    w.__browserAgent = true;

    chrome.runtime.onMessage.addListener((msg: PageRequest, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id) return;
      if (msg?.target !== 'page') return;
      Promise.resolve()
        .then(() => ops[msg.op](msg.args ?? {}))
        .then(
          (result) => sendResponse({ ok: true, result } satisfies PageResponse),
          (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) } satisfies PageResponse),
        );
      return true; // async response
    });

    // Instant takeover: Esc stops the agent.
    addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && e.isTrusted) {
        runtime.revoke();
        chrome.runtime.sendMessage({ type: 'user_stop' }).catch(() => {});
      }
    }, true);

    mountOverlay();
  },
});
