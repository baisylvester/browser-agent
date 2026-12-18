import { createRoot } from 'react-dom/client';
import css from './overlay.css?inline';
import { Overlay } from './Overlay';

/** Mount the chat overlay in a closed shadow root so page CSS and scripts cannot reach it. */
export function mountOverlay() {
  const host = document.createElement('browser-agent-ui');
  // Zero-size anchor; the panel and orb inside are position:fixed.
  host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = css;
  const root = document.createElement('div');
  shadow.append(style, root);
  document.documentElement.append(host);
  createRoot(root).render(<Overlay />);
}
