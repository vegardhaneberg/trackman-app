import { useState, type FormEvent } from 'react'
import { createUser, normalizeUsername, USERNAME_PATTERN, userExists } from './lib/db'

/** Username-only login: no password. Unknown names must be confirmed before they're created. */
export function Login({ onLogin }: { onLogin: (username: string) => void }) {
  const [name, setName] = useState('')
  const [confirmNew, setConfirmNew] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    const username = normalizeUsername(name)
    if (!USERNAME_PATTERN.test(username)) {
      setError('Use 1–32 letters, digits, "-" or "_".')
      return
    }
    run(async () => {
      if (await userExists(username)) onLogin(username)
      else setConfirmNew(username)
    })
  }

  return (
    <div className="login">
      <h1>Trackman Insights</h1>
      {confirmNew ? (
        <div className="login-card">
          <p>
            No user <strong>{confirmNew}</strong> yet. Create it?
          </p>
          <div className="login-actions">
            <button
              className="primary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await createUser(confirmNew)
                  onLogin(confirmNew)
                })
              }
            >
              Create {confirmNew}
            </button>
            <button className="ghost" disabled={busy} onClick={() => setConfirmNew(null)}>
              Back
            </button>
          </div>
        </div>
      ) : (
        <form className="login-card" onSubmit={submit}>
          <label htmlFor="username">Username</label>
          <input
            id="username"
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button className="primary" type="submit" disabled={busy || !name.trim()}>
            Continue
          </button>
          <p className="muted small">
            No password: anyone with the invite link who knows a username can see and change its shots.
          </p>
        </form>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** Shown when this browser has no invite code: the app can't talk to the server without one. */
export function InviteRequired() {
  return (
    <div className="login">
      <h1>Trackman Insights</h1>
      <div className="login-card">
        <p>This app is invite-only. Open the invite link you received to start using it.</p>
        <p className="muted small">
          Using it on another device already? Open the app there and choose “Link for your other devices”.
        </p>
      </div>
    </div>
  )
}
