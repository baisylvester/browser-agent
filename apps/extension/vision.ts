import {
  MAX_SCREENSHOT_LENGTH,
  ScreenshotSchema,
  type Snapshot,
} from '../../packages/contracts.js';

// Chrome permits at most two captures per second, shared across all task paths.
let tail: Promise<unknown> = Promise.resolve();
let lastCapture = 0;
let tabEpoch = 0;
chrome.tabs.onActivated.addListener(() => tabEpoch++);

async function activeTab(snapshot: Snapshot) {
  const tab = await chrome.tabs.get(snapshot.tabId);
  const window = await chrome.windows.get(tab.windowId);
  if (!tab.active || !window.focused || tab.url !== snapshot.url || !/^https?:/.test(tab.url))
    throw new Error(
      'Screen vision needs the bound website in the focused window. Open it and retry.',
    );
  return tab;
}

async function encode(dataUrl: string) {
  const bytes = Uint8Array.from(atob(dataUrl.split(',')[1]), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Screenshot processing is unavailable.');
    context.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.7, 0.45, 0.25]) {
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      const buffer = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let offset = 0; offset < buffer.length; offset += 32768)
        binary += String.fromCharCode(...buffer.subarray(offset, offset + 32768));
      const image = `data:image/jpeg;base64,${btoa(binary)}`;
      if (image.length <= MAX_SCREENSHOT_LENGTH) return { dataUrl: image, width, height };
    }
    throw new Error('Screenshot is too large. Reduce browser window size and retry.');
  } finally {
    bitmap.close();
  }
}

export function captureScreen(
  snapshot: Snapshot,
  observe: () => Promise<Snapshot>,
  isCurrent: () => boolean,
): Promise<Snapshot> {
  const epoch = tabEpoch;
  const run = async () => {
    const check = () => {
      if (!isCurrent() || epoch !== tabEpoch)
        throw new Error('Screen capture cancelled by a control or tab change.');
    };
    const delay = Math.max(0, 600 - (Date.now() - lastCapture));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    check();
    const tab = await activeTab(snapshot);
    check();
    lastCapture = Date.now();
    let raw: string;
    try {
      raw = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
    } catch {
      throw new Error(
        'Screen capture unavailable. Click the extension toolbar icon on the bound website to grant access, then retry.',
      );
    }
    const capturedAt = Date.now();
    check();
    await activeTab(snapshot);
    const after = await observe();
    if (
      after.id !== snapshot.id ||
      after.documentId !== snapshot.documentId ||
      after.browserSessionId !== snapshot.browserSessionId ||
      after.tabId !== snapshot.tabId
    )
      throw new Error('The page changed during screen capture. Retry with a fresh observation.');
    const screenshot = ScreenshotSchema.parse({ ...(await encode(raw)), capturedAt });
    check();
    return {
      ...after,
      screenshot,
      capabilities: [...new Set([...(after.capabilities ?? ['dom']), 'vision' as const])],
    };
  };
  const result = tail.then(run);
  tail = result.catch(() => {});
  return result;
}
