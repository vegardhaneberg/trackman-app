import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { dropCourseCopies } from './parse'
import type { Filters, Shot, Tab } from './types'

let client: SupabaseClient | undefined

function supabase(): SupabaseClient {
  if (client) return client
  const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined
  if (!url || !key) throw new Error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY (see app/.env.example).')
  client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  return client
}

// ---------- Invite code ----------

const INVITE_KEY = 'shot-visualizer:invite'

export const loadInviteCode = () => readLocal(INVITE_KEY)

const inviteListeners = new Set<() => void>()

/** Called when the server rejects the stored invite code (it was changed). */
export function onInviteRejected(listener: () => void): () => void {
  inviteListeners.add(listener)
  return () => inviteListeners.delete(listener)
}

/**
 * Reads an invite link (`#invite=<code>&user=<name>`): remembers the code, and the username if
 * there is one, then removes the fragment so the code doesn't linger in the address bar.
 */
export function takeInviteFromUrl() {
  if (!location.hash.startsWith('#invite=')) return
  const params = new URLSearchParams(location.hash.slice(1))
  const code = params.get('invite')
  if (code) writeLocal(INVITE_KEY, code)
  const user = normalizeUsername(params.get('user') ?? '')
  if (USERNAME_PATTERN.test(user)) saveLastUsername(user)
  history.replaceState(null, '', location.pathname + location.search)
}

/** A link that opens the app logged in as this user, for the user's other devices. */
export function deviceLink(username: string): string {
  const params = new URLSearchParams({ invite: loadInviteCode() ?? '', user: username })
  return `${location.origin}${location.pathname}#${params}`
}

async function rpc<T = void>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase().rpc(fn, { p_code: loadInviteCode(), ...args })
  if (error?.code === 'SV401') {
    writeLocal(INVITE_KEY, null)
    inviteListeners.forEach((l) => l())
  }
  if (error) {
    // Our own errors (SV…, unknown user) are written for the user; anything else is a server problem.
    const own = error.code?.startsWith('SV') || error.code === 'P0002'
    throw new Error(own ? error.message : `Could not reach the server (${fn}): ${error.message}`)
  }
  return data as T
}

// ---------- Users ----------

export const USERNAME_PATTERN = /^[a-z0-9_-]{1,32}$/

/** Usernames are case-insensitive: stored and compared lowercase. */
export const normalizeUsername = (name: string) => name.trim().toLowerCase()

export const userExists = (username: string) => rpc<boolean>('user_exists', { p_username: username })

export const createUser = (username: string) => rpc('create_user', { p_username: username })

/** Shots and saved filters for a user, or null if the user doesn't exist. */
export async function loadUserData(username: string): Promise<{ shots: Shot[]; filters: Filters | null } | null> {
  return rpc('get_user_data', { p_username: username })
}

// ---------- Shots ----------

async function loadShots(username: string): Promise<Shot[]> {
  const data = await loadUserData(username)
  if (!data) throw new Error(`Unknown user "${username}".`)
  return data.shots
}

/**
 * Adds new shots and replaces stored shots with the same id (so re-importing picks up fields a
 * newer export added), then de-duplicates course-round copies across all of the user's shots (a
 * round's two copies may arrive in different uploads) and writes the result back in one go.
 */
export async function mergeShots(
  username: string,
  shots: Shot[],
): Promise<{ all: Shot[]; added: number; updated: number }> {
  const stored = await loadShots(username)
  const known = new Set(stored.map((s) => s.id))
  const byId = new Map(stored.map((s) => [s.id, s]))
  for (const s of shots) {
    const old = byId.get(s.id)
    // A simulator shot's result (putt flag) comes from its course copy, which may not be in this file.
    if (old && !s.shotResult && old.shotResult) s.shotResult = old.shotResult
    byId.set(s.id, s)
  }
  const kept = dropCourseCopies([...byId.values()])
  await rpc('replace_shots', { p_username: username, p_shots: kept })
  const incoming = new Set(shots.map((s) => s.id))
  const keptIncoming = kept.filter((s) => incoming.has(s.id))
  const added = keptIncoming.filter((s) => !known.has(s.id)).length
  return { all: kept, added, updated: keptIncoming.length - added }
}

export const deleteSession = (username: string, activityId: string) =>
  rpc('delete_session', { p_username: username, p_activity_id: activityId })

export const clearShots = (username: string) => rpc('clear_shots', { p_username: username })

export const saveFilters = (username: string, filters: Filters) =>
  rpc('save_filters', { p_username: username, p_filters: filters })

// ---------- Hand-off from the export bookmark (see lib/bridge.ts) ----------

/** The CSV the bookmark parked under this token, or null if it hasn't arrived (or was taken). */
export const takeImport = (token: string) => rpc<string | null>('take_import', { p_token: token })

export const finishImport = (token: string, result: Record<string, unknown>) =>
  rpc('finish_import', { p_token: token, p_result: result })

// ---------- Per-browser preferences (localStorage) ----------

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeLocal(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Storage blocked (private mode etc.): the preference just isn't remembered.
  }
}

export const loadLastUsername = () => readLocal('shot-visualizer:user')
export const saveLastUsername = (username: string | null) => writeLocal('shot-visualizer:user', username)
export const loadTab = () => readLocal('shot-visualizer:tab') as Tab | null
export const saveTab = (tab: Tab) => writeLocal('shot-visualizer:tab', tab)
