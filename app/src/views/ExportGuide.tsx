import { useEffect, useMemo, useRef, useState } from 'react'
import source from '../export/trackman-export.js?raw'
import minified from '../export/trackman-export.js?minified'
import { loadInviteCode } from '../lib/db'

const PORTAL_URL = 'https://portal.trackmangolf.com/player/activities'

/**
 * The bookmark's URL: the export script, pointed at this app and its database. It carries the
 * invite code (like the device link), so a new code means dragging a new bookmark.
 */
function bookmarkletUrl(): string {
  const code = minified
    .replaceAll('__APP_ORIGIN__', location.origin)
    .replaceAll('__SUPABASE_URL__', import.meta.env.VITE_SUPABASE_URL ?? '')
    .replaceAll('__SUPABASE_KEY__', import.meta.env.VITE_SUPABASE_ANON_KEY ?? '')
    .replaceAll('__INVITE_CODE__', loadInviteCode() ?? '')
  // `void 0` so the browser doesn't replace the portal page with the script's result.
  return 'javascript:' + encodeURIComponent(`${code};void 0`)
}

export function ExportGuide({ onUpload }: { onUpload: () => void }) {
  const [showScript, setShowScript] = useState(false)
  const [hint, setHint] = useState(false)
  const link = useRef<HTMLAnchorElement>(null)
  const url = useMemo(() => bookmarkletUrl(), [])

  // React refuses `javascript:` hrefs, so the link gets its URL directly on the DOM node.
  useEffect(() => {
    link.current?.setAttribute('href', url)
  }, [url])

  return (
    <main className="guide">
      <section className="card">
        <header className="card-head">
          <h2>Get your shots from Trackman</h2>
          <p className="muted">
            Trackman has no export button, so you add a bookmark that does it for you. You set it up once. After that,
            importing new sessions is one click on the Trackman portal. Use a computer (Chrome, Edge, Safari or
            Firefox).
          </p>
        </header>

        <h3 className="guide-sub">Once: add the bookmark</h3>
        <ol className="steps">
          <li>
            <strong>Show the bookmarks bar</strong> if it's hidden: <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>B</kbd> (Windows:{' '}
            <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>B</kbd>). In Safari: <em>View → Show Favorites Bar</em>.
          </li>
          <li>
            <strong>Drag this button to the bookmarks bar:</strong>
            <div className="guide-actions">
              <a
                ref={link}
                className="bookmarklet"
                draggable
                onClick={(e) => {
                  e.preventDefault()
                  setHint(true)
                }}
              >
                ⛳ Trackman export
              </a>
            </div>
            {hint && <p className="hint">Drag the button to your bookmarks bar instead of clicking it.</p>}
          </li>
        </ol>

        <h3 className="guide-sub">Every time: import new sessions</h3>
        <ol className="steps">
          <li>
            <strong>Open the Trackman portal</strong> and log in:{' '}
            <a href={PORTAL_URL} target="_blank" rel="noreferrer">
              portal.trackmangolf.com
            </a>
            .
          </li>
          <li>
            <strong>Click the "Trackman export" bookmark.</strong> A panel opens at the top right with your sessions.
            New ones are already selected.
          </li>
          <li>
            <strong>
              Press <em>Send to Trackman Insights</em>.
            </strong>{' '}
            This app opens in a new tab and imports the shots. Sessions you already have are just updated, so sending
            too many does no harm.
          </li>
        </ol>
      </section>

      <section className="card">
        <header className="card-head">
          <h2>If something goes wrong</h2>
        </header>
        <ul className="notes">
          <li>
            <strong>The panel asks you to click a filter:</strong> click one of the filters at the top of the Activities
            page (for example "All"). Don't use the menu on the left, as that reloads the page and closes the panel.
          </li>
          <li>
            <strong>"Your browser blocked the new tab":</strong> allow pop-ups for portal.trackmangolf.com and press Send
            again.
          </li>
          <li>
            <strong>"This bookmark is out of date":</strong> the invite link has changed. Delete the old bookmark and
            drag the button above to the bookmarks bar again.
          </li>
          <li>
            <strong>"Login expired":</strong> reload the Trackman portal and click the bookmark again.
          </li>
          <li>
            <strong>Nothing arrives here:</strong> press <em>Download CSV instead</em> in the panel and upload the file:
            <div className="guide-actions">
              <button className="ghost" onClick={onUpload}>
                Upload CSV
              </button>
            </div>
          </li>
          <li>
            The bookmark uses Trackman's unofficial API, which can change without notice. It only talks to Trackman and
            to this app's database (the shots wait there for a few minutes until this tab picks them up), and your
            Trackman login never leaves the Trackman tab.{' '}
            <button className="link" onClick={() => setShowScript((s) => !s)}>
              {showScript ? 'Hide the code' : 'Show the code'}
            </button>
            {showScript && <pre className="code">{source}</pre>}
          </li>
        </ul>
      </section>
    </main>
  )
}
