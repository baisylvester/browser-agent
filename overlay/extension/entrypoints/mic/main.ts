// One-time grant: offscreen documents cannot show a permission prompt, so the extension
// asks here, in a normal tab, and the offscreen recorder inherits the permission.
const status = document.getElementById('status')!;

document.getElementById('allow')!.addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    status.textContent = 'Done. You can close this tab and talk to the agent.';
    await chrome.runtime.sendMessage({ source: 'mic_page', event: 'granted' });
    setTimeout(() => window.close(), 800);
  } catch (err) {
    status.textContent = `Microphone is blocked (${(err as Error).name}). Allow it from the lock icon in the address bar, then try again.`;
  }
});
