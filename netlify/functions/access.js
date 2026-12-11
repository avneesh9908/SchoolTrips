import { verifyListPass } from './studentList.js'
import { loadRoster, accessRoleFor, movedTripFor, isSuperAdmin } from './lookup.js'
import { isConfigured, loadAccess, saveAccess } from './accessStore.js'
import { GRADES, gradeById, tripGradeFor } from '../../src/lib/grades.js'

/**
 * POST /api/access — the Access screen's one endpoint (2026-12-11).
 *
 * The caller proves who they are with the pass `/api/lookup` issued after a
 * verified Google sign-in. Their role is then re-read on EVERY request (super
 * admin from ADMIN_EMAILS, manager from the access sheet), so a removed manager
 * loses the screen within a minute even with a pass still in hand.
 *
 *   { pass, action: 'state' }                         exceptions, managers, last reset
 *   { pass, action: 'search', q }                     roster students by name or ID
 *   { pass, action: 'add', studentId, trip }          move one student to a trip
 *   { pass, action: 'remove', studentId }             back to the roster's trip
 *   { pass, action: 'reset', count }                  clear every exception (count must match)
 *   { pass, action: 'undoReset' }                     restore the last reset
 *   { pass, action: 'addManager', email, role }       super admin only; role 'manager' or 'super'
 *   { pass, action: 'removeManager', email }          super admin only; not yourself, not ADMIN_EMAILS
 *
 * The roster carries contact details, birth dates and Aadhaar names; none of it
 * leaves here. A student is sent as id, name, grade, section and trip only.
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TRIP_IDS = new Set(GRADES.map((g) => g.id))

const now = () =>
  new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })

const fail = (status, error) => ({ status, body: { error } })

/** What a student looks like to the Access screen: no contact details, ever. */
function publicStudent(s, exceptions) {
  const trip = movedTripFor(s, exceptions)
  return {
    id: String(s.id),
    name: s.name,
    grade: s.grade,
    section: s.section,
    trip: tripGradeFor(trip ? { ...s, trip } : s) || '',
  }
}

function lastReset(history) {
  const latest = history[history.length - 1]
  if (!latest) return null
  const rows = history.filter((h) => h.resetId === latest.resetId)
  return { id: latest.resetId, on: latest.resetOn, by: latest.resetBy, count: rows.length }
}

async function stateFor(role, access) {
  const roster = await loadRoster()
  const byId = new Map(roster.map((s) => [String(s.id), s]))
  return {
    role,
    exceptions: access.exceptions.map((e) => {
      const live = byId.get(e.studentId)
      return {
        ...e,
        // What the roster says today, so the manager can see a grade that moved on.
        liveGrade: live?.grade || '',
        liveSection: live?.section || '',
        onRoster: Boolean(live),
        gradeChanged: Boolean(live) && gradeById(live.grade).full !== e.grade,
      }
    }),
    managers: access.managers,
    lastReset: lastReset(access.history),
    trips: GRADES.map((g) => ({ id: g.id, label: g.full })),
  }
}

export async function resolveAccess(body = {}) {
  const pass = verifyListPass(body.pass)
  if (!pass) return fail(401, 'Please sign in again.')
  if (!isConfigured()) {
    return fail(503, 'The access sheet is not set up on the server yet (ACCESS_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON).')
  }

  const me = String(pass.e || '').toLowerCase()
  let access
  try {
    access = await loadAccess()
  } catch (err) {
    console.error('[access]', err.message)
    return fail(502, 'The access sheet could not be read. Check it is shared with the service account as Editor.')
  }
  const role = accessRoleFor(me, access)
  if (!role) return fail(403, 'Only event managers can open this screen.')

  try {
    switch (body.action) {
      case 'state':
        return { status: 200, body: await stateFor(role, access) }

      case 'search': {
        const q = String(body.q || '').trim().toLowerCase()
        if (q.length < 2) return { status: 200, body: { students: [] } }
        const words = q.split(/\s+/)
        const roster = await loadRoster()
        const hits = roster
          .filter((s) => String(s.id).toLowerCase() === q || words.every((w) => String(s.name || '').toLowerCase().includes(w)))
          .slice(0, 15)
          .map((s) => publicStudent(s, access.exceptions))
        return { status: 200, body: { students: hits } }
      }

      case 'add': {
        const studentId = String(body.studentId || '').trim()
        const trip = String(body.trip || '').trim().toLowerCase()
        if (!TRIP_IDS.has(trip)) return fail(400, 'Pick a trip from the list.')
        const student = (await loadRoster()).find((s) => String(s.id) === studentId)
        if (!student) return fail(400, 'That student is not on the school roster.')
        const entry = {
          studentId,
          name: student.name,
          grade: gradeById(student.grade).full,
          section: student.section,
          trip,
          addedBy: me,
          addedOn: now(),
        }
        const exceptions = [...access.exceptions.filter((e) => e.studentId !== studentId), entry]
        const saved = await saveAccess({ exceptions })
        return { status: 200, body: await stateFor(role, saved) }
      }

      case 'remove': {
        const studentId = String(body.studentId || '').trim()
        const exceptions = access.exceptions.filter((e) => e.studentId !== studentId)
        if (exceptions.length === access.exceptions.length) return fail(400, 'That student has no exception.')
        const saved = await saveAccess({ exceptions })
        return { status: 200, body: await stateFor(role, saved) }
      }

      case 'reset': {
        // The screen sends the count it showed in its confirmation. If someone
        // else changed the list meanwhile, refuse rather than clear more than
        // the manager agreed to.
        if (Number(body.count) !== access.exceptions.length) {
          return fail(409, 'The list changed while you were looking. Please check it and try again.')
        }
        if (!access.exceptions.length) return fail(400, 'There is nothing to reset.')
        const resetId = Date.now().toString(36)
        const resetOn = now()
        const cleared = access.exceptions.map((e) => ({ ...e, resetId, resetOn, resetBy: me }))
        const saved = await saveAccess({ exceptions: [], history: [...access.history, ...cleared] })
        return { status: 200, body: await stateFor(role, saved) }
      }

      case 'undoReset': {
        const last = lastReset(access.history)
        if (!last) return fail(400, 'There is no reset to undo.')
        const batch = access.history.filter((h) => h.resetId === last.id)
        const have = new Set(access.exceptions.map((e) => e.studentId))
        const restored = batch
          .filter((h) => !have.has(h.studentId))
          .map(({ studentId, name, grade, section, trip, addedBy, addedOn }) => ({ studentId, name, grade, section, trip, addedBy, addedOn }))
        const saved = await saveAccess({
          exceptions: [...access.exceptions, ...restored],
          history: access.history.filter((h) => h.resetId !== last.id),
        })
        return { status: 200, body: await stateFor(role, saved) }
      }

      case 'addManager':
      case 'removeManager': {
        if (role !== 'super') return fail(403, 'Only a super admin can change admins.')
        const email = String(body.email || '').trim().toLowerCase()
        if (!EMAIL.test(email)) return fail(400, 'Enter a full email address.')
        // Server super admins (ADMIN_EMAILS) are the fixed owners: the screen can
        // neither add nor remove them, so nobody can lock them out.
        if (isSuperAdmin(email)) return fail(400, 'That address is a super admin set on the server. It cannot be changed here.')
        if (email === me) return fail(400, 'You cannot change your own access. Ask another super admin.')
        const others = access.managers.filter((m) => m.email !== email)
        if (body.action === 'removeManager' && others.length === access.managers.length) {
          return fail(400, 'That address is not an admin.')
        }
        const newRole = body.role === 'super' ? 'super' : 'manager'
        const managers =
          body.action === 'addManager' ? [...others, { email, role: newRole, addedBy: me, addedOn: now() }] : others
        const saved = await saveAccess({ managers })
        return { status: 200, body: await stateFor(role, saved) }
      }

      default:
        return fail(400, 'Unknown action.')
    }
  } catch (err) {
    console.error('[access]', err.message)
    return fail(502, 'The change could not be saved to the access sheet. Please try again.')
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }

export default async function handler(request) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Use POST.' }), { status: 405, headers: JSON_HEADERS })
  }
  let body
  try {
    body = await request.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Expected a JSON body.' }), { status: 400, headers: JSON_HEADERS })
  }
  const { status, body: out } = await resolveAccess(body || {})
  return new Response(JSON.stringify(out), { status, headers: JSON_HEADERS })
}

export const config = { path: '/api/access' }
