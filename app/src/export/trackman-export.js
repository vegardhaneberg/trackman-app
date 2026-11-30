/*
 * Trackman Insights export (bookmarklet)
 * --------------------------------------
 * Click the bookmark on https://portal.trackmangolf.com while logged in. A panel lists your
 * activities; "Send to Trackman Insights" fetches the shots of the selected ones and hands them to
 * Trackman Insights in a new tab, which imports them.
 *
 * - Uses the login you already have in the portal. The token never leaves this browser tab.
 * - Talks only to Trackman's own API (the one the portal uses) and to Trackman Insights' database.
 *   The portal's Cross-Origin-Opener-Policy cuts the link to the tab it opens, so the shots go
 *   through the database: they are parked under a random token, the new tab picks them up with
 *   that token, and leaves the result there for this panel (see app/src/lib/bridge.ts).
 * - The Trackman Insights page turns this file into the bookmark and replaces __APP_ORIGIN__,
 *   __SUPABASE_URL__, __SUPABASE_KEY__ (the public key) and __INVITE_CODE__.
 *
 * Units from the API: speeds in m/s, distances in meters, spin in rpm, angles in degrees.
 * Unofficial: uses Trackman's private API, which can change without notice.
 */
(async () => {
  'use strict';

  const APP_ORIGIN = '__APP_ORIGIN__';
  const SUPABASE_URL = '__SUPABASE_URL__';
  const SUPABASE_KEY = '__SUPABASE_KEY__';
  const INVITE_CODE = '__INVITE_CODE__';
  const APP_WINDOW = 'trackman-insights-import'; // reuse one tab across runs
  const KNOWN_KEY = 'trackman-insights:known';   // sessions the app had at the last sync (portal localStorage)
  const PAGE_SIZE = 50;                          // activities per API page
  const PARALLEL = 3;                            // sessions fetched at the same time
  const DEFAULT_ENDPOINT = 'https://api.trackmangolf.com/graphql';

  const log = (...a) => console.log('%c[Trackman Insights]', 'color:#e8662a;font-weight:bold', ...a);
  if (!/(^|\.)trackmangolf\.com$/.test(location.hostname)) {
    alert('Click this bookmark on portal.trackmangolf.com while you are logged in.');
    return;
  }

  // A second click replaces the panel and stops the previous run's listeners.
  window.__trackmanInsightsCleanup?.();
  const cleanups = [];
  window.__trackmanInsightsCleanup = () => cleanups.splice(0).forEach((f) => f());

  // ---------- Panel (shown right away, so every step and error is visible without the console) ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  document.getElementById('tm-export-panel')?.remove();
  const panel = document.createElement('div');
  panel.id = 'tm-export-panel';
  panel.innerHTML = `
    <style>
      #tm-export-panel{position:fixed;top:16px;right:16px;width:min(760px,calc(100vw - 32px));max-height:calc(100vh - 32px);
        display:flex;flex-direction:column;background:#16181d;color:#e8e8ea;border:1px solid #33363d;border-radius:12px;
        box-shadow:0 20px 60px rgba(0,0,0,.5);font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;z-index:2147483647}
      #tm-export-panel header{display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid #33363d}
      #tm-export-panel h2{margin:0;font-size:15px;flex:1;color:inherit}
      #tm-export-panel .bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 16px;border-bottom:1px solid #33363d}
      #tm-export-panel .list{overflow:auto;flex:1}
      #tm-export-panel table{width:100%;border-collapse:collapse}
      #tm-export-panel td,#tm-export-panel th{padding:6px 10px;text-align:left;border-bottom:1px solid #26292f;white-space:nowrap;color:inherit}
      #tm-export-panel th{position:sticky;top:0;background:#1d2026;font-weight:600}
      #tm-export-panel tr:hover td{background:#1d2026}
      #tm-export-panel tr.known td{color:#8b8e95}
      #tm-export-panel button,#tm-export-panel select{background:#262a31;color:#e8e8ea;border:1px solid #3a3e46;border-radius:6px;padding:6px 10px;font:inherit;cursor:pointer}
      #tm-export-panel button.primary{background:#e8662a;border-color:#e8662a;color:#fff;font-weight:600}
      #tm-export-panel button:disabled{opacity:.5;cursor:default}
      #tm-export-panel footer{padding:10px 16px;border-top:1px solid #33363d;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
      #tm-export-panel .status{padding:12px 16px;color:#c9cbd0}
      #tm-export-panel .status.error{color:#ff8a80}
      #tm-export-panel [hidden]{display:none!important}
    </style>
    <header><h2 data-title>Trackman Insights export</h2><button data-close>Close</button></header>
    <div class="bar" data-picker hidden>
      <select data-kind><option value="">All types</option></select>
      <button data-new>Select new</button><button data-all>Select all shown</button><button data-none>Select none</button>
      <span data-count></span>
    </div>
    <div class="list" data-picker hidden><table>
      <thead><tr><th></th><th>Date</th><th>Type</th><th>Place / course</th><th>Shots</th><th></th></tr></thead>
      <tbody></tbody></table></div>
    <div class="status" data-status role="status">Connecting to Trackman…</div>
    <footer data-picker hidden>
      <button class="primary" data-send>Send to Trackman Insights</button>
      <button data-download>Download CSV instead</button>
    </footer>`;
  document.body.appendChild(panel);
  const $ = (sel) => panel.querySelector(sel);
  const status = (msg, error = false) => {
    const el = $('[data-status]');
    el.textContent = msg;
    el.classList.toggle('error', error);
  };
  $('[data-close]').onclick = () => { panel.remove(); window.__trackmanInsightsCleanup(); };

  try {
    await run();
  } catch (e) {
    console.error(e);
    status(e.message || String(e), true);
  }

  async function run() {
    // ---------- 1. Find how the portal authenticates ----------
    function decodeJwt(t) {
      try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; }
    }
    function isUsableAccessToken(t) {
      const p = decodeJwt(t);
      return !!p && !p.nonce && (!p.exp || p.exp * 1000 > Date.now()); // an id_token has a nonce
    }
    function findStoredToken() {
      for (const store of [localStorage, sessionStorage]) {
        for (let i = 0; i < store.length; i++) {
          const v = store.getItem(store.key(i));
          if (!v) continue;
          if (v.includes('access_token')) {
            try { const t = JSON.parse(v).access_token; if (t && isUsableAccessToken(t)) return t; } catch {}
          }
          const m = v.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/);
          if (m && isUsableAccessToken(m[0])) return m[0];
        }
      }
      for (const m of document.cookie.matchAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g)) {
        if (isUsableAccessToken(m[0])) return m[0];
      }
      return null;
    }
    // Fallback: watch the portal's own GraphQL calls and copy how they authenticate.
    function captureFromNetwork(timeoutMs) {
      return new Promise((resolve) => {
        const origFetch = window.fetch;
        const X = XMLHttpRequest.prototype;
        const orig = { open: X.open, setRequestHeader: X.setRequestHeader, send: X.send };
        let finished = false;
        const finish = (result) => {
          if (finished) return;
          finished = true;
          window.fetch = origFetch;
          Object.assign(X, orig);
          resolve(result);
        };
        cleanups.push(() => finish(null));
        const isGql = (url) => /graphql/i.test(url || '');
        window.fetch = function (input, init) {
          try {
            const url = typeof input === 'string' ? input : input?.url;
            if (isGql(url)) {
              const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
              const auth = headers.get('authorization');
              const creds = init?.credentials || (input instanceof Request ? input.credentials : 'same-origin');
              finish({ endpoint: url, token: auth && /^bearer /i.test(auth) ? auth.slice(7) : null, credentials: creds === 'include' ? 'include' : 'omit' });
            }
          } catch {}
          return origFetch.apply(this, arguments);
        };
        X.open = function (method, url) { this.__tmUrl = String(url); return orig.open.apply(this, arguments); };
        X.setRequestHeader = function (k, v) {
          if (/^authorization$/i.test(k) && /^bearer /i.test(v)) this.__tmToken = v.slice(7);
          return orig.setRequestHeader.apply(this, arguments);
        };
        X.send = function () {
          try {
            if (isGql(this.__tmUrl)) finish({ endpoint: this.__tmUrl, token: this.__tmToken || null, credentials: this.withCredentials ? 'include' : 'omit' });
          } catch {}
          return orig.send.apply(this, arguments);
        };
        setTimeout(() => finish(null), timeoutMs);
      });
    }

    // Auth: bearer token and/or login cookie, depending on what the portal uses.
    let auth = null;
    async function post(a, query, variables) {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (a.token) headers.Authorization = `Bearer ${a.token}`;
      return fetch(a.endpoint, { method: 'POST', headers, credentials: a.credentials, body: JSON.stringify({ query, variables }) });
    }
    async function works(a) {
      try {
        const res = await post(a, 'query Probe { me { profile { id } } }', {});
        if (!res.ok) return false;
        return !!(await res.json())?.data?.me;
      } catch { return false; }
    }
    async function tryAll(candidates) {
      for (const c of candidates) if (await works(c)) return c;
      return null;
    }

    const stored = findStoredToken();
    auth = await tryAll([
      ...(stored ? [{ endpoint: DEFAULT_ENDPOINT, token: stored, credentials: 'omit' }] : []),
      { endpoint: DEFAULT_ENDPOINT, token: null, credentials: 'include' },
      ...(stored ? [{ endpoint: DEFAULT_ENDPOINT, token: stored, credentials: 'include' }] : []),
    ]);
    if (!auth) {
      status('Almost there: click one of the filters at the top of the Activities page (for example "All") so the ' +
        'bookmark can see how you are logged in. Don\'t use the menu on the left, as that reloads the page. Waiting…');
      const captured = await captureFromNetwork(60000);
      if (captured) {
        const endpoint = captured.endpoint.split('?')[0];
        auth = await tryAll([
          { ...captured, endpoint },
          { ...captured, endpoint, credentials: captured.credentials === 'include' ? 'omit' : 'include' },
        ]);
      }
    }
    if (!auth) {
      throw new Error('Couldn\'t find your Trackman login. Make sure you are logged in, reload this page, open ' +
        'Activities and click the bookmark again.');
    }
    log(`Logged in against ${auth.endpoint} (${auth.token ? 'token' : 'cookie'}).`);

    // ---------- 2. GraphQL client that survives fields Trackman has removed ----------
    // Removed fields are remembered per selection (e.g. "course"), not globally: a field missing on one
    // measurement type should not disappear from the others. fields() tags each line with `# sel:<name>`,
    // and the error's line number tells which selection the field was in.
    const removedFields = new Set(); // "<selection>:<field>", or "*:<field>" if the selection is unknown
    async function gql(buildQuery, variables = {}, attempt = 0) {
      const query = buildQuery();
      const res = await post(auth, query, variables);
      if (res.status === 401) throw new Error('Your Trackman login expired. Reload this page and click the bookmark again.');
      if (!res.ok) throw new Error(`Trackman API error: HTTP ${res.status}`);
      const body = await res.json();
      if (body.errors?.length) {
        // A field that no longer exists: drop it and try again.
        const lines = query.split('\n');
        const unknown = body.errors
          .map((e) => {
            const field = /Cannot query field "(\w+)"/.exec(e.message || '')?.[1];
            if (!field) return null;
            const line = lines[(e.locations?.[0]?.line ?? 0) - 1] || '';
            const sel = /# sel:(\S+)/.exec(line)?.[1] || '*';
            return `${sel}:${field}`;
          })
          .filter(Boolean);
        if (unknown.length && attempt < 15) {
          const fresh = unknown.filter((k) => !removedFields.has(k));
          fresh.forEach((k) => removedFields.add(k));
          if (fresh.length) log('Skipping fields the API no longer has:', fresh.join(', '));
          return gql(buildQuery, variables, attempt + 1);
        }
        if (!body.data) throw new Error('Trackman API error: ' + body.errors.map((e) => e.message).join('; '));
        console.warn('[Trackman Insights] Partial answer from the API:', body.errors);
      }
      return body.data;
    }
    const fields = (list, sel) => {
      const kept = list.filter((f) => !removedFields.has(`${sel}:${f}`) && !removedFields.has(`*:${f}`));
      return `\n${kept.join(' ')} # sel:${sel}\n`; // the comment must end the line
    };

    // ---------- 3. Field lists (known schema, plus a few extras that are dropped if missing) ----------
    const RANGE_MEAS = ['ballSpeed', 'carry', 'total', 'carrySide', 'totalSide', 'launchAngle', 'launchDirection',
      'landingAngle', 'maxHeight', 'ballSpin', 'spinAxis', 'curve', 'hangTime', 'distanceFromPin', 'targetDistance'];
    const FULL_MEAS = ['clubSpeed', 'attackAngle', 'clubPath', 'faceAngle', 'faceToPath', 'dynamicLoft', 'spinLoft',
      'swingPlane', 'swingDirection', 'dynamicLie', 'impactOffset', 'impactHeight', 'lowPointDistance',
      'ballSpeed', 'smashFactor', 'carry', 'total', 'launchAngle', 'launchDirection', 'spinRate', 'spinAxis', 'curve',
      'carrySide', 'totalSide', 'landingAngle', 'maxHeight', 'hangTime'];
    const COURSE_MEAS = ['ballSpeed', 'clubSpeed', 'smashFactor', 'carry', 'total', 'launchAngle', 'launchDirection',
      'spinRate', 'spinAxis', 'curve', 'carrySide', 'totalSide', 'landingAngle', 'maxHeight', 'hangTime',
      'attackAngle', 'clubPath', 'faceAngle', 'faceToPath', 'dynamicLoft', 'spinLoft', 'swingPlane', 'swingDirection',
      'dynamicLie', 'impactOffset', 'impactHeight', 'lowPointDistance'];
    const SESSION_TYPES = ['MapMyBagSessionActivity', 'ShotAnalysisSessionActivity', 'SimulatorSessionActivity',
      'VirtualRangeSessionActivity', 'SessionActivity'];

    const LIST_QUERY = () => `
      query ListActivities($skip: Int, $take: Int) {
        me {
          activities(skip: $skip, take: $take) {
            totalCount
            pageInfo { hasNextPage }
            items {
              id time kind
              ... on RangePracticeActivity { numberOfStrokes location { name } }
              ... on RangeFindMyDistanceActivity { numberOfStrokes location { name } }
              ... on CoursePlayActivity { grossScore toPar thruHole course { displayName } }
              ${SESSION_TYPES.map((t) => `... on ${t} { strokeCount }`).join('\n')}
            }
          }
        }
      }`;

    // `strokes` gets its own alias per activity type: the stroke types have different nullability on the
    // same field (e.g. `time: DateTime` vs `DateTime!`), and the API rejects the query if they share a
    // name. normalizeNode() folds them back into `strokes`.
    function normalizeNode(node) {
      if (!node) return null;
      for (const key of Object.keys(node)) {
        if (!key.startsWith('strokes_')) continue;
        if (node[key] != null) node.strokes = node[key];
        delete node[key];
      }
      return node;
    }

    const DETAIL_QUERY = () => `
      query Activity($id: ID!) {
        node(id: $id) {
          __typename
          ... on PlayerActivity { id time kind }
          ... on RangePracticeActivity {
            location { name }
            strokes_RangePractice: strokes { time club bayName measurement { ${fields(RANGE_MEAS, 'range')} } }
          }
          ... on RangeFindMyDistanceActivity {
            location { name }
            strokes_RangeFindMyDistance: strokes { time club measurement { ${fields(RANGE_MEAS, 'findMyDistance')} } }
          }
          ${SESSION_TYPES.map((t) => `... on ${t} { strokes_${t}: strokes { time club measurement { ${fields(FULL_MEAS, t)} } } }`).join('\n')}
          ... on CoursePlayActivity {
            gameType grossScore netScore toPar
            course { displayName }
            scorecard {
              par grossScore netScore toPar courseHcp teeName numberOfHolesPlayed isCompleted
              holes {
                holeNumber par strokeIndex distance grossScore netScore putts greenInRegulation hcpStrokes
                shots { shotNumber club total launchLie finalLie shotResult measurement { ${fields(COURSE_MEAS, 'course')} } }
              }
            }
          }
        }
      }`;

    // ---------- 4. List all activities ----------
    status('Loading your activities…');
    const activities = [];
    for (let skip = 0; ; ) {
      const data = await gql(LIST_QUERY, { skip, take: PAGE_SIZE });
      const page = data?.me?.activities;
      if (!page?.items?.length) break;
      activities.push(...page.items.filter(Boolean));
      skip += page.items.length;
      status(`Loading your activities… ${activities.length}`);
      if (!page.pageInfo?.hasNextPage) break;
    }
    log(`Found ${activities.length} activities.`);

    const place = (a) => a.location?.name || a.course?.displayName || '';
    const shotCount = (a) => a.numberOfStrokes ?? a.strokeCount ?? (a.kind === 'COURSE_PLAY' ? `${a.grossScore ?? '?'} strokes` : '');

    // ---------- 5. Fetch details and flatten them to shot rows ----------
    const detailCache = new Map();
    async function fetchDetails(ids, onProgress) {
      const todo = ids.filter((id) => !detailCache.has(id));
      let done = ids.length - todo.length;
      onProgress(done, ids.length);
      const worker = async () => {
        while (todo.length) {
          const id = todo.shift();
          try { detailCache.set(id, normalizeNode((await gql(DETAIL_QUERY, { id }))?.node)); }
          catch (e) { console.warn('[Trackman Insights] Could not fetch', id, e); detailCache.set(id, null); }
          onProgress(++done, ids.length);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      return ids.map((id) => detailCache.get(id)).filter(Boolean);
    }

    function shotRows(details) {
      const shots = [];
      for (const d of details) {
        const base = { activity_id: d.id, activity_time: d.time, activity_kind: d.kind, place: place(d) };
        if (Array.isArray(d.strokes)) {
          d.strokes.forEach((s, i) => shots.push({
            ...base, shot_index: i + 1, hole: '', shot_on_hole: '', club: s.club, shot_time: s.time,
            bay: s.bayName ?? '', launch_lie: '', final_lie: '', shot_result: '', ...(s.measurement || {}),
          }));
        } else if (d.scorecard) {
          let idx = 0;
          for (const h of d.scorecard.holes || []) {
            for (const s of h.shots || []) shots.push({
              ...base, shot_index: ++idx, hole: h.holeNumber, shot_on_hole: s.shotNumber, club: s.club, shot_time: '',
              bay: '', launch_lie: s.launchLie, final_lie: s.finalLie, shot_result: s.shotResult,
              ...(s.measurement || {}), total: s.measurement?.total ?? s.total,
            });
          }
        }
      }
      return shots;
    }

    // The same CSV format the app's upload reads, so both paths share one importer.
    function toCsv(rows) {
      if (!rows.length) return '';
      const cols = [...rows.reduce((set, r) => { Object.keys(r).forEach((k) => set.add(k)); return set; }, new Set())];
      const cell = (v) => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
    }
    function download(name, content) {
      const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }

    // ---------- 6. Which sessions the app already has (remembered from the last sync) ----------
    function loadKnown() {
      try { return JSON.parse(localStorage.getItem(KNOWN_KEY)) || null; } catch { return null; }
    }
    function saveKnown(username, sessions) {
      try { localStorage.setItem(KNOWN_KEY, JSON.stringify({ username, sessions })); } catch {}
    }
    let known = loadKnown();
    // A course round is stored in the app under its SIMULATOR twin's id (the COURSE_PLAY copy is
    // merged into it), so a course round counts as imported if a stored simulator session started
    // within a few hours of it.
    function isImported(a) {
      const sessions = known?.sessions || [];
      if (sessions.some((s) => s.id === a.id)) return true;
      if (a.kind !== 'COURSE_PLAY') return false;
      const t = Date.parse(a.time);
      return sessions.some((s) => s.kind === 'SIMULATOR' && Math.abs(Date.parse(s.time) - t) < 6 * 3600 * 1000);
    }

    // ---------- 7. Picker ----------
    const fmtDate = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
    const kinds = [...new Set(activities.map((a) => a.kind))].sort();
    $('[data-title]').textContent = `Trackman Insights export · ${activities.length} activities`;
    $('[data-kind]').insertAdjacentHTML('beforeend', kinds.map((k) => `<option>${esc(k)}</option>`).join(''));
    $('tbody').innerHTML = activities.map((a) => `
      <tr data-kindrow="${esc(a.kind)}"><td><input type="checkbox" value="${esc(a.id)}"></td>
      <td>${esc(fmtDate(a.time))}</td><td>${esc(a.kind)}</td><td>${esc(place(a))}</td><td>${esc(shotCount(a))}</td>
      <td data-mark></td></tr>`).join('');
    panel.querySelectorAll('[data-picker]').forEach((el) => { el.hidden = false; });

    const byId = new Map(activities.map((a) => [a.id, a]));
    const boxes = () => [...panel.querySelectorAll('tbody input[type=checkbox]')];
    const visible = (cb) => cb.closest('tr').style.display !== 'none';
    const selected = () => boxes().filter((b) => b.checked).map((b) => b.value);
    const updateCount = () => { $('[data-count]').textContent = `${selected().length} selected`; };
    function markImported({ check }) {
      for (const b of boxes()) {
        const imported = isImported(byId.get(b.value));
        const tr = b.closest('tr');
        tr.classList.toggle('known', imported);
        tr.querySelector('[data-mark]').textContent = imported ? 'Already imported' : '';
        if (check) b.checked = !imported;
      }
      updateCount();
    }
    function introText() {
      if (!known) return 'First sync: everything is selected. Press "Send to Trackman Insights".';
      const n = selected().length;
      return `${n} new session${n === 1 ? '' : 's'} selected. Sessions already in Trackman Insights (as ` +
        `${known.username}) are unchecked.`;
    }
    markImported({ check: true });
    status(introText());

    $('[data-kind]').onchange = (e) => {
      panel.querySelectorAll('tbody tr').forEach((tr) => { tr.style.display = !e.target.value || tr.dataset.kindrow === e.target.value ? '' : 'none'; });
    };
    $('[data-new]').onclick = () => markImported({ check: true });
    $('[data-all]').onclick = () => { boxes().forEach((b) => { if (visible(b)) b.checked = true; }); updateCount(); };
    $('[data-none]').onclick = () => { boxes().forEach((b) => { b.checked = false; }); updateCount(); };
    $('tbody').onchange = updateCount;

    // ---------- 8. Handing the shots to Trackman Insights (through its database) ----------
    async function rpc(fn, args) {
      let res;
      try {
        res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
          method: 'POST',
          headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ p_code: INVITE_CODE, ...args }),
        });
      } catch {
        throw new Error('Couldn\'t reach Trackman Insights from this page. Use "Download CSV instead" and ' +
          'upload the file in Trackman Insights.');
      }
      const body = await res.json().catch(() => null);
      if (res.ok) return body;
      if (body?.code === 'SV401') {
        throw new Error('This bookmark is out of date (the invite link changed). Open Trackman Insights, ' +
          'go to "How to export" and drag the new bookmark to the bookmarks bar.');
      }
      throw new Error(body?.code?.startsWith('SV') ? body.message
        : `Trackman Insights' server failed (${body?.message || res.status}).`);
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Polls until the Trackman Insights tab has imported the shots. Gives up after 10 minutes.
    async function waitForResult(token) {
      const started = Date.now();
      let hinted = false;
      let stopped = false; // a second click on the bookmark replaces this panel
      cleanups.push(() => { stopped = true; });
      for (;;) {
        if (stopped) return new Promise(() => {});
        const result = await rpc('import_result', { p_token: token });
        if (result) return result;
        if (Date.now() - started > 10 * 60 * 1000) {
          throw new Error('Trackman Insights didn\'t pick up the shots. Check that it is open in the other ' +
            'tab and that you are logged in there, then press Send again.');
        }
        if (!hinted && Date.now() - started > 15000) {
          hinted = true;
          status('Waiting for Trackman Insights. If it asks you to log in, do that in the new tab.');
        }
        await sleep(1500);
      }
    }

    const buttons = () => [...panel.querySelectorAll('footer button, .bar button')];
    async function busy(task) {
      buttons().forEach((b) => { b.disabled = true; });
      try { await task(); }
      catch (e) { console.error(e); status(e.message || String(e), true); }
      finally { buttons().forEach((b) => { b.disabled = false; }); }
    }

    $('[data-send]').onclick = () => {
      const ids = selected();
      if (!ids.length) return status('Select at least one session first.', true);
      const token = crypto.randomUUID();
      // Opened straight from the click: browsers block pop-ups that open after waiting on the network.
      // The returned window can't be used (the portal cuts the link); null means it was blocked.
      const win = window.open(`${APP_ORIGIN}/#import=${token}`, APP_WINDOW);
      if (!win) {
        return status('Your browser blocked the new tab. Allow pop-ups for portal.trackmangolf.com and press ' +
          'Send again, or use "Download CSV instead".', true);
      }
      busy(async () => {
        const details = await fetchDetails(ids, (done, total) => status(`Fetching sessions from Trackman… ${done}/${total}`));
        const csv = toCsv(shotRows(details));
        if (!csv) throw new Error('The selected sessions have no shot data.');
        status('Sending to Trackman Insights…');
        await rpc('stash_import', { p_token: token, p_csv: csv });
        status('Importing in Trackman Insights…');
        const msg = await waitForResult(token);
        if (!msg.ok) throw new Error('Trackman Insights couldn\'t import the shots: ' + msg.message);
        saveKnown(msg.username, msg.sessions);
        known = loadKnown() || { username: msg.username, sessions: msg.sessions };
        markImported({ check: true });
        status(`Done: ${msg.added} new shots in ${msg.newSessions} new sessions, ${msg.updated} already stored ` +
          'shots updated. Your data is open in the Trackman Insights tab.');
      });
    };

    $('[data-download]').onclick = () => {
      const ids = selected();
      if (!ids.length) return status('Select at least one session first.', true);
      busy(async () => {
        const details = await fetchDetails(ids, (done, total) => status(`Fetching sessions from Trackman… ${done}/${total}`));
        const rows = shotRows(details);
        if (!rows.length) throw new Error('The selected sessions have no shot data.');
        download(`trackman-shots-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(rows));
        status(`Downloaded ${rows.length} shots from ${details.length} sessions. Upload the file in Trackman Insights.`);
      });
    };
  }
})();
