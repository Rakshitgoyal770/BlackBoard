import { API_BASE, WS_BASE } from './config';

// Free-tier hosts put idle servers to sleep. Pinging both servers as soon as the
// app loads lets them wake up in parallel while the user is still signing in,
// instead of one after the other when they first need each server.
export function wakeServers(): void {
  const wsHealthUrl = `${WS_BASE.replace(/^ws/, 'http')}/health`;

  for (const url of [`${API_BASE}/health`, wsHealthUrl]) {
    // no-cors: the response is never read, we only need the request to arrive.
    fetch(url, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
  }
}
