import { useCallback, useEffect, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { gradeById } from '../lib/grades'
import { accessCall } from '../data/accessApi'

/**
 * The Access screen (2026-12-11). Every student follows the school roster: their
 * grade's trip, or MLC for Mavericks. An event manager adds EXCEPTIONS here
 * ("this Grade 6 student goes with Grade 10"), and once a year clicks Reset so
 * everyone follows the roster again. A super admin also adds and removes the
 * event managers. Everything is saved in the app's own Google Sheet by the
 * server (netlify/functions/access.js); this page holds nothing of its own.
 */
export default function AccessPage() {
  const { accessRole, session } = useAuth()
  const pass = session?.listPass || ''
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const run = useCallback(
    async (action, extra, done) => {
      setBusy(true)
      setError('')
      setNotice('')
      try {
        const next = await accessCall(pass, action, extra)
        if (next.exceptions) setState(next)
        if (done) setNotice(done)
        return next
      } catch (err) {
        setError(err.message)
        return null
      } finally {
        setBusy(false)
      }
    },
    [pass]
  )

  useEffect(() => {
    if (accessRole) run('state')
  }, [accessRole, run])

  if (!accessRole) return <Navigate to="/children" replace />

  const tripLabel = (id) => state?.trips.find((t) => t.id === id)?.label || gradeById(id).full

  return (
    <div className="access">
      <header className="access-head">
        <p className="access-eyebrow">{accessRole === 'super' ? 'Super admin' : 'Event manager'}</p>
        <h2>Trip access</h2>
        <p className="access-lede">
          Every student follows the school roster: their own grade's trip, or MLC for Mavericks. Add an exception
          here only for a student who goes with a different group. Next year, click <strong>Reset</strong> and
          everyone follows the roster again.
        </p>
      </header>

      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="access-notice" role="status">{notice}</p>}

      {!state && !error && <p className="empty-note">Loading…</p>}

      {state && (
        <>
          <MoveStudent pass={pass} trips={state.trips} tripLabel={tripLabel} busy={busy} run={run} />
          <Exceptions state={state} tripLabel={tripLabel} busy={busy} run={run} />
          <NewYear state={state} busy={busy} run={run} />
          {accessRole === 'super' && <Managers state={state} me={session?.identifier || ''} busy={busy} run={run} />}
        </>
      )}
    </div>
  )
}

function MoveStudent({ pass, trips, tripLabel, busy, run }) {
  const [q, setQ] = useState('')
  const [results, setResults] = useState([])
  const [searching, setSearching] = useState(false)
  const [picked, setPicked] = useState({})

  useEffect(() => {
    const term = q.trim()
    if (term.length < 2) {
      setResults([])
      return undefined
    }
    let live = true
    setSearching(true)
    const t = setTimeout(() => {
      accessCall(pass, 'search', { q: term })
        .then((r) => live && setResults(r.students || []))
        .catch(() => live && setResults([]))
        .finally(() => live && setSearching(false))
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [q, pass])

  const move = async (s) => {
    const trip = picked[s.id]
    if (!trip) return
    const ok = await run('add', { studentId: s.id, trip }, `${s.name} now goes on the ${tripLabel(trip)} trip.`)
    if (ok) {
      setQ('')
      setPicked({})
    }
  }

  return (
    <section className="panel access-block">
      <h3>Move a student to another trip</h3>
      <label className="access-label" htmlFor="access-search">Search by student name or ID</label>
      <input
        id="access-search"
        className="access-input"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="e.g. Para Bafna"
        autoComplete="off"
      />
      {searching && <p className="empty-note">Searching the roster…</p>}
      {!searching && q.trim().length >= 2 && results.length === 0 && (
        <p className="empty-note">No student on the roster matches “{q.trim()}”.</p>
      )}
      {results.length > 0 && (
        <ul className="access-results">
          {results.map((s) => (
            <li key={s.id}>
              <div className="access-who">
                <span className="n">{s.name}</span>
                <span className="m">
                  {gradeById(s.grade).full}
                  {s.section ? ` · ${s.section}` : ''} · ID {s.id} · goes on: {tripLabel(s.trip)}
                </span>
              </div>
              <div className="access-actions">
                <select
                  className="access-select"
                  value={picked[s.id] || ''}
                  onChange={(e) => setPicked((p) => ({ ...p, [s.id]: e.target.value }))}
                  aria-label={`Trip for ${s.name}`}
                >
                  <option value="">Choose a trip…</option>
                  {trips.map((t) => (
                    <option key={t.id} value={t.id}>{t.label}</option>
                  ))}
                </select>
                <button className="ghostbtn is-strong" disabled={busy || !picked[s.id]} onClick={() => move(s)}>
                  Move
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Exceptions({ state, tripLabel, busy, run }) {
  const list = state.exceptions
  return (
    <section className="panel access-block">
      <h3>Exceptions this year ({list.length})</h3>
      {list.length === 0 ? (
        <p className="empty-note">No exceptions. Every student follows the roster.</p>
      ) : (
        <ul className="access-results">
          {list.map((e) => (
            <li key={e.studentId}>
              <div className="access-who">
                <span className="n">{e.name}</span>
                <span className="m">
                  {e.grade}
                  {e.section ? ` · ${e.section}` : ''} → <strong>{tripLabel(e.trip)}</strong> trip · added by {e.addedBy}, {e.addedOn}
                </span>
                {!e.onRoster && <span className="access-flag">No longer on the roster</span>}
                {e.gradeChanged && (
                  <span className="access-flag">
                    Roster now says {gradeById(e.liveGrade).full}. Reset or remove when the new year starts.
                  </span>
                )}
              </div>
              <div className="access-actions">
                <button
                  className="ghostbtn"
                  disabled={busy}
                  onClick={() => run('remove', { studentId: e.studentId }, `${e.name} follows the roster again.`)}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function NewYear({ state, busy, run }) {
  const [confirming, setConfirming] = useState(false)
  const count = state.exceptions.length
  const last = state.lastReset

  const reset = async () => {
    const ok = await run('reset', { count }, `Reset done. ${count} exceptions cleared; everyone follows the roster.`)
    if (ok) setConfirming(false)
  }

  return (
    <section className="panel access-block">
      <h3>New year reset</h3>
      <p className="access-lede">
        Click this when the new trip season starts, after the roster has moved everyone up a grade. All exceptions
        are cleared and every student follows the roster again. A copy is kept, so you can undo it.
      </p>
      {!confirming ? (
        <button className="ghostbtn" disabled={busy || count === 0} onClick={() => setConfirming(true)}>
          Reset all exceptions ({count})
        </button>
      ) : (
        <div className="access-confirm" role="alertdialog" aria-label="Confirm reset">
          <p>
            This clears <strong>{count}</strong> {count === 1 ? 'exception' : 'exceptions'}. Every student will
            follow the roster. Continue?
          </p>
          <div className="access-actions">
            <button className="ghostbtn is-strong" disabled={busy} onClick={reset}>Yes, reset</button>
            <button className="ghostbtn" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      )}
      {last && (
        <p className="access-last">
          Last reset: {last.on} by {last.by}, {last.count} cleared.{' '}
          <button
            className="linkbtn"
            disabled={busy}
            onClick={() => run('undoReset', {}, `Undone. ${last.count} exceptions restored.`)}
          >
            Undo last reset
          </button>
        </p>
      )}
    </section>
  )
}

const ROLE_LABEL = { super: 'Super admin', manager: 'Event manager' }

function Managers({ state, me, busy, run }) {
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('manager')
  const [err, setErr] = useState('')

  const add = async (e) => {
    e.preventDefault()
    const value = email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setErr('Enter a full email address.')
      return
    }
    const ok = await run('addManager', { email: value, role }, `${value} is now a ${ROLE_LABEL[role].toLowerCase()}.`)
    if (ok) {
      setEmail('')
      setRole('manager')
    }
  }

  return (
    <section className="panel access-block">
      <h3>Admins</h3>
      <p className="access-lede">
        <strong>Event managers</strong> move students and reset. <strong>Super admins</strong> can also add and
        remove admins. Super admins set on the server are not listed here and cannot be removed from this screen.
      </p>
      {state.managers.length === 0 ? (
        <p className="empty-note">No admins added yet.</p>
      ) : (
        <ul className="access-results">
          {state.managers.map((m) => (
            <li key={m.email}>
              <div className="access-who">
                <span className="n">{m.email}</span>
                <span className="m">
                  <span className={`access-role is-${m.role}`}>{ROLE_LABEL[m.role]}</span> · added by {m.addedBy}, {m.addedOn}
                </span>
              </div>
              <div className="access-actions">
                {m.email === me ? (
                  <span className="access-me">You</span>
                ) : (
                  <button
                    className="ghostbtn"
                    disabled={busy}
                    onClick={() => run('removeManager', { email: m.email }, `${m.email} is no longer an admin.`)}
                  >
                    Remove
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <form className="access-add" onSubmit={add} noValidate>
        <label className="access-label" htmlFor="access-manager">Add an admin (their Google email)</label>
        <div className="access-actions">
          <input
            id="access-manager"
            className="access-input"
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value)
              setErr('')
            }}
            placeholder="name@fsksurat.in"
          />
          <select
            className="access-select"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            aria-label="Role for the new admin"
          >
            <option value="manager">Event manager</option>
            <option value="super">Super admin</option>
          </select>
          <button className="ghostbtn is-strong" disabled={busy} type="submit">Add</button>
        </div>
        {err && <p className="access-err">{err}</p>}
      </form>
    </section>
  )
}
