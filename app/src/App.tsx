import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { FilterBar } from './FilterBar'
import {
  clearShots,
  deleteSession,
  deviceLink,
  loadInviteCode,
  loadLastUsername,
  loadTab,
  loadUserData,
  mergeShots,
  onInviteRejected,
  saveFilters,
  saveLastUsername,
  saveTab,
  takeInviteFromUrl,
} from './lib/db'
import { InviteRequired, Login } from './Login'
import { receiveFromPortal, takeImportTokenFromUrl, type ImportSummary } from './lib/bridge'
import { parseTrackmanCsv } from './lib/parse'
import { applyFilters, sessionsOf } from './lib/stats'
import { DEFAULT_FILTERS, type Filters, type Shot, type Tab } from './lib/types'
import { AttackLaunch } from './views/AttackLaunch'
import { BallFlight } from './views/BallFlight'
import { Dispersion } from './views/Dispersion'
import { ExportGuide } from './views/ExportGuide'
import { Explorer } from './views/Explorer'
import { FaceControl } from './views/FaceControl'
import { Impact } from './views/Impact'
import { Overview } from './views/Overview'
import { Shots } from './views/Shots'
import { StrikeCarry } from './views/StrikeCarry'
import { Trends } from './views/Trends'

const TABS: [Tab, string][] = [
  ['overview', 'Overview'],
  ['dispersion', 'Dispersion'],
  ['impact', 'Impact'],
  ['face', 'Face and path'],
  ['attack', 'Attack and launch'],
  ['flight', 'Ball flight'],
  ['trends', 'Trends'],
  ['explorer', 'Explorer'],
  ['shots', 'Shots'],
]

// Before the first render, so the stored code and username are in place for the initial state.
takeInviteFromUrl()
// Opened by the export bookmark on the Trackman portal?
const initialImportToken = takeImportTokenFromUrl()

export default function App() {
  const [hasCode, setHasCode] = useState(() => loadInviteCode() !== null)
  const [username, setUsername] = useState<string | null>(loadLastUsername)
  // Kept up here so it survives the login screen: the import starts once someone is logged in.
  const [importToken, setImportToken] = useState(initialImportToken)
  const importDone = useCallback(() => setImportToken(null), [])

  useEffect(() => {
    // A link opened in a tab that already runs the app only changes the hash.
    const onHash = () => {
      if (location.hash.startsWith('#import=')) {
        const token = takeImportTokenFromUrl()
        if (token) setImportToken(token)
        return
      }
      if (!location.hash.startsWith('#invite=')) return
      takeInviteFromUrl()
      setHasCode(loadInviteCode() !== null)
      setUsername(loadLastUsername())
    }
    window.addEventListener('hashchange', onHash)
    const unsubscribe = onInviteRejected(() => setHasCode(false))
    return () => {
      window.removeEventListener('hashchange', onHash)
      unsubscribe()
    }
  }, [])

  const switchUser = useCallback((name: string | null) => {
    saveLastUsername(name)
    setUsername(name)
  }, [])
  const logOut = useCallback(() => switchUser(null), [switchUser])

  if (!hasCode) return <InviteRequired />
  if (!username) return <Login onLogin={switchUser} />
  // Keyed so switching user starts from a clean state.
  return (
    <UserApp
      key={username}
      username={username}
      onSwitchUser={logOut}
      importToken={importToken}
      onImportDone={importDone}
    />
  )
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

function UserApp({
  username,
  onSwitchUser,
  importToken,
  onImportDone,
}: {
  username: string
  onSwitchUser: () => void
  importToken: string | null
  onImportDone: () => void
}) {
  const [shots, setShots] = useState<Shot[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [tab, setTab] = useState<Tab>(() => {
    const t = loadTab()
    return TABS.some(([id]) => id === t) ? (t as Tab) : 'overview'
  })
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(() =>
    importToken ? { text: 'Waiting for your shots from the Trackman tab…' } : null,
  )
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const [showGuide, setShowGuide] = useState(() => location.hash === '#export')

  useEffect(() => {
    const onHash = () => setShowGuide(location.hash === '#export')
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const [loadAttempt, setLoadAttempt] = useState(0)

  useEffect(() => {
    let live = true
    loadUserData(username)
      .then((data) => {
        if (!live) return
        // The user was removed on the server: back to the login.
        if (!data) return onSwitchUser()
        setShots(data.shots)
        if (data.filters) setFilters({ ...DEFAULT_FILTERS, ...data.filters })
      })
      .catch((e) => live && setLoadError(errorText(e)))
    return () => {
      live = false
    }
  }, [username, onSwitchUser, loadAttempt])

  function retryLoad() {
    setLoadError(null)
    setLoadAttempt((n) => n + 1)
  }

  useEffect(() => () => clearTimeout(saveTimer.current), [])

  function updateFilters(f: Filters) {
    setFilters(f)
    // Debounced: dragging the month slider fires many changes.
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      saveFilters(username, f).catch((e) => setMessage({ text: errorText(e), error: true }))
    }, 500)
  }

  function updateTab(t: Tab) {
    setTab(t)
    saveTab(t)
  }

  // Kept in a ref so the Trackman bridge (set up once) always sees the current shots.
  const shotsRef = useRef(shots)
  useLayoutEffect(() => {
    shotsRef.current = shots
  }, [shots])

  async function importCsvs(texts: string[]): Promise<ImportSummary> {
    if (location.hash === '#export') location.hash = ''
    const parsed = texts.flatMap(parseTrackmanCsv)
    const before = new Set((shotsRef.current ?? []).map((s) => s.activityId))
    const { all, added, updated } = await mergeShots(username, parsed)
    const sessions = sessionsOf(all)
    const newSessions = sessions.filter((s) => !before.has(s.id)).length
    shotsRef.current = all
    setShots(all)
    setMessage({
      text: `Imported ${added} new shots in ${newSessions} new sessions and updated ${updated} already stored shots.`,
    })
    return { added, newSessions, updated, sessions: sessions.map(({ id, kind, time }) => ({ id, kind, time })) }
  }

  async function importFiles(files: FileList | null) {
    if (!files?.length) return
    try {
      await importCsvs(await Promise.all([...files].map((f) => f.text())))
    } catch (e) {
      setMessage({ text: errorText(e), error: true })
    }
  }

  // The hand-off starts once the shots are loaded; the import goes through a ref so it never uses a
  // stale render's closures.
  const importRef = useRef(importCsvs)
  useLayoutEffect(() => {
    importRef.current = importCsvs
  })
  const loaded = shots !== null
  useEffect(() => {
    if (!loaded || !importToken) return
    return receiveFromPortal(importToken, username, {
      onCsv: async (csv) => {
        setMessage({ text: 'Importing shots from Trackman…' })
        try {
          return await importRef.current([csv])
        } catch (e) {
          setMessage({ text: errorText(e), error: true })
          throw e
        }
      },
      onWaiting: () => setMessage({ text: 'Waiting for your shots from the Trackman tab…' }),
      onError: (text) => setMessage({ text, error: true }),
      onDone: onImportDone,
    })
  }, [loaded, importToken, username, onImportDone])

  async function removeSession(id: string) {
    try {
      await deleteSession(username, id)
      setShots((s) => s && s.filter((shot) => shot.activityId !== id))
    } catch (e) {
      setMessage({ text: errorText(e), error: true })
    }
  }

  async function copyDeviceLink() {
    const link = deviceLink(username)
    try {
      await navigator.clipboard.writeText(link)
      setMessage({ text: 'Link copied. Open it on your other device to log in as ' + username + '. Keep it private.' })
    } catch {
      // Clipboard blocked: let the user copy it by hand.
      prompt('Copy this link and open it on your other device:', link)
    }
  }

  async function clearAll() {
    if (!confirm(`Delete all of ${username}'s shots? This affects every device.`)) return
    try {
      await clearShots(username)
      setShots([])
      updateFilters(DEFAULT_FILTERS)
    } catch (e) {
      setMessage({ text: errorText(e), error: true })
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragging(false)
    importFiles(e.dataTransfer.files)
  }

  const filtered = useMemo(() => (shots ? applyFilters(shots, filters) : []), [shots, filters])

  if (shots === null)
    return (
      <div className="app">
        {loadError ? (
          <div className="notice error" role="alert">
            <span>{loadError}</span>
            <button className="ghost" onClick={retryLoad}>Retry</button>
            <button className="ghost" onClick={onSwitchUser}>
              Switch user
            </button>
          </div>
        ) : (
          <p className="empty muted">Loading {username}'s shots…</p>
        )}
      </div>
    )

  const uploadInput = (
    <input
      ref={fileInput}
      type="file"
      accept=".csv,text/csv"
      multiple
      hidden
      onChange={(e) => {
        importFiles(e.target.files)
        e.target.value = ''
      }}
    />
  )

  return (
    <div
      className={dragging ? 'app dragging' : 'app'}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={onDrop}
    >
      {uploadInput}
      <header className="top">
        <div className="brand">
          <h1>Trackman Insights</h1>
          <span className="muted">
            Logged in as <strong>{username}</strong> ·{' '}
            <button className="link" onClick={onSwitchUser}>
              Switch user
            </button>{' '}
            ·{' '}
            <button className="link" onClick={copyDeviceLink}>
              Link for your other devices
            </button>
          </span>
        </div>
        <div className="top-actions">
          {showGuide ? (
            <a className="button ghost" href="#">
              ← Back
            </a>
          ) : (
            <a className="button ghost" href="#export">
              How to export
            </a>
          )}
          <button className="primary" onClick={() => fileInput.current?.click()}>
            Upload CSV
          </button>
          {shots.length > 0 && (
            <button className="ghost" onClick={clearAll}>
              Clear all
            </button>
          )}
        </div>
      </header>

      {message && (
        <div className={message.error ? 'notice error' : 'notice'} role="status">
          <span>{message.text}</span>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => setMessage(null)}>
            ✕
          </button>
        </div>
      )}

      {showGuide ? (
        <ExportGuide onUpload={() => fileInput.current?.click()} />
      ) : shots.length === 0 ? (
        <>
          <button className="dropzone" onClick={() => fileInput.current?.click()}>
            <strong>Drop a Trackman CSV export here</strong>
            <span className="muted">
              or click to choose a file. You can upload more exports later. Sessions you already have are skipped.
            </span>
          </button>
          <p className="muted dropzone-help">
            No export yet? <a href="#export">Here's how to get one from Trackman.</a>
          </p>
        </>
      ) : (
        <>
          <div className="sticky">
            <FilterBar shots={shots} filters={filters} onChange={updateFilters} onDeleteSession={removeSession} />
            <nav className="tabs" role="tablist">
              {TABS.map(([id, label]) => (
                <button key={id} role="tab" aria-selected={tab === id} onClick={() => updateTab(id)}>
                  {label}
                </button>
              ))}
            </nav>
          </div>
          <main>
            {filtered.length === 0 ? (
              <p className="empty muted">No shots match the current filters.</p>
            ) : (
              <>
                {tab === 'overview' && <Overview shots={filtered} />}
                {tab === 'dispersion' && <Dispersion shots={filtered} />}
                {tab === 'impact' && (
                  <div className="stack">
                    <Impact shots={filtered} />
                    <StrikeCarry shots={filtered} />
                  </div>
                )}
                {tab === 'face' && <FaceControl shots={filtered} />}
                {tab === 'attack' && <AttackLaunch shots={filtered} />}
                {tab === 'flight' && <BallFlight shots={filtered} />}
                {tab === 'trends' && <Trends shots={filtered} />}
                {tab === 'explorer' && <Explorer shots={filtered} />}
                {tab === 'shots' && <Shots shots={filtered} />}
              </>
            )}
          </main>
        </>
      )}
    </div>
  )
}
