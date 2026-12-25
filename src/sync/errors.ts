const GENERIC = new Set(['', 'internal error', 'bad request', 'unauthorized', 'not found']);

export function reasonFor(status: number, serverMessage?: unknown): string {
  if (status === 0) return 'You are offline. Nimbus will retry when you are back online.';
  if (status === 401) return 'This device is signed out. Click Connect Obsidian on the dashboard.';
  if (status === 403) return 'This device is not allowed to sync. Connect it again from the dashboard.';
  if (status === 404) return 'This note is no longer on the server.';
  if (status === 413) return 'This file is too big to sync.';
  if (status === 429) return 'Too many changes at once. Nimbus will retry in a minute.';
  if (typeof serverMessage === 'string' && !GENERIC.has(serverMessage.trim().toLowerCase())) return serverMessage;
  if (status >= 500) return 'The Nimbus server had a problem. Nimbus will retry.';
  return 'Something went wrong. Try Resync now.';
}

export function describe(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  if (/net::|network|failed to fetch|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timed out/i.test(msg)) return reasonFor(0);
  if (/ENOSPC|quota/i.test(msg)) return 'Your device is out of storage. Free some space and try again.';
  if (/EACCES|EPERM|permission/i.test(msg)) return 'Obsidian could not write the file. Check the vault folder permissions.';
  return msg ? `Something went wrong: ${msg}` : reasonFor(-1);
}
