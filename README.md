# Trackman Insights

A web app for a small group of friends to explore their Trackman shot data: dispersion, impact location, face and path, attack and launch, ball flight and stopping power, trends over time, and every shot in a table. Each user's shots are stored on a server, so they follow the user across devices.

The full product spec, including every view and the reasoning behind it, is in [SPEC.md](SPEC.md).

## Getting shots from Trackman

Trackman has no export, so the app gives you a **bookmarklet**: a bookmark that runs a small script on the Trackman portal.

1. **Once:** open the app, go to **How to export**, and drag the **⛳ Trackman export** button to your bookmarks bar.
2. **Each time:** log in at [portal.trackmangolf.com](https://portal.trackmangolf.com/player/activities) and click the bookmark. A panel lists your sessions, with new ones already selected.
3. Press **Send to Trackman Insights**. The app opens in a new tab and imports the shots. Sessions you already have are updated, not duplicated.

If the two tabs can't talk to each other, press **Download CSV instead** in the panel and use **Upload CSV** in the app.

Notes:

- The script uses the portal login you already have. The token never leaves the Trackman tab, and the script only talks to Trackman's API and to the app tab it opened.
- It relies on Trackman's **unofficial** GraphQL API, which can change without notice. Fields that disappear are skipped automatically.
- Desktop only (Chrome, Edge, Safari, Firefox).

## Access

The app is invite-only, with usernames and no passwords:

- Friends open an invite link, `https://<app>/#invite=<code>`. The app remembers the code, so nobody types it.
- On first visit they pick a username. **Link for your other devices** logs them in on another device.
- Anyone with the invite link who guesses a username can read and change that user's shots. This is an accepted risk for a group of friends, limited by caps in the database and nightly backups. See [SPEC.md](SPEC.md#users).

## Development

Requires Node 20.19+ or 22.12+ (Vite 8).

```sh
cd app
cp .env.example .env.local   # fill in the Supabase URL and anon key
npm install
npm run dev
```

| Command         | What it does                         |
| --------------- | ------------------------------------ |
| `npm run dev`   | Dev server with hot reload           |
| `npm run build` | Type-check and build to `app/dist`   |
| `npm run lint`  | Lint with oxlint                     |

Stack: Vite + React + TypeScript, Papa Parse for CSV, custom SVG charts with `d3-scale`/`d3-array`, and Supabase (Postgres) via RPC calls only.

### Project layout

```
app/
  src/
    App.tsx                  App shell, upload/import, tabs
    views/                   One component per tab, plus ExportGuide
    charts/                  SVG chart components
    lib/
      parse.ts               Trackman CSV → shots, course-round de-duplication
      db.ts                  Supabase RPC calls, invite code, local preferences
      bridge.ts              Receives shots from the bookmarklet (relayed through Supabase)
      metrics.ts, stats.ts   Metric definitions, filtering and statistics
    export/
      trackman-export.js     The bookmarklet source (minified at build time)
  vite.config.ts             Includes the `?minified` plugin used to build the bookmarklet
supabase/schema.sql          Tables, functions and caps
.github/workflows/           Daily keep-alive and encrypted backup
```

To change the bookmarklet, edit `app/src/export/trackman-export.js`. The Export guide builds the bookmark from it, replacing `__APP_ORIGIN__` with the app's own address. Friends must drag the button again to get a new version.

## Database setup (Supabase)

1. Create a Supabase project and run [`supabase/schema.sql`](supabase/schema.sql) in the SQL editor. It's safe to re-run.
2. Create the invite code. It lives only in the database, never in this public repo:

   ```sql
   insert into public.app_settings (invite_code)
   values (replace(gen_random_uuid()::text, '-', ''))
   returning invite_code;
   ```

3. Send friends `https://<app>/#invite=<that code>`.

The tables are closed to the public API key. The app can only call security-definer functions that check the invite code. Changing the code (`update public.app_settings set invite_code = …`) logs everyone out until they get the new link. The caps (users, shots per user, total shots) are columns in `app_settings`. The schema file has the SQL for both.

## Deployment

The app is a static site: build `app/` (`npm run build`, output `app/dist`) and host it anywhere, for example Vercel with root directory `app`. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as environment variables on the host.

### Keep-alive and backups

[`.github/workflows/supabase.yml`](.github/workflows/supabase.yml) runs daily. It pings the database so the free Supabase project doesn't pause, then saves an encrypted data dump as a workflow artifact (kept 90 days). It needs these repository secrets: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_DB_URL` and `BACKUP_PASSPHRASE`. The workflow file explains each one and how to restore.

GitHub disables scheduled workflows after 60 days without commits to a public repo. If that happens, re-enable it under **Actions**.
