/** Explain provider failures without echoing request bodies, headers or credentials. */
export function providerErrorMessage(error: unknown): string {
  const visited = new Set<unknown>();
  let item: unknown = error;
  let denied = false;
  let network = false;
  while (item && typeof item === 'object' && !visited.has(item)) {
    visited.add(item);
    const detail = item as { code?: string; cause?: unknown };
    denied ||= detail.code === 'EACCES' || detail.code === 'EPERM';
    network ||= ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(detail.code ?? '');
    item = detail.cause;
  }
  if (denied) return 'AI connection blocked: this server process is denied outbound network access to Anthropic (EACCES/EPERM). Start the server from your own Windows terminal using Launch-Browser-Agent.cmd, then press Reconnect. Changing the API key will not resolve a blocked connection.';
  const info = error && typeof error === 'object' ? error as { name?: string; status?: number } : {};
  if (info.name === 'CredentialsError') return 'AI credentials are missing. Set ANTHROPIC_API_KEY in server/.env or configure SDK authentication, then restart the server.';
  if (info.status === 401) return 'Anthropic rejected the configured credentials (401). Update ANTHROPIC_API_KEY in server/.env and restart the server.';
  if (info.status === 403) return 'Anthropic denied access (403). Check this API credential and its organization/model permissions.';
  if (info.status === 429) return 'Anthropic reported a usage or rate limit (429). Check the account usage limits and retry later.';
  if (info.status === 400 && /credit balance/i.test(String((error as { message?: unknown }).message))) return 'The Anthropic account behind this API key is out of credits. Add credits at https://platform.claude.com/buy_credits (or use a key from an account that has them), then press Reconnect and try again.';
  if (info.status === 400 || info.status === 404) return 'Anthropic rejected the model or request configuration. Run npm run doctor -w server and check ANTHROPIC_MODEL and the server request options.';
  if (info.name === 'APIConnectionTimeoutError' || info.name === 'APITimeoutError') return 'The Anthropic connection timed out. Check the server internet connection and retry.';
  if (network || info.name === 'APIConnectionError') return 'The server could not connect to Anthropic. Check its internet connection, DNS and proxy configuration. The API key has not been validated.';
  if (info.status && info.status >= 500) return 'Anthropic is temporarily unavailable. Retry later.';
  return 'The AI request failed. Check the agent server configuration and run npm run doctor -w server.';
}
