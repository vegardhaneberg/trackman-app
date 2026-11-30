/**
 * Receives shots from the export bookmarklet running on the Trackman portal.
 *
 * The bookmarklet opens this app at `#from-trackman=<portal origin>`. Protocol (postMessage, every
 * message tagged with `source`):
 *   app → portal  ready     { username, sessions }   on connect, and in answer to every `hello`
 *   portal → app  hello                              until the app answers (it may be on the login screen)
 *   portal → app  progress  { done, total }          while the bookmarklet fetches sessions
 *   portal → app  shots     { csv }                  the same CSV the upload reads
 *   app → portal  imported  { added, newSessions, updated, username, sessions } | failed { message }
 * `sessions` (id, kind, time) lets the bookmarklet mark what is already imported next time.
 */
import type { Session } from './types'

const PORTAL_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*trackmangolf\.com$/
const HASH_PREFIX = '#from-trackman='
/** The CSV of a whole history is a few MB; refuse anything absurd. */
const MAX_CSV_LENGTH = 50_000_000

let portal: { win: Window; origin: string } | null = null

export type BridgeStatus = 'none' | 'connected' | 'no-opener'

/**
 * Called once before the first render. Remembers the Trackman tab that opened the app and removes
 * the hash, so a reload doesn't try to connect again.
 */
export function takeBridgeFromUrl(): BridgeStatus {
  if (!location.hash.startsWith(HASH_PREFIX)) return 'none'
  const origin = decodeURIComponent(location.hash.slice(HASH_PREFIX.length))
  history.replaceState(null, '', location.pathname + location.search)
  if (!PORTAL_ORIGIN.test(origin) || !window.opener) return 'no-opener'
  portal = { win: window.opener as Window, origin }
  return 'connected'
}

export type SessionRef = Pick<Session, 'id' | 'kind' | 'time'>

export interface ImportSummary {
  added: number
  newSessions: number
  updated: number
  sessions: SessionRef[]
}

export interface BridgeHandlers {
  sessions: () => SessionRef[]
  onProgress: (done: number, total: number) => void
  onCsv: (csv: string) => Promise<ImportSummary>
}

/** Starts listening to the Trackman tab, if the app was opened by the bookmarklet. Returns a cleanup. */
export function connectToPortal(username: string, handlers: BridgeHandlers): (() => void) | undefined {
  if (!portal) return undefined
  const { win, origin } = portal
  const send = (msg: Record<string, unknown>) => {
    try {
      win.postMessage({ source: 'trackman-insights', ...msg }, origin)
    } catch {
      // The Trackman tab is gone.
    }
  }
  const ready = () => send({ type: 'ready', username, sessions: handlers.sessions() })
  let importing = false

  async function onMessage(e: MessageEvent) {
    if (e.source !== win || e.origin !== origin) return
    const d: unknown = e.data
    if (!d || typeof d !== 'object' || (d as { source?: unknown }).source !== 'trackman-export') return
    const msg = d as { type?: unknown; done?: unknown; total?: unknown; csv?: unknown }
    if (msg.type === 'hello') ready()
    else if (msg.type === 'progress' && typeof msg.done === 'number' && typeof msg.total === 'number')
      handlers.onProgress(msg.done, msg.total)
    else if (msg.type === 'shots' && typeof msg.csv === 'string' && msg.csv.length <= MAX_CSV_LENGTH && !importing) {
      importing = true
      try {
        const summary = await handlers.onCsv(msg.csv)
        send({ type: 'imported', username, ...summary })
      } catch (err) {
        send({ type: 'failed', message: err instanceof Error ? err.message : String(err) })
      } finally {
        importing = false
      }
    }
  }

  window.addEventListener('message', onMessage)
  ready()
  return () => window.removeEventListener('message', onMessage)
}
