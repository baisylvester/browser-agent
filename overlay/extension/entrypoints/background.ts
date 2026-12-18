import { AgentHub } from '../lib/hub';
import { OVERLAY_PORT, readPrefs, writePrefs } from '../lib/messages';

export default defineBackground(() => {
  const hub = new AgentHub();

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === OVERLAY_PORT) void hub.attach(port);
  });

  chrome.runtime.onMessage.addListener((msg: { type?: string }) => {
    if (msg?.type === 'user_stop') hub.stop();
  });

  // Toolbar button and Alt+Shift+A show or hide the overlay (in every tab).
  const toggle = async (tab?: chrome.tabs.Tab) => {
    const prefs = await readPrefs();
    const show = !prefs.visible || prefs.collapsed;
    await writePrefs(show ? { visible: true, collapsed: false } : { visible: false });
    // Tabs opened before the extension was installed have no content script yet.
    if (show && tab?.id !== undefined) {
      const alive = await chrome.tabs.sendMessage(tab.id, { target: 'page', op: 'ping', args: {} }).catch(() => null);
      if (!alive) {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content-scripts/content.js'] }).catch(() => {});
      }
    }
  };
  chrome.action.onClicked.addListener((tab) => void toggle(tab));
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === 'toggle-overlay') void toggle(tab);
    if (command === 'talk') void hub.voiceTap(tab?.id);
  });
});
