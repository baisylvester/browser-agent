import { readServerConfig, saveServerConfig } from '../../lib/server-config';

const form = document.querySelector<HTMLFormElement>('#form')!;
const url = document.querySelector<HTMLInputElement>('#url')!;
const token = document.querySelector<HTMLInputElement>('#token')!;
const status = document.querySelector<HTMLSpanElement>('#status')!;

const config = await readServerConfig();
url.value = config.url;
token.value = config.token;

form.addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await saveServerConfig({ url: url.value.trim(), token: token.value.trim() });
    status.className = '';
    status.textContent = 'Saved. Press Reconnect in the chat to use it.';
  } catch (error) {
    status.className = 'error';
    status.textContent = error instanceof Error ? error.message : 'Could not save.';
  }
});
