/**
 * Receives shots from the export bookmark running on the Trackman portal.
 *
 * The portal sends a Cross-Origin-Opener-Policy header, so the tab it opens can't reach it (no
 * `window.opener`, no postMessage). The hand-off goes through Supabase instead:
 *   1. The bookmark opens this app at `#import=<random token>`.
 *   2. It fetches the selected sessions and parks the CSV with `stash_import(token, csv)`.
 *   3. The app polls `take_import(token)` until the CSV is there, imports it as the logged-in user,
 *      and leaves the outcome with `finish_import(token, result)`:
 *        { ok: true, username, added, newSessions, updated, sessions } | { ok: false, message }
 *      `sessions` (id, kind, time) lets the bookmark mark what is already imported next time.
 *   4. The bookmark polls `import_result(token)` and shows the outcome in its panel.
 * Every call needs the invite code, which the bookmark has baked in.
 */
import { finishImport, takeImport } from './db'
import type { Session } from './types'

const HASH_PREFIX = '#import='
const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const POLL_MS = 1500
/** Fetching a long history from Trackman can take a few minutes. */
const GIVE_UP_MS = 10 * 60 * 1000

/** Reads `#import=<token>` and removes it, so a reload doesn't wait for the same import again. */
export function takeImportTokenFromUrl(): string | null {
  if (!location.hash.startsWith(HASH_PREFIX)) return null
  const token = location.hash.slice(HASH_PREFIX.length).toLowerCase()
  history.replaceState(null, '', location.pathname + location.search)
  return TOKEN_PATTERN.test(token) ? token : null
}

export type SessionRef = Pick<Session, 'id' | 'kind' | 'time'>

export interface ImportSummary {
  added: number
  newSessions: number
  updated: number
  sessions: SessionRef[]
}

export interface ReceiveHandlers {
  /** The CSV isn't there yet (called once). */
  onWaiting: () => void
  onCsv: (csv: string) => Promise<ImportSummary>
  /** Nothing arrived in time, or the server couldn't be reached. */
  onError: (message: string) => void
  /** Called once when the hand-off is over, whatever the outcome. */
  onDone: () => void
}

/** Waits for the bookmark's CSV, imports it and reports back. Returns a cleanup that stops waiting. */
export function receiveFromPortal(token: string, username: string, handlers: ReceiveHandlers): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const started = Date.now()
  let waiting = false

  async function poll() {
    if (stopped) return
    let csv: string | null
    try {
      csv = await takeImport(token)
    } catch (e) {
      if (stopped) return
      handlers.onError(e instanceof Error ? e.message : String(e))
      handlers.onDone()
      return
    }
    if (csv === null) {
      if (stopped) return
      if (!waiting) {
        waiting = true
        handlers.onWaiting()
      }
      if (Date.now() - started > GIVE_UP_MS) {
        handlers.onError(
          'Nothing arrived from the Trackman tab. Press "Send to Trackman Insights" there again, or use ' +
            '"Download CSV instead" and upload the file here.',
        )
        handlers.onDone()
      } else {
        timer = setTimeout(poll, POLL_MS)
      }
      return
    }
    // The CSV has been taken and can't be taken again, so import it even if this hand-off was
    // stopped while the request was in flight (React StrictMode does that on purpose).
    let result: Record<string, unknown>
    try {
      result = { ok: true, username, ...(await handlers.onCsv(csv)) }
    } catch (e) {
      result = { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
    try {
      await finishImport(token, result)
    } catch {
      // The shots are imported; only the Trackman panel misses the summary.
    }
    handlers.onDone()
  }

  poll()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
