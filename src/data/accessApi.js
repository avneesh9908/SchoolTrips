import { config } from '../config'

/**
 * The Access screen's one call. Same origin as `/api/lookup`, wherever
 * `rosterApiUrl` points. The server checks the pass and the caller's role on
 * every request; nothing here is trusted on its own.
 */
export async function accessCall(listPass, action, extra = {}) {
  const base = config().rosterApiUrl || '/api/lookup'
  const endpoint = new URL('/api/access', new URL(base, window.location.href)).toString()
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pass: listPass, action, ...extra }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `The access service answered HTTP ${res.status}.`)
  return data
}
