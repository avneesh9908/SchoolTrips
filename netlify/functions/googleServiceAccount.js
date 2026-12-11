import { createSign } from 'node:crypto'

/**
 * The server's Google service account, shared by the student-list reader
 * (read-only) and the trip-access sheet (read and write).
 *
 *   GOOGLE_SERVICE_ACCOUNT_JSON  the service account's JSON key, pasted whole.
 *
 * Dependency-free on purpose: the RS256 JWT is signed by hand with node:crypto,
 * so there is no Google client library to install on every deploy.
 */

export const SCOPE_READ = 'https://www.googleapis.com/auth/spreadsheets.readonly'
export const SCOPE_WRITE = 'https://www.googleapis.com/auth/spreadsheets'

const b64url = (buf) => Buffer.from(buf).toString('base64url')

let account = null
export function serviceAccount() {
  if (account) return account
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed.client_email || !parsed.private_key) return null
    account = parsed
    return account
  } catch {
    console.error('[service-account] GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.')
    return null
  }
}

const tokens = new Map()

/** A bearer token for the given scope, cached until a minute before it expires. */
export async function accessToken(scope = SCOPE_READ) {
  const cached = tokens.get(scope)
  if (cached && cached.exp > Date.now() + 60_000) return cached.value
  const sa = serviceAccount()
  if (!sa) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set.')
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  )
  const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(sa.private_key, 'base64url')
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`,
    }),
  })
  if (!res.ok) throw new Error(`token ${res.status}`)
  const data = await res.json()
  tokens.set(scope, { value: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 })
  return data.access_token
}
