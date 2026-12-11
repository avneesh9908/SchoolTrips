import { accessToken, serviceAccount, SCOPE_WRITE } from './googleServiceAccount.js'

/**
 * Trip access, kept in the APP'S OWN Google Sheet (2026-12-11).
 *
 * Not one of the school's sheets: a sheet made for this app, shared with the
 * service account as Editor, and edited only through the Access screen. The
 * roster stays the source of truth for grade and section; this sheet holds
 * only the exceptions an event manager makes, plus who those managers are.
 *
 *   ACCESS_SHEET_ID              the sheet's id (or its full link).
 *   GOOGLE_SERVICE_ACCOUNT_JSON  see googleServiceAccount.js.
 *
 * Three tabs, created on first use if missing:
 *   Managers       Email | Role | Added by | Added on     (Role: super or manager)
 *   Exceptions     Student ID | Student name | Roster grade | Roster section | Trip | Added by | Added on
 *   Reset history  Reset ID | Reset on | Reset by | Student ID | Student name | Roster grade | Roster section | Trip | Added by | Added on
 *
 * An exception is keyed by Student ID, which stays the same from year to year.
 * It never stores a grade to decide anything: "Roster grade" is only a note of
 * what the roster said when it was made, for the manager to read.
 *
 * Writes replace a whole tab. The tabs are small (tens of rows) and a single
 * event manager edits them, so last-write-wins is acceptable.
 */

export const TABS = {
  managers: { title: 'Managers', header: ['Email', 'Role', 'Added by', 'Added on'] },
  exceptions: {
    title: 'Exceptions',
    header: ['Student ID', 'Student name', 'Roster grade', 'Roster section', 'Trip', 'Added by', 'Added on'],
  },
  history: {
    title: 'Reset history',
    header: ['Reset ID', 'Reset on', 'Reset by', 'Student ID', 'Student name', 'Roster grade', 'Roster section', 'Trip', 'Added by', 'Added on'],
  },
}

const CACHE_MS = 60 * 1000

/** Accepts a bare id or a full docs.google.com link. */
export function sheetId() {
  const raw = String(process.env.ACCESS_SHEET_ID || '').trim()
  const m = raw.match(/\/d\/([A-Za-z0-9_-]{20,100})/) || raw.match(/^([A-Za-z0-9_-]{20,100})$/)
  return m ? m[1] : ''
}

export function isConfigured() {
  return Boolean(sheetId() && serviceAccount())
}

const base = () => `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId())}`
const quote = (title) => `'${title.replace(/'/g, "''")}'`

async function google(path, init = {}) {
  const res = await fetch(`${base()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${await accessToken(SCOPE_WRITE)}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  })
  if (!res.ok) {
    const err = new Error(`Access sheet: Google answered HTTP ${res.status}.`)
    err.status = res.status
    throw err
  }
  return res.json()
}

let tabsReady = false
async function ensureTabs() {
  if (tabsReady) return
  const meta = await google('?fields=sheets.properties.title')
  const have = new Set((meta.sheets || []).map((s) => s.properties.title))
  const missing = Object.values(TABS).filter((t) => !have.has(t.title))
  if (missing.length) {
    await google(':batchUpdate', {
      method: 'POST',
      body: JSON.stringify({ requests: missing.map((t) => ({ addSheet: { properties: { title: t.title } } })) }),
    })
    for (const t of missing) await writeRows(t, [])
  }
  tabsReady = true
}

const cell = (row, i) => String(row?.[i] ?? '').trim()

function parse(key, rows) {
  const body = (rows || []).slice(1).filter((r) => r.some((c) => String(c).trim()))
  if (key === 'managers') {
    return body
      .map((r) => ({
        email: cell(r, 0).toLowerCase(),
        // Anything but "super" is a manager, so a typo can never grant more.
        role: cell(r, 1).toLowerCase() === 'super' ? 'super' : 'manager',
        addedBy: cell(r, 2),
        addedOn: cell(r, 3),
      }))
      .filter((m) => m.email)
  }
  if (key === 'exceptions') {
    return body
      .map((r) => ({
        studentId: cell(r, 0),
        name: cell(r, 1),
        grade: cell(r, 2),
        section: cell(r, 3),
        trip: cell(r, 4).toLowerCase(),
        addedBy: cell(r, 5),
        addedOn: cell(r, 6),
      }))
      .filter((e) => e.studentId && e.trip)
  }
  return body
    .map((r) => ({
      resetId: cell(r, 0),
      resetOn: cell(r, 1),
      resetBy: cell(r, 2),
      studentId: cell(r, 3),
      name: cell(r, 4),
      grade: cell(r, 5),
      section: cell(r, 6),
      trip: cell(r, 7).toLowerCase(),
      addedBy: cell(r, 8),
      addedOn: cell(r, 9),
    }))
    .filter((h) => h.resetId && h.studentId)
}

const toRow = {
  managers: (m) => [m.email, m.role, m.addedBy, m.addedOn],
  exceptions: (e) => [e.studentId, e.name, e.grade, e.section, e.trip, e.addedBy, e.addedOn],
  history: (h) => [h.resetId, h.resetOn, h.resetBy, h.studentId, h.name, h.grade, h.section, h.trip, h.addedBy, h.addedOn],
}

async function writeRows(tab, rows) {
  const range = encodeURIComponent(quote(tab.title))
  await google(`/values/${range}:clear`, { method: 'POST', body: '{}' })
  await google(`/values/${range}?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values: [tab.header, ...rows] }),
  })
}

let cache = { at: 0, state: null }

/** Every tab, parsed. Cached for a minute; a write refreshes it at once. */
export async function loadAccess({ fresh = false } = {}) {
  if (!fresh && cache.state && Date.now() - cache.at < CACHE_MS) return cache.state
  await ensureTabs()
  const ranges = Object.values(TABS)
    .map((t) => `ranges=${encodeURIComponent(quote(t.title))}`)
    .join('&')
  const data = await google(`/values:batchGet?${ranges}&valueRenderOption=FORMATTED_VALUE`)
  const values = (data.valueRanges || []).map((v) => v.values || [])
  const state = {
    managers: parse('managers', values[0]),
    exceptions: parse('exceptions', values[1]),
    history: parse('history', values[2]),
  }
  cache = { at: Date.now(), state }
  return state
}

/** Replaces the given tabs with new contents, then refreshes the cache. */
export async function saveAccess(changes) {
  await ensureTabs()
  for (const key of Object.keys(changes)) {
    await writeRows(TABS[key], changes[key].map(toRow[key]))
  }
  cache = { at: 0, state: null }
  return loadAccess({ fresh: true })
}

/**
 * For sign-in: never throws. An access sheet that is unset or unreachable must
 * not lock anyone out, so it falls back to the last good copy, else to nothing.
 */
export async function accessForSignIn() {
  if (!isConfigured()) return { managers: [], exceptions: [], history: [] }
  try {
    return await loadAccess()
  } catch (err) {
    console.error('[access] sheet unavailable:', err.message)
    return cache.state || { managers: [], exceptions: [], history: [] }
  }
}

/** Test hook: forget cached tabs and state. */
export function _resetForTests() {
  tabsReady = false
  cache = { at: 0, state: null }
}
