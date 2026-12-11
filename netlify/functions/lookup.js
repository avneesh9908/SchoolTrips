import { csvToObjects } from '../../src/data/csv.js'
import { toStudent } from '../../src/data/normalize.js'
import { matchStudent } from '../../src/lib/identity.js'
import { GRADES, normalizeGradeId } from '../../src/lib/grades.js'
import { verifyGoogleIdToken, SignInError } from './googleToken.js'
import { issueListPass } from './studentList.js'
import { accessForSignIn } from './accessStore.js'

/**
 * Resolves a login against the school roster, server-side — a parent's, or from
 * Grade 7 up a student's own.
 *
 * The caller proves who they are with a Google ID token and nothing else. It
 * used to accept a typed email address or mobile number as the whole
 * credential, which meant knowing a parent's address was the same as being
 * them; that was removed on 2026-08-21. The token is verified in
 * `googleToken.js` before the roster is touched, so the email matched below is
 * one Google confirmed the caller owns, never one the caller chose.
 *
 * Why this exists at all: the roster feed sends no CORS headers, so a browser
 * cannot read it; and it carries addresses, dates of birth, blood groups and
 * Aadhaar names for every student, so it must never reach a browser wholesale.
 * This runs on the server, matches the credential, and returns ONLY the
 * caller's own children with only the four fields the UI needs.
 *
 * It imports the same normalize/csv modules the frontend uses, so column
 * handling cannot drift between the two.
 *
 * Portable by design: the handler is a thin wrapper: `resolveSignIn()` below is
 * plain JS and moves to Express, Vercel, Azure Functions or an IIS-hosted Node
 * app unchanged. Only the wrapper needs rewriting when hosting changes.
 */

const ROSTER_URL = process.env.ROSTER_CSV_URL
const CACHE_MS = 5 * 60 * 1000

/**
 * Staff who may see every grade, not just their own child's.
 *
 * Deliberately a server environment variable rather than config.json: the
 * client config is public, so the list would be readable by anyone. It is no
 * longer a credential on its own — a staff address still has to arrive with a
 * verified Google token for that address — but there is no reason to publish
 * which addresses hold full access.
 */
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
)

/**
 * Staff from the school's own staff feed (`StaffData.csv`), on top of ADMIN_EMAILS.
 *
 * An address opens every grade when it is listed in the feed's `SchoolEmailID`
 * column AND its domain is one of STAFF_EMAIL_DOMAINS. Both conditions matter:
 * students also hold @fsksurat.in addresses, so the domain alone must never be
 * enough; and the domain check keeps a stray personal address in the feed from
 * unlocking everything.
 *
 * ADMIN_EMAILS still works on its own, so the addresses already set on Railway
 * keep their access whether or not they appear in the feed.
 *
 * Only the email column is kept in memory. The feed carries staff birth dates,
 * addresses and phone numbers, and none of that is needed here.
 */
const STAFF_URL = process.env.STAFF_CSV_URL
const STAFF_DOMAINS = new Set(
  (process.env.STAFF_EMAIL_DOMAINS || 'fsksurat.in,fountainheadschools.org')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean)
)

let staffCache = { at: 0, emails: null }

async function loadStaffEmails() {
  if (!STAFF_URL) return new Set()
  if (staffCache.emails && Date.now() - staffCache.at < CACHE_MS) return staffCache.emails

  try {
    const res = await fetch(STAFF_URL, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error(`Staff feed returned HTTP ${res.status}.`)
    const emails = new Set(
      csvToObjects(await res.text())
        .map((r) => String(r.schoolemailid || '').trim().toLowerCase())
        .filter((e) => STAFF_DOMAINS.has(e.split('@')[1]))
    )
    staffCache = { at: Date.now(), emails }
    return emails
  } catch (err) {
    // A broken staff feed must not lock parents out: log it, keep the last good
    // list if there is one, and fall through to the roster.
    console.error('[lookup] staff feed unavailable:', err.message)
    return staffCache.emails || new Set()
  }
}

/** A super admin: may add and remove event managers on the Access screen. */
export function isSuperAdmin(email) {
  return ADMIN_EMAILS.has(String(email || '').toLowerCase())
}

/**
 * Who may open the Access screen: 'super' (ADMIN_EMAILS, or Role "super" in the
 * access sheet's Managers tab), 'manager' (any other row there), or '' for
 * everyone else. Read from the sheet's cache on every call, so a removal takes
 * effect within a minute.
 */
export function accessRoleFor(email, access) {
  const e = String(email || '').toLowerCase()
  if (isSuperAdmin(e)) return 'super'
  const row = (access?.managers || []).find((m) => m.email === e)
  return row ? row.role : ''
}

async function isStaff(email) {
  if (ADMIN_EMAILS.has(email)) return true
  if (!STAFF_DOMAINS.has(email.split('@')[1])) return false
  return (await loadStaffEmails()).has(email)
}

/**
 * One-off trip moves (2026-11-30): a student who goes on another group's trip
 * though the roster says otherwise, e.g. a Grade 10 student going to Manali.
 *
 *   TRIP_ACCESS="student@fsksurat.in=mlc, other@fsksurat.in=g5"
 *
 * Each entry is an email from the roster row (the student's own address, or a
 * parent's) and the trip id. The matching child's trip is REPLACED by that trip,
 * as for a Mavericks student, and only that child's: use the student's own
 * address so a sibling sharing the parent's address is not moved too.
 *
 * A server variable, not a sheet or a committed file: the school's sheets are
 * not ours to change, and the repo is public. An entry naming a trip that does
 * not exist is ignored, so a typo cannot open anything.
 */
const TRIP_ACCESS = new Map(
  (process.env.TRIP_ACCESS || '')
    .split(/[,;\n]/)
    .map((pair) => pair.split('=').map((p) => p.trim()))
    .filter(([email, trip]) => email && trip)
    .map(([email, trip]) => [email.toLowerCase(), normalizeGradeId(trip)])
    .filter(([, trip]) => GRADES.some((g) => g.id === trip))
)

/**
 * The trip a roster row has been moved to, or '' for none. The access sheet's
 * Exceptions tab (keyed by Student ID, set on the Access screen) wins; the older
 * TRIP_ACCESS variable still applies to anyone the sheet does not list.
 */
export function movedTripFor(student, exceptions = []) {
  const fromSheet = exceptions.find((x) => x.studentId === String(student.id))
  if (fromSheet && GRADES.some((g) => g.id === fromSheet.trip)) return fromSheet.trip
  for (const email of [...(student.studentEmails || []), ...(student.emails || [])]) {
    const trip = TRIP_ACCESS.get(email)
    if (trip) return trip
  }
  return ''
}

/** "vardan.kabra" -> "Vardan Kabra", just for the greeting. */
function nameFromEmail(email) {
  return email
    .split('@')[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
}

let cache = { at: 0, students: null }

export async function loadRoster() {
  if (!ROSTER_URL) {
    throw new Error('ROSTER_CSV_URL is not configured on the server.')
  }
  if (cache.students && Date.now() - cache.at < CACHE_MS) return cache.students

  const res = await fetch(ROSTER_URL)
  if (!res.ok) throw new Error(`Roster feed returned HTTP ${res.status}.`)

  const students = csvToObjects(await res.text()).map(toStudent)
  cache = { at: Date.now(), students }
  return students
}

/**
 * The portable core. Takes a raw Google credential, returns only what the
 * browser is allowed to see.
 */
export async function resolveSignIn(credential) {
  let identity
  try {
    identity = await verifyGoogleIdToken(credential)
  } catch (err) {
    if (err instanceof SignInError) return { status: err.status, body: { error: err.message } }
    // A missing GOOGLE_CLIENT_ID lands here. Say so plainly in the log; the
    // parent gets the generic outage message, because a misconfigured server is
    // not something they can act on.
    console.error('[lookup] token verification failed:', err.message)
    return { status: 503, body: { error: 'Sign-in is not available right now. Please contact the school office.' } }
  }

  const { email, name } = identity
  const access = await accessForSignIn()
  const accessRole = accessRoleFor(email, access)

  // Staff are checked before the roster is even loaded — they have no child row.
  // An event manager signs in as staff too: managing trips means seeing them all.
  if (accessRole || (await isStaff(email))) {
    return {
      status: 200,
      body: {
        role: 'admin',
        parentName: name || nameFromEmail(email),
        students: [],
        listPass: issueListPass(email),
        ...(accessRole ? { access: accessRole } : {}),
      },
    }
  }

  const roster = await loadRoster()
  // `matchStudent` carries the grade rule: a parent contact opens any grade, a
  // student's own address only Grade 7 and above.
  const matched = roster
    .map((s) => ({ student: s, as: matchStudent(s, { kind: 'email', value: email }) }))
    .filter((m) => m.as)

  if (matched.length === 0) {
    // Same reply for an address nobody knows, an address with no children, and a
    // junior student's own address. Less about secrecy than it was — a caller now
    // has to own the account to get any answer at all — but one wording is still
    // the right answer to "why did this not work", and the rule is on the login
    // screen where it can be read before signing in.
    return {
      status: 403,
      body: {
        error:
          'No student is registered against this Google account. Students in Grade 6 and below ' +
          "cannot sign in themselves — please use the parent's school email address.",
      },
    }
  }

  const matches = matched.map((m) => m.student)
  // A student signing in is greeted by their own name; a parent by theirs.
  const signedInAs = matched[0].as

  return {
    status: 200,
    body: {
      role: 'parent',
      signedInAs,
      parentName: signedInAs === 'student' ? matches[0].name : matches[0].parentName,
      // Lets this browser read the grade's private student list for a while (studentList.js).
      listPass: issueListPass(email),
      // Deliberately minimal: no emails, phones, addresses, DOB or blood group
      // ever cross this boundary.
      students: matches.map((s) => ({
        id: s.id,
        name: s.name,
        grade: s.grade,
        section: s.section,
        // Only present for a moved student (Access screen or TRIP_ACCESS); `tripGradeFor` reads it.
        ...(movedTripFor(s, access.exceptions) ? { trip: movedTripFor(s, access.exceptions) } : {}),
      })),
    },
  }
}

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
}

export default async function handler(request) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Use POST.' }), { status: 405, headers: JSON_HEADERS })
  }

  let credential
  try {
    credential = (await request.json())?.credential
  } catch {
    return new Response(JSON.stringify({ error: 'Expected a JSON body.' }), { status: 400, headers: JSON_HEADERS })
  }

  try {
    const { status, body } = await resolveSignIn(credential)
    return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
  } catch (err) {
    console.error('[lookup]', err)
    return new Response(
      JSON.stringify({ error: 'Could not reach the school roster right now.' }),
      { status: 502, headers: JSON_HEADERS }
    )
  }
}

export const config = { path: '/api/lookup' }
