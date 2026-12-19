// Where the extension connects and with which access token. Stored in chrome.storage.local
// (extension-private) and edited on the extension's Options page.
export const DEFAULT_SERVER = 'ws://localhost:8787';
export const PROTOCOL = 'browser-agent.v1';
const MIN_TOKEN = 32; // matches the server's MIN_TOKEN_LENGTH

export type ServerConfig = { url: string; token: string };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Returns an error message, or null when the settings are safe to use. */
export function checkServerConfig({ url, token }: ServerConfig): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'Server address is not a valid URL.'; }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return 'Server address must start with wss:// (or ws:// for localhost).';
  // A token sent over ws:// to another machine travels in clear text.
  if (parsed.protocol === 'ws:' && !LOCAL_HOSTS.has(parsed.hostname)) return 'Use wss:// for a server that is not on this computer.';
  if (parsed.search || parsed.hash) return 'Server address must not contain ? or #.';
  if (token && (token.length < MIN_TOKEN || !/^[A-Za-z0-9_-]+$/.test(token)))
    return `Access token must be at least ${MIN_TOKEN} characters of letters, digits, - or _.`;
  return null;
}

/** WebSocket subprotocols that carry the token (browsers cannot set headers on a WebSocket). */
export function socketProtocols(token: string): string[] | undefined {
  return token ? [PROTOCOL, `auth.${token}`] : undefined;
}

export async function readServerConfig(): Promise<ServerConfig> {
  const got = await chrome.storage.local.get(['serverUrl', 'serverToken']);
  return { url: (got.serverUrl as string | undefined) || DEFAULT_SERVER, token: (got.serverToken as string | undefined) ?? '' };
}

export async function saveServerConfig(config: ServerConfig) {
  const error = checkServerConfig(config);
  if (error) throw new Error(error);
  await chrome.storage.local.set({ serverUrl: config.url, serverToken: config.token });
}
