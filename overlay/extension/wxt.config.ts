import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Browser Agent',
    description: 'An AI agent that sees the page you are on and acts on it for you.',
    permissions: ['tabs', 'scripting', 'storage', 'offscreen', 'tts'],
    host_permissions: ['<all_urls>'],
    action: { default_title: 'Show or hide Browser Agent (Alt+Shift+A)' },
    commands: {
      'toggle-overlay': {
        suggested_key: { default: 'Alt+Shift+A' },
        description: 'Show or hide the Browser Agent chat',
      },
      talk: {
        suggested_key: { default: 'Alt+Shift+V' },
        description: 'Talk to Browser Agent (press again to send)',
      },
    },
  },
});
