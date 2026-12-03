'use strict';
// GClean – Gmail-takarító. Minden Gmail-hívás a böngészőből megy, az OAuth hozzáférési token csak a lap memóriájában
// és a sessionStorage-ban él (1 óra). A levelek fejléc-adatai a böngésző IndexedDB-jében vannak gyorsítótárazva.

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',          // olvasás, címkézés, kukába helyezés
  'https://www.googleapis.com/auth/gmail.settings.basic',  // szűrők létrehozása
];
const API = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const META_HEADERS = ['From', 'Subject', 'List-Unsubscribe', 'List-Unsubscribe-Post'];
const RATE_GAP_MS = 22;   // ~45 kérés/mp: a Gmail felhasználónkénti kvótája 250 egység/mp, egy messages.get 5 egység
const CONCURRENCY = 12;
const MAX_TABLE_ROWS = 400;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtNum = (n) => Math.round(n).toLocaleString('hu-HU');
const fmtBytes = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? Math.round(n / 1e3) + ' kB' : n + ' B';
const fmtDate = (t) => t ? new Date(t).toLocaleDateString('hu-HU', { year: 'numeric', month: 'short', day: 'numeric' }) : '';
const pct = (x) => Math.round(x * 100) + '%';

class AuthError extends Error {}
class CancelError extends Error {}

const state = {
  clientId: null, token: null, tokenExp: 0, account: null,
  records: [],            // átfésült levelek fejléc-adatai
  contacts: new Set(),    // címek, akiknek írtam
  groupBy: 'sender',
  senders: [], subjects: [],
  sel: { senders: new Set(), subjects: new Set() },
  sort: { senders: { key: 'score', dir: -1 }, subjects: { key: 'count', dir: -1 } },
  open: new Set(),
  view: 'overview',
  cancel: false, busy: false,
};

// ---------------------------------------------------------------- UI segédek
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
function show(id, on = true) { $(id).hidden = !on; }
function setStatus(msg, kind = '') {
  const el = $('#scanStatus');
  el.hidden = !msg; el.className = 'status ' + kind; el.innerHTML = msg || '';
  if (msg) el.scrollIntoView({ block: 'nearest' });
}

function modal(html, buttons) {
  return new Promise((resolve) => {
    const d = $('#modal');
    $('#modalBody').innerHTML = html;
    $('#modalButtons').innerHTML = buttons.map((b, i) => `<button value="${i}" class="btn ${b.cls || ''}">${esc(b.label)}</button>`).join('');
    d.onclose = () => resolve(d.returnValue === '' ? null : buttons[Number(d.returnValue)]?.value ?? null);
    d.returnValue = '';
    d.showModal();
  });
}
const confirmBox = (html, okLabel, cls = 'primary') => modal(html, [{ label: 'Mégse', value: false, cls: 'ghost' }, { label: okLabel, value: true, cls }]);

// ---------------------------------------------------------------- IndexedDB gyorsítótár
let dbp;
function db() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('gclean', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('msgs');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function dbTx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('msgs', mode); const st = tx.objectStore('msgs');
    let out; const r = fn(st);
    if (r) r.onsuccess = () => (out = r.result);
    tx.oncomplete = () => res(out); tx.onerror = () => rej(tx.error);
  });
}
const keyRange = (prefix) => IDBKeyRange.bound(prefix, prefix + '￿');
const dbAll = (prefix) => dbTx('readonly', (st) => st.getAll(keyRange(prefix)));
const dbAllKeys = (prefix) => dbTx('readonly', (st) => st.getAllKeys(keyRange(prefix)));
const dbPutMany = (prefix, recs) => dbTx('readwrite', (st) => { for (const r of recs) st.put(r, prefix + r.id); });
const dbDelMany = (prefix, ids) => dbTx('readwrite', (st) => { for (const id of ids) st.delete(prefix + id); });
const dbClear = (prefix) => dbTx('readwrite', (st) => st.delete(keyRange(prefix)));
const pfx = (kind) => `${state.account}|${kind}|`;

// ---------------------------------------------------------------- Google bejelentkezés (GIS token kliens)
let tokenClient, pendingToken;
async function waitForGis() {
  for (let i = 0; i < 100 && !window.google?.accounts?.oauth2; i++) await sleep(100);
  if (!window.google?.accounts?.oauth2) throw new Error('A Google bejelentkező szkript nem töltődött be (reklámblokkoló?).');
}
async function initAuth() {
  await waitForGis();
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: state.clientId,
    scope: SCOPES.join(' '),
    callback: (r) => {
      const p = pendingToken; pendingToken = null;
      if (!p) return;
      if (r.error) return p.rej(new Error(r.error_description || r.error));
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, ...SCOPES)) {
        return p.rej(new Error('Nem adtál meg minden engedélyt. Csatlakozáskor pipáld be a Gmail-hozzáféréseket.'));
      }
      state.token = r.access_token;
      state.tokenExp = Date.now() + (Number(r.expires_in) - 60) * 1000;
      sessionStorage.setItem('gclean_token', JSON.stringify({ t: state.token, e: state.tokenExp }));
      p.res();
    },
    error_callback: (e) => { const p = pendingToken; pendingToken = null; p?.rej(new Error(e.type === 'popup_closed' ? 'A bejelentkező ablak bezárult.' : (e.message || e.type))); },
  });
}
function requestToken(prompt = '') {
  return new Promise((res, rej) => { pendingToken = { res, rej }; tokenClient.requestAccessToken({ prompt }); });
}
function tokenValid() { return state.token && Date.now() < state.tokenExp; }

async function connect() {
  try {
    if (!tokenClient) await initAuth();
    await requestToken(state.account ? '' : 'consent');
    const prof = await g('profile');
    state.account = prof.emailAddress;
    localStorage.setItem('gclean_account', state.account);
    state.profile = prof;
    await afterLogin();
  } catch (e) { toast(e.message, 6000); }
}
function disconnect() {
  if (state.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(state.token, () => {});
  state.token = null; state.tokenExp = 0;
  sessionStorage.removeItem('gclean_token');
  render();
  toast('Kijelentkeztél a Gmailből. A helyi gyorsítótár megmaradt (a Napló fülön törölhető).');
}

// ---------------------------------------------------------------- Gmail API hívás újrapróbálással
let nextSlot = 0;
async function throttle() {
  const now = Date.now(); const wait = Math.max(0, nextSlot - now);
  nextSlot = Math.max(now, nextSlot) + RATE_GAP_MS;
  if (wait) await sleep(wait);
}
async function g(path, { method = 'GET', query, body, raw = false } = {}) {
  if (!tokenValid()) throw new AuthError('A Gmail-munkamenet lejárt.');
  let url = API + path;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v == null || v === '') continue;
      (Array.isArray(v) ? v : [v]).forEach((x) => qs.append(k, x));
    }
    url += '?' + qs;
  }
  for (let attempt = 0; ; attempt++) {
    await throttle();
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: 'Bearer ' + state.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (attempt < 4) { await sleep(1000 * 2 ** attempt); continue; }
      throw e;
    }
    if (res.status === 401) { state.token = null; throw new AuthError('A Gmail-munkamenet lejárt.'); }
    if (res.status === 404 && raw) return null;
    if (res.ok) return res.status === 204 || res.headers.get('Content-Length') === '0' ? {} : res.json().catch(() => ({}));
    let err = {}; try { err = (await res.json()).error || {}; } catch {}
    const reason = err.errors?.[0]?.reason || '';
    const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimit|userRateLimit|quota/i.test(reason));
    if (retryable && attempt < 6) { nextSlot = Date.now() + 1000 * 2 ** attempt; await sleep(1000 * 2 ** attempt + Math.random() * 300); continue; }
    if (res.status === 404 && path.startsWith('messages/')) return null;
    const raw = err.message || res.statusText;
    let hint = '';
    if (/has not been used|is disabled|accessNotConfigured|SERVICE_DISABLED/i.test(raw + reason + JSON.stringify(err.details || '')))
      hint = ' → A Gmail API nincs bekapcsolva a Google Cloud projektben: APIs & Services → Library → Gmail API → Enable (utána 1–2 perc).';
    else if (/insufficient|scope/i.test(raw + reason)) hint = ' → Hiányzik a Gmail-jogosultság: kattints a „Kijelentkezés a Gmailből”, majd csatlakozz újra, és pipáld be az összes engedélyt.';
    else if (res.status === 403) hint = ' → Ellenőrizd, hogy a Gmail API be van kapcsolva, és hogy a címed szerepel a Test users között.';
    throw new Error(`Gmail API hiba (${res.status}): ${raw}${hint}`);
  }
}

async function pool(items, worker, onProgress, conc = CONCURRENCY) {
  let i = 0, done = 0, failed = null;
  const out = new Array(items.length);
  async function run() {
    while (i < items.length && !failed) {
      if (state.cancel) { failed = new CancelError(); break; }
      const idx = i++;
      try { out[idx] = await worker(items[idx], idx); } catch (e) { failed = e; break; }
      onProgress?.(++done);
    }
  }
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, run));
  if (failed) throw failed;
  return out;
}

async function listIds(q, max, onPage) {
  const ids = []; let pageToken;
  do {
    if (state.cancel) throw new CancelError();
    const r = await g('messages', { query: { q, maxResults: 500, pageToken } });
    for (const m of r.messages || []) ids.push(m.id);
    onPage?.(ids.length);
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids.slice(0, max);
}

// ---------------------------------------------------------------- Fejlécek feldolgozása
function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}
function parseAddress(v) {
  v = (v || '').trim();
  const m = v.match(/^(.*?)<([^>]+)>\s*$/);
  let name = m ? m[1].trim().replace(/^"(.*)"$/, '$1').trim() : '';
  const email = (m ? m[2] : v).trim().toLowerCase();
  if (!name) name = email.split('@')[0];
  return { name, email };
}
function parseAddressList(v) {
  return (v || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(parseAddress).map((a) => a.email).filter((e) => e.includes('@'));
}
const domainOf = (email) => (email.split('@')[1] || email).replace(/^(mail|email|e|news|newsletter|info|mailer|em|m|send|bounce|reply)\d*\./, '');

function toRecord(m) {
  const h = m.payload?.headers || [];
  const from = parseAddress(header(h, 'From'));
  return {
    id: m.id,
    t: Number(m.internalDate) || 0,
    s: m.sizeEstimate || 0,
    l: m.labelIds || [],
    fn: from.name, fe: from.email,
    subj: header(h, 'Subject'),
    unsub: header(h, 'List-Unsubscribe') || '',
    unsubPost: /one-click/i.test(header(h, 'List-Unsubscribe-Post')),
  };
}

function normSubject(s) {
  let x = (s || '').toLowerCase();
  for (let i = 0; i < 4; i++) x = x.replace(/^\s*(re|fw|fwd|vá|váó|továbbítás|tov|aw|wg|sv|antw)\s*(\[\d+\])?\s*:\s*/i, '');
  x = x
    .replace(/\b\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\.?/g, '#')     // dátumok
    .replace(/\d+([.,:]\d+)*/g, '#')                              // számok, árak, időpontok
    .replace(/[\p{Extended_Pictographic}️]/gu, '')
    .replace(/[#\s]*#[#\s]*/g, ' # ')
    .replace(/\s+/g, ' ')
    .trim();
  return x;
}

// ---------------------------------------------------------------- Átfésülés
function progress(text, frac) {
  show('#progress'); $('#progressText').textContent = text;
  if (frac != null) $('#progressBar').style.width = Math.max(0, Math.min(100, frac * 100)) + '%';
}

async function fetchMetaMany(ids, prefix, headers, label) {
  const t0 = Date.now(); let buf = [];
  const flush = async () => { if (buf.length) { const b = buf; buf = []; await dbPutMany(prefix, b); } };
  await pool(ids, async (id) => {
    const m = await g(`messages/${id}`, {
      query: { format: 'metadata', metadataHeaders: headers, fields: 'id,labelIds,sizeEstimate,internalDate,payload/headers' },
    });
    if (!m) return;
    buf.push(prefix.includes('|s|') ? { id: m.id, to: parseAddressList(['To', 'Cc', 'Bcc'].map((n) => header(m.payload?.headers, n)).join(',')) } : toRecord(m));
    if (buf.length >= 100) await flush();
  }, (done) => {
    const rate = done / ((Date.now() - t0) / 1000 || 1);
    const left = Math.round((ids.length - done) / (rate || 1));
    progress(`${label}: ${fmtNum(done)} / ${fmtNum(ids.length)} (még kb. ${left > 90 ? Math.round(left / 60) + ' perc' : left + ' mp'})`, done / ids.length);
  }).finally(flush);
}

async function scan() {
  if (state.busy) return;
  if (!tokenValid()) { await connect(); if (!tokenValid()) return; }
  state.busy = true; state.cancel = false; setStatus('');
  $('#btnScan').disabled = true; show('#btnCancel');
  const max = Number($('#scanMax').value);
  const extra = $('#scanQuery').value.trim();
  try {
    progress('Levéllista lekérése…', 0);
    const ids = await listIds(extra, max, (n) => progress(`Levéllista lekérése… ${fmtNum(n)}`, null));
    if (!ids.length) { setStatus('A Gmail 0 levelet adott vissza erre a keresésre. Ha szűkítést adtál meg, töröld, és próbáld újra.', 'warn'); return; }
    const mp = pfx('m');
    const have = new Set((await dbAllKeys(mp)).map((k) => k.slice(mp.length)));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) await fetchMetaMany(missing, mp, META_HEADERS, 'Fejlécek letöltése');

    if ($('#scanSent').checked) {
      progress('Elküldött levelek címzettjei…', 0);
      const sids = await listIds('in:sent', 2000);
      const sp = pfx('s');
      const shave = new Set((await dbAllKeys(sp)).map((k) => k.slice(sp.length)));
      const smissing = sids.filter((id) => !shave.has(id));
      if (smissing.length) await fetchMetaMany(smissing, sp, ['To', 'Cc', 'Bcc'], 'Elküldött levelek címzettjei');
    }

    const idset = new Set(ids);
    const all = await dbAll(mp);
    state.records = all.filter((r) => idset.has(r.id));
    await loadContacts();
    const meta = { at: Date.now(), count: state.records.length, max, extra };
    localStorage.setItem('gclean_scan_' + state.account, JSON.stringify(meta));
    state.sel.senders.clear(); state.sel.subjects.clear();
    analyze(); render();
    const junk = state.senders.filter((x) => x.verdict === 'junk');
    setStatus(`✅ Kész: <b>${fmtNum(state.records.length)}</b> levél átfésülve, ${fmtNum(state.senders.length)} feladó, ebből <b>${fmtNum(junk.length)} szemét-gyanús</b> (${fmtNum(junk.reduce((a, x) => a + x.count, 0))} levél). Az eredmény lent, az Áttekintés / Feladók / Ismétlődő tárgyak fülön van.`, 'ok');
    $('#results').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    console.error('GClean scan', e);
    if (e instanceof CancelError) setStatus('Leállítva. A már letöltött adatok megmaradtak, a következő átfésülés onnan folytatja.', 'warn');
    else if (e instanceof AuthError) setStatus('A Gmail-munkamenet lejárt (1 óra). Kattints a „Gmail csatlakoztatása” gombra, majd indítsd újra az átfésülést – a letöltött rész megmarad.', 'err');
    else setStatus('❌ Az átfésülés nem sikerült. ' + esc(e.message), 'err');
    render();
  } finally {
    state.busy = false; $('#btnScan').disabled = false; show('#btnCancel', false); show('#progress', false);
  }
}

async function loadContacts() {
  const sent = await dbAll(pfx('s'));
  state.contacts = new Set(sent.flatMap((r) => r.to || []));
}

async function loadCached() {
  state.records = []; state.senders = []; state.subjects = [];
  const meta = JSON.parse(localStorage.getItem('gclean_scan_' + state.account) || 'null');
  if (!meta) return;
  const all = await dbAll(pfx('m'));
  // A legutóbbi átfésülés méretéig a legfrissebbeket mutatjuk.
  all.sort((a, b) => b.t - a.t);
  state.records = all.slice(0, meta.count);
  await loadContacts();
  analyze();
}

// ---------------------------------------------------------------- Elemzés és pontozás
const CAT = { promo: 'CATEGORY_PROMOTIONS', social: 'CATEGORY_SOCIAL', updates: 'CATEGORY_UPDATES', forums: 'CATEGORY_FORUMS' };

function newGroup(key) {
  return { key, count: 0, size: 0, unread: 0, starred: 0, important: 0, inbox: 0, userLabel: 0, list: 0,
    cats: { promo: 0, social: 0, updates: 0, forums: 0 }, first: Infinity, last: 0, names: new Map(), emails: new Set(),
    latest: null, ids: [], unsubRec: null };
}
function addTo(gr, r) {
  gr.count++; gr.size += r.s; gr.ids.push(r.id);
  const L = r.l;
  if (L.includes('UNREAD')) gr.unread++;
  if (L.includes('STARRED')) gr.starred++;
  if (L.includes('IMPORTANT')) gr.important++;
  if (L.includes('INBOX')) gr.inbox++;
  if (L.some((x) => x.startsWith('Label_'))) gr.userLabel++;
  for (const [k, v] of Object.entries(CAT)) if (L.includes(v)) gr.cats[k]++;
  if (r.unsub) { gr.list++; if (!gr.unsubRec || r.t > gr.unsubRec.t) gr.unsubRec = r; }
  if (r.t < gr.first) gr.first = r.t;
  if (r.t > gr.last) { gr.last = r.t; gr.latest = r; }
  gr.names.set(r.fn, (gr.names.get(r.fn) || 0) + 1);
  gr.emails.add(r.fe);
}

function scoreGroup(gr) {
  const why = []; let s = 0;
  const n = gr.count;
  const listShare = gr.list / n, ur = gr.unread / n, imp = gr.important / n;
  const contact = [...gr.emails].filter((e) => state.contacts.has(e)).length / gr.emails.size >= 0.5;
  const noreply = [...gr.emails].some((e) => /(^|[._-])(no-?reply|do-?not-?reply|noreply|mailer|bounce|notifications?|newsletter|news|marketing|info|promo)/i.test(e.split('@')[0]));
  if (listShare >= 0.5) { s += 30; why.push('hírlevél / tömeges levél (van leiratkozási fejléc)'); }
  const c = gr.cats;
  const catPts = (c.promo * 25 + c.social * 15 + c.updates * 10 + c.forums * 10) / n;
  s += catPts;
  if (c.promo / n >= 0.5) why.push('Gmail: Promóciók');
  else if (c.social / n >= 0.5) why.push('Gmail: Közösségi');
  else if (c.updates / n >= 0.5) why.push('Gmail: Értesítések');
  else if (c.forums / n >= 0.5) why.push('Gmail: Fórumok');
  s += ur * 25;
  if (ur >= 0.5) why.push(`${pct(ur)} olvasatlan`);
  if (n >= 4) s += Math.min(10, Math.log2(n) * 2);
  const months = Math.max(1, (gr.last - gr.first) / (30 * 864e5));
  gr.perMonth = n / months;
  if (n >= 6 && gr.perMonth >= 4) why.push(`~${Math.round(gr.perMonth)} levél/hó`);
  if (noreply) { s += 10; why.push('automatikus feladó (no-reply, hírlevél…)'); }
  if (contact) { s -= 55; why.push('írtál már neki → valódi levelezőpartner'); }
  if (gr.starred) { s -= 30; why.push(`${gr.starred} csillagozott levél`); }
  if (gr.userLabel / n >= 0.3) { s -= 15; why.push('saját címkével rendezed'); }
  if (imp >= 0.5 && listShare < 0.5) { s -= 10; why.push('a Gmail fontosnak jelöli'); }
  gr.contact = contact;
  gr.score = Math.max(0, Math.min(100, Math.round(s)));
  gr.verdict = gr.score >= 65 ? 'junk' : gr.score >= 40 ? 'review' : 'keep';
  gr.why = why;
  gr.name = [...gr.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || gr.key;
  return gr;
}

function analyze() {
  const by = new Map(), subj = new Map();
  for (const r of state.records) {
    const key = state.groupBy === 'domain' ? domainOf(r.fe) : r.fe;
    if (!by.has(key)) by.set(key, newGroup(key));
    addTo(by.get(key), r);
    const sk = normSubject(r.subj);
    if (sk.replace(/[#\s]/g, '').length >= 3) {
      if (!subj.has(sk)) subj.set(sk, newGroup(sk));
      addTo(subj.get(sk), r);
    }
  }
  state.senders = [...by.values()].map(scoreGroup);
  state.subjects = [...subj.values()].filter((x) => x.count >= 2).map(scoreGroup);
  state.subjects.forEach((x) => (x.display = x.latest?.subj || x.key));
}

// ---------------------------------------------------------------- Megjelenítés
const VERDICT = { junk: 'szemét-gyanús', review: 'átnézendő', keep: 'megtartandó' };
const pill = (gr) => `<span class="pill ${gr.verdict}" title="pontszám: ${gr.score}/100">${VERDICT[gr.verdict]} · ${gr.score}</span>`;
const gmailLink = (q) => `https://mail.google.com/mail/u/${encodeURIComponent(state.account || 0)}/#search/${encodeURIComponent(q)}`;
const senderQuery = (gr) => `from:(${gr.key})`;

function render() {
  const connected = tokenValid();
  $('#acctEmail').textContent = state.account ? state.account + (connected ? '' : ' (nincs csatlakoztatva)') : '';
  show('#setup', !state.clientId);
  show('#welcome', !!state.clientId && !connected && !state.records.length);
  show('#btnConnect', !!state.clientId && !connected);
  show('#btnDisconnect', connected);
  show('#scanCard', !!state.clientId && (connected || state.records.length > 0));
  $('#btnScan').textContent = state.records.length ? 'Újra átfésülés (csak az újakat tölti le)' : 'Átfésülés indítása';
  const meta = state.account && JSON.parse(localStorage.getItem('gclean_scan_' + state.account) || 'null');
  $('#scanInfo').textContent = meta ? `Utolsó átfésülés: ${new Date(meta.at).toLocaleString('hu-HU')} · ${fmtNum(meta.count)} levél${meta.extra ? ' · szűkítés: ' + meta.extra : ''}` : '';
  show('#results', state.records.length > 0);
  if (!state.records.length) { show('#bulkbar', false); return; }
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  for (const v of ['overview', 'senders', 'subjects', 'log']) show('#view-' + v, state.view === v);
  if (state.view === 'overview') renderOverview();
  if (state.view === 'senders') renderTable('senders');
  if (state.view === 'subjects') renderTable('subjects');
  if (state.view === 'log') renderLog();
  renderBulk();
}

function renderOverview() {
  const R = state.records, S = state.senders;
  const total = R.reduce((a, r) => a + r.s, 0);
  const unread = R.filter((r) => r.l.includes('UNREAD')).length;
  const junk = S.filter((x) => x.verdict === 'junk');
  const junkN = junk.reduce((a, x) => a + x.count, 0), junkS = junk.reduce((a, x) => a + x.size, 0);
  const lists = R.filter((r) => r.unsub).length;
  const kpi = (v, l, hl) => `<div class="kpi${hl ? ' hl' : ''}"><b>${v}</b><span>${l}</span></div>`;
  $('#kpis').innerHTML = [
    kpi(fmtNum(R.length), 'átfésült levél'),
    kpi(fmtBytes(total), 'becsült összméret'),
    kpi(fmtNum(S.length), state.groupBy === 'domain' ? 'különböző domain' : 'különböző feladó'),
    kpi(pct(unread / R.length), 'olvasatlan'),
    kpi(pct(lists / R.length), 'hírlevél / tömeges levél'),
    kpi(`${fmtNum(junkN)} levél`, `szemét-gyanús (${fmtBytes(junkS)}, ${junk.length} feladó)`, true),
  ].join('');
  const row = (gr) => `<li><div class="who"><b>${esc(gr.name)}</b><small>${esc(gr.key)} · ${gr.why.slice(0, 2).map(esc).join(' · ')}</small></div>
    <div class="num">${fmtNum(gr.count)} db · ${fmtBytes(gr.size)}<br>${pill(gr)}</div></li>`;
  const top = junk.slice().sort((a, b) => b.count * (b.score + 20) - a.count * (a.score + 20)).slice(0, 12);
  $('#topJunk').innerHTML = top.length
    ? `<ul class="list">${top.map(row).join('')}</ul><p><button class="btn" id="goJunk">Az összes szemét-gyanús feladó megnyitása →</button></p>`
    : '<p class="muted">Nincs egyértelműen szemét-gyanús feladó. 🎉</p>';
  $('#topSize').innerHTML = `<ul class="list">${S.slice().sort((a, b) => b.size - a.size).slice(0, 12).map(row).join('')}</ul>`;
  $('#goJunk')?.addEventListener('click', () => { $('#sVerdict').value = 'junk'; state.view = 'senders'; render(); });
}

const COLS = {
  senders: [
    { key: 'name', label: 'Feladó', get: (x) => x.name.toLowerCase() },
    { key: 'count', label: 'Levél', n: true },
    { key: 'size', label: 'Méret', n: true },
    { key: 'unreadR', label: 'Olvasatlan', n: true, get: (x) => x.unread / x.count },
    { key: 'perMonth', label: '/hó', n: true },
    { key: 'last', label: 'Utolsó', n: true },
    { key: 'score', label: 'Ítélet', n: true },
  ],
  subjects: [
    { key: 'display', label: 'Tárgy (minta)', get: (x) => x.key },
    { key: 'senderN', label: 'Feladó', n: true, get: (x) => x.emails.size },
    { key: 'count', label: 'Levél', n: true },
    { key: 'size', label: 'Méret', n: true },
    { key: 'unreadR', label: 'Olvasatlan', n: true, get: (x) => x.unread / x.count },
    { key: 'last', label: 'Utolsó', n: true },
    { key: 'score', label: 'Ítélet', n: true },
  ],
};

function filtered(kind) {
  if (kind === 'senders') {
    const q = $('#sSearch').value.trim().toLowerCase(), v = $('#sVerdict').value, min = Number($('#sMin').value) || 1;
    return state.senders.filter((x) => x.count >= min && (!v || x.verdict === v) && (!q || x.key.includes(q) || x.name.toLowerCase().includes(q)));
  }
  const q = $('#tSearch').value.trim().toLowerCase(), min = Number($('#tMin').value) || 2;
  return state.subjects.filter((x) => x.count >= min && (!q || x.key.includes(q) || (x.display || '').toLowerCase().includes(q)));
}

function renderTable(kind) {
  const cols = COLS[kind], srt = state.sort[kind], sel = state.sel[kind];
  const col = cols.find((c) => c.key === srt.key) || cols[0];
  const get = col.get || ((x) => x[col.key]);
  const rows = filtered(kind).sort((a, b) => (get(a) > get(b) ? 1 : get(a) < get(b) ? -1 : 0) * srt.dir);
  const shown = rows.slice(0, MAX_TABLE_ROWS);
  const allSel = shown.length && shown.every((x) => sel.has(x.key));
  let h = `<thead><tr><th class="nosort"><input type="checkbox" data-selall ${allSel ? 'checked' : ''} title="Látható sorok kijelölése"></th>`;
  h += cols.map((c) => `<th data-sort="${c.key}" class="${c.n ? 'n' : ''}">${c.label}${c.key === srt.key ? (srt.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('');
  h += '</tr></thead><tbody>';
  for (const x of shown) {
    const k = esc(x.key);
    const first = kind === 'senders'
      ? `<div class="who"><b>${esc(x.name)}</b><small>${esc(x.key)}${state.groupBy === 'domain' && x.emails.size > 1 ? ` · ${x.emails.size} cím` : ''}</small></div>`
      : `<div class="who"><b>${esc(x.display)}</b><small>${esc([...x.names.keys()].slice(0, 3).join(', '))}${x.names.size > 3 ? '…' : ''}</small></div>`;
    h += `<tr class="${sel.has(x.key) ? 'sel' : ''}"><td><input type="checkbox" data-key="${k}" ${sel.has(x.key) ? 'checked' : ''}></td>
      <td>${first}<button class="linkbtn" data-open="${k}">${state.open.has(kind + x.key) ? 'kevesebb' : 'részletek'}</button></td>`;
    if (kind === 'subjects') h += `<td class="n">${x.emails.size}</td>`;
    h += `<td class="n">${fmtNum(x.count)}</td><td class="n">${fmtBytes(x.size)}</td><td class="n">${pct(x.unread / x.count)}</td>`;
    if (kind === 'senders') h += `<td class="n">${x.perMonth >= 1 ? Math.round(x.perMonth) : '<1'}</td>`;
    h += `<td class="n">${fmtDate(x.last)}</td><td class="n">${pill(x)}</td></tr>`;
    if (state.open.has(kind + x.key)) h += detailRow(kind, x, cols.length + 1);
  }
  h += '</tbody>';
  $(kind === 'senders' ? '#sTable' : '#tTable').innerHTML = h;
  $(kind === 'senders' ? '#sMore' : '#tMore').textContent =
    `${fmtNum(rows.length)} csoport${rows.length > MAX_TABLE_ROWS ? `, ebből az első ${MAX_TABLE_ROWS} látszik – szűkíts a kereséssel` : ''}.`;
}

function detailRow(kind, x, span) {
  const recs = state.records.filter((r) => kind === 'senders'
    ? (state.groupBy === 'domain' ? domainOf(r.fe) === x.key : r.fe === x.key)
    : normSubject(r.subj) === x.key).sort((a, b) => b.t - a.t).slice(0, 8);
  const tags = Object.entries(x.cats).filter(([, v]) => v).map(([k, v]) => `<span class="tag">${{ promo: 'Promóciók', social: 'Közösségi', updates: 'Értesítések', forums: 'Fórumok' }[k]}: ${v}</span>`).join('');
  const q = kind === 'senders' ? senderQuery(x) : `subject:(${x.latest?.subj || ''})`;
  return `<tr class="detail"><td></td><td colspan="${span - 1}">
    <div class="why"><b>Miért:</b> ${x.why.length ? x.why.map(esc).join(' · ') : 'nincs erős jel'}</div>
    <div>${tags}${x.starred ? `<span class="tag">⭐ ${x.starred}</span>` : ''}<span class="tag">postaládában: ${x.inbox}</span><span class="tag">első: ${fmtDate(x.first)}</span>
    ${kind === 'senders' && x.emails.size > 1 ? `<span class="tag">címek: ${esc([...x.emails].slice(0, 5).join(', '))}${x.emails.size > 5 ? '…' : ''}</span>` : ''}</div>
    <ul>${recs.map((r) => `<li>${fmtDate(r.t)} – ${esc(r.subj || '(nincs tárgy)')} <span class="muted">(${fmtBytes(r.s)}${r.l.includes('UNREAD') ? ', olvasatlan' : ''})</span></li>`).join('')}</ul>
    <a href="${gmailLink(q)}" target="_blank" rel="noopener">Megnyitás a Gmailben ↗</a>
    ${x.unsubRec ? ` · <span class="muted">leiratkozás: ${x.unsubRec.unsubPost ? 'egykattintásos' : 'link / e-mail'}</span>` : ''}
  </td></tr>`;
}

function currentKind() { return state.view === 'subjects' ? 'subjects' : 'senders'; }
function renderBulk() {
  const kind = currentKind();
  const n = state.sel[kind].size;
  const on = n > 0 && (state.view === 'senders' || state.view === 'subjects');
  show('#bulkbar', on);
  if (!on) return;
  const groups = selectedGroups(kind);
  const cnt = groups.reduce((a, x) => a + x.count, 0);
  $('#bulkCount').textContent = `${n} csoport · ${fmtNum(cnt)} átfésült levél`;
  $$('#bulkbar [data-only]').forEach((b) => (b.hidden = b.dataset.only !== kind));
}
function selectedGroups(kind) {
  const list = kind === 'senders' ? state.senders : state.subjects;
  return list.filter((x) => state.sel[kind].has(x.key));
}

// ---------------------------------------------------------------- Napló
function getLog() { return JSON.parse(localStorage.getItem('gclean_log_' + state.account) || '[]'); }
function saveLog(log) {
  while (log.length > 30) log.pop();
  try { localStorage.setItem('gclean_log_' + state.account, JSON.stringify(log)); }
  catch { log.forEach((e, i) => i > 5 && (e.ids = [])); localStorage.setItem('gclean_log_' + state.account, JSON.stringify(log)); }
}
const ACT_LABEL = { trash: 'Kukába', archive: 'Archiválás', read: 'Olvasottnak jelölés', filter: 'Szűrő', unsub: 'Leiratkozás' };
function renderLog() {
  const log = getLog();
  $('#logList').innerHTML = log.length ? `<ul class="list loglist">${log.map((e, i) => `<li><div class="who"><b>${ACT_LABEL[e.act]} – ${fmtNum(e.n)} levél</b>
    <small>${new Date(e.at).toLocaleString('hu-HU')} · ${esc(e.what)}</small></div>
    <div class="num">${e.undone ? '<span class="muted">visszavonva</span>' : e.ids?.length && ['trash', 'archive', 'read'].includes(e.act) ? `<button class="btn sm" data-undo="${i}">Visszavonás</button>` : ''}</div></li>`).join('')}</ul>`
    : '<p class="muted">Még nem volt művelet.</p>';
}

// ---------------------------------------------------------------- Műveletek
async function resolveIds(kind, groups, act, keepStarred) {
  if (kind === 'subjects') {
    const want = new Set(groups.flatMap((x) => x.ids));
    const recs = state.records.filter((r) => want.has(r.id));
    return recs.filter((r) => !(keepStarred && r.l.includes('STARRED'))
      && !(act === 'archive' && !r.l.includes('INBOX')) && !(act === 'read' && !r.l.includes('UNREAD'))).map((r) => r.id);
  }
  // Feladónál a teljes postafiókban keresünk, nem csak az átfésült részben.
  const extra = [keepStarred ? '-is:starred' : '', act === 'archive' ? 'in:inbox' : '', act === 'read' ? 'is:unread' : ''].filter(Boolean).join(' ');
  const ids = new Set();
  let i = 0;
  for (const x of groups) {
    progressToast(`Levelek keresése… (${++i}/${groups.length})`);
    (await listIds(`${senderQuery(x)} ${extra}`.trim(), 200000)).forEach((id) => ids.add(id));
  }
  return [...ids];
}
function progressToast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); }

async function batchModify(ids, add, remove, label) {
  for (let i = 0; i < ids.length; i += 1000) {
    progressToast(`${label}: ${fmtNum(Math.min(i + 1000, ids.length))} / ${fmtNum(ids.length)}`);
    await g('messages/batchModify', { method: 'POST', body: { ids: ids.slice(i, i + 1000), addLabelIds: add, removeLabelIds: remove } });
  }
}

// Kukába: először tömegesen (TRASH címke), és ellenőrizzük, hogy tényleg a kukába került-e;
// ha nem, üzenetenként a dokumentált messages.trash hívással.
async function trashIds(ids) {
  let bulkOk = false;
  try {
    await g('messages/batchModify', { method: 'POST', body: { ids: ids.slice(0, 1), addLabelIds: ['TRASH'] } });
    const chk = await g(`messages/${ids[0]}`, { query: { format: 'minimal', fields: 'labelIds' } });
    bulkOk = !!chk?.labelIds?.includes('TRASH');
  } catch { bulkOk = false; }
  if (bulkOk) return batchModify(ids, ['TRASH'], [], 'Kukába helyezés');
  await pool(ids, (id) => g(`messages/${id}/trash`, { method: 'POST' }), (d) => progressToast(`Kukába helyezés: ${fmtNum(d)} / ${fmtNum(ids.length)}`), 8);
}
async function untrashIds(ids) {
  await pool(ids, (id) => g(`messages/${id}/untrash`, { method: 'POST' }), (d) => progressToast(`Visszaállítás: ${fmtNum(d)} / ${fmtNum(ids.length)}`), 8);
}

async function applyLocal(act, ids, undo = false) {
  const set = new Set(ids); const mp = pfx('m');
  if (act === 'trash' && !undo) {
    state.records = state.records.filter((r) => !set.has(r.id));
    await dbDelMany(mp, ids);
  } else {
    const changed = [];
    for (const r of state.records) {
      if (!set.has(r.id)) continue;
      if (act === 'archive') r.l = undo ? [...new Set([...r.l, 'INBOX'])] : r.l.filter((x) => x !== 'INBOX');
      if (act === 'read') r.l = undo ? [...new Set([...r.l, 'UNREAD'])] : r.l.filter((x) => x !== 'UNREAD');
      changed.push(r);
    }
    await dbPutMany(mp, changed);
  }
}

async function doAction(act) {
  const kind = currentKind();
  const groups = selectedGroups(kind);
  if (!groups.length) return;
  if (act === 'clear') { state.sel[kind].clear(); render(); return; }
  if (!tokenValid()) { toast('Előbb csatlakoztasd a Gmailt (a munkamenet 1 óra után lejár).'); await connect(); if (!tokenValid()) return; }
  const keepStarred = $('#keepStarred').checked;
  const what = groups.length === 1 ? (groups[0].display || groups[0].key) : `${groups.length} ${kind === 'senders' ? 'feladó' : 'tárgycsoport'}`;
  state.busy = true;
  try {
    if (act === 'unsub') return await doUnsub(groups);
    if (act === 'filter') return await doFilter(groups, what);
    const ids = await resolveIds(kind, groups, act, keepStarred);
    $('#toast').hidden = true;
    if (!ids.length) { toast('Nincs érintett levél.'); return; }
    const scope = kind === 'senders' ? 'a <b>teljes postafiókban</b> (nem csak az átfésült részben)' : 'az átfésült levelek közül';
    const text = {
      trash: `<h3>${fmtNum(ids.length)} levél a kukába</h3><p>${esc(what)} – ${scope}.</p><p>A kukából 30 napig visszaállíthatók, és a Napló fülön egy kattintással visszavonhatod.${keepStarred ? ' A csillagozottakat kihagyja.' : ' <b>A csillagozottakat is törli!</b>'}</p>`,
      archive: `<h3>${fmtNum(ids.length)} levél archiválása</h3><p>${esc(what)} – ${scope}. Kikerülnek a beérkezett levelek közül, de a „Minden levél” alatt megmaradnak.</p>`,
      read: `<h3>${fmtNum(ids.length)} levél olvasottnak jelölése</h3><p>${esc(what)} – ${scope}.</p>`,
    }[act];
    if (!(await confirmBox(text, ACT_LABEL[act], act === 'trash' ? 'danger' : 'primary'))) return;
    if (act === 'trash') await trashIds(ids);
    if (act === 'archive') await batchModify(ids, [], ['INBOX'], 'Archiválás');
    if (act === 'read') await batchModify(ids, [], ['UNREAD'], 'Olvasottnak jelölés');
    await applyLocal(act, ids);
    const log = getLog(); log.unshift({ at: Date.now(), act, what, n: ids.length, ids }); saveLog(log);
    state.sel[kind].clear();
    analyze(); render();
    toast(`Kész: ${fmtNum(ids.length)} levél – ${ACT_LABEL[act].toLowerCase()}.`);
  } catch (e) {
    toast(e instanceof AuthError ? 'A Gmail-munkamenet lejárt, csatlakozz újra.' : e.message, 8000);
    render();
  } finally { state.busy = false; }
}

async function undo(i) {
  const log = getLog(); const e = log[i];
  if (!e || e.undone) return;
  if (!tokenValid()) { await connect(); if (!tokenValid()) return; }
  if (!(await confirmBox(`<h3>Visszavonás</h3><p>${ACT_LABEL[e.act]} – ${fmtNum(e.ids.length)} levél (${esc(e.what)}).</p>`, 'Visszavonás'))) return;
  try {
    if (e.act === 'trash') await untrashIds(e.ids);
    if (e.act === 'archive') await batchModify(e.ids, ['INBOX'], [], 'Visszavonás');
    if (e.act === 'read') await batchModify(e.ids, ['UNREAD'], [], 'Visszavonás');
    if (e.act !== 'trash') await applyLocal(e.act, e.ids, true);
    e.undone = true; saveLog(log); analyze(); render();
    toast(e.act === 'trash' ? 'Visszaállítva. A következő átfésüléskor újra megjelennek.' : 'Visszavonva.');
  } catch (err) { toast(err.message, 8000); }
}

function parseUnsub(v) {
  const parts = [...(v || '').matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
  return { https: parts.find((p) => /^https:\/\//i.test(p)), mailto: parts.find((p) => /^mailto:/i.test(p)) };
}

async function doUnsub(groups) {
  const withU = groups.filter((x) => x.unsubRec);
  const none = groups.length - withU.length;
  const oneClick = withU.filter((x) => x.unsubRec.unsubPost && parseUnsub(x.unsubRec.unsub).https);
  const manual = withU.filter((x) => !oneClick.includes(x));
  if (!withU.length) { toast('A kijelölt feladók leveleiben nincs leiratkozási lehetőség.'); return; }
  const ok = await confirmBox(`<h3>Leiratkozás</h3>
    <p>${oneClick.length} feladónál <b>egykattintásos</b> leiratkozás (az app elküldi helyetted).</p>
    ${manual.length ? `<p>${manual.length} feladónál linket vagy e-mail-címet kapsz, azt neked kell megnyitni.</p>` : ''}
    ${none ? `<p class="muted">${none} feladónál nincs leiratkozási fejléc.</p>` : ''}
    <p class="small muted">Tipp: leiratkozás után a régi leveleiket is érdemes a kukába tenni.</p>`, 'Mehet');
  if (!ok) return;
  const results = [];
  let i = 0;
  for (const x of oneClick) {
    progressToast(`Leiratkozás… ${++i}/${oneClick.length}`);
    const url = parseUnsub(x.unsubRec.unsub).https;
    try {
      const r = await fetch('/api/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) }).then((r) => r.json());
      results.push({ x, ok: r.ok, info: r.ok ? 'sikeres' : `nem sikerült (${r.status || r.error})`, url });
    } catch (e) { results.push({ x, ok: false, info: 'nem sikerült', url }); }
  }
  $('#toast').hidden = true;
  const log = getLog(); log.unshift({ at: Date.now(), act: 'unsub', what: `${withU.length} feladó`, n: 0, ids: [] }); saveLog(log);
  const link = (x) => { const u = parseUnsub(x.unsubRec.unsub); const href = u.https || u.mailto; return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${u.https ? 'leiratkozó oldal ↗' : 'leiratkozó e-mail ↗'}</a>` : '–'; };
  await modal(`<h3>Leiratkozás eredménye</h3><ul class="list">
    ${results.map((r) => `<li><div class="who"><b>${esc(r.x.name)}</b><small>${esc(r.x.key)}</small></div><div class="num">${r.ok ? '✅ ' + r.info : '⚠️ ' + r.info + '<br>' + link(r.x)}</div></li>`).join('')}
    ${manual.map((x) => `<li><div class="who"><b>${esc(x.name)}</b><small>${esc(x.key)}</small></div><div class="num">${link(x)}</div></li>`).join('')}
  </ul>`, [{ label: 'Bezárás', value: true, cls: 'primary' }]);
}

async function doFilter(groups, what) {
  const choice = await modal(`<h3>Szűrő a jövőbeli levelekre</h3><p>${esc(what)} – mi történjen az ezután érkező levelekkel?</p>`, [
    { label: 'Mégse', value: null, cls: 'ghost' },
    { label: 'Archiválás + olvasott', value: 'archive', cls: '' },
    { label: 'Egyből a kukába', value: 'trash', cls: 'danger' },
  ]);
  if (!choice) return;
  let ok = 0; const errs = [];
  for (const x of groups) {
    const action = choice === 'trash' ? { addLabelIds: ['TRASH'] } : { removeLabelIds: ['INBOX', 'UNREAD'] };
    try { await g('settings/filters', { method: 'POST', body: { criteria: { from: x.key }, action } }); ok++; }
    catch (e) { errs.push(`${x.key}: ${e.message}`); }
  }
  const log = getLog(); log.unshift({ at: Date.now(), act: 'filter', what: `${what} → ${choice === 'trash' ? 'kuka' : 'archiválás'}`, n: 0, ids: [] }); saveLog(log);
  toast(`${ok} szűrő létrehozva${errs.length ? `, ${errs.length} hiba: ${errs[0]}` : ''}. A Gmail Beállítások → Szűrők alatt módosíthatod.`, 8000);
}

// ---------------------------------------------------------------- Események
function bind() {
  $('#btnConnect').onclick = connect; $('#btnConnect2').onclick = connect;
  $('#btnDisconnect').onclick = disconnect;
  $('#btnScan').onclick = scan;
  $('#btnCancel').onclick = () => { state.cancel = true; };
  $('#originHint').textContent = location.origin;
  $('#clientIdForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#clientIdInput').value.trim();
    if (!/\.apps\.googleusercontent\.com$/.test(v)) { toast('Ez nem tűnik Google OAuth kliens-azonosítónak.'); return; }
    localStorage.setItem('gclean_client_id', v); state.clientId = v; tokenClient = null; render();
  };
  $$('.tabs button').forEach((b) => (b.onclick = () => { state.view = b.dataset.view; render(); }));
  $('#sGroup').onchange = (e) => { state.groupBy = e.target.value; state.sel.senders.clear(); state.open.clear(); analyze(); render(); };
  for (const id of ['#sSearch', '#sVerdict', '#sMin', '#tSearch', '#tMin']) $(id).addEventListener('input', () => render());
  for (const kind of ['senders', 'subjects']) {
    const t = $(kind === 'senders' ? '#sTable' : '#tTable');
    t.addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (th) { const s = state.sort[kind]; s.dir = s.key === th.dataset.sort ? -s.dir : (th.classList.contains('n') ? -1 : 1); s.key = th.dataset.sort; render(); return; }
      const op = e.target.closest('[data-open]');
      if (op) { const k = kind + op.dataset.open; state.open.has(k) ? state.open.delete(k) : state.open.add(k); render(); }
    });
    t.addEventListener('change', (e) => {
      const sel = state.sel[kind];
      if (e.target.matches('[data-selall]')) {
        const rows = $$('input[data-key]', t).map((i) => i.dataset.key);
        rows.forEach((k) => (e.target.checked ? sel.add(k) : sel.delete(k)));
      } else if (e.target.dataset.key != null) {
        e.target.checked ? sel.add(e.target.dataset.key) : sel.delete(e.target.dataset.key);
      }
      render();
    });
  }
  $$('#bulkbar [data-act]').forEach((b) => (b.onclick = () => !state.busy && doAction(b.dataset.act)));
  $('#logList').addEventListener('click', (e) => { const b = e.target.closest('[data-undo]'); if (b) undo(Number(b.dataset.undo)); });
  $('#btnClearCache').onclick = async () => {
    if (!(await confirmBox('<h3>Helyi gyorsítótár törlése</h3><p>A böngészőben tárolt levél-fejlécek és a napló törlődnek. A Gmail-fiókodban ez semmit nem változtat.</p>', 'Törlés', 'danger'))) return;
    await dbClear(state.account + '|');
    localStorage.removeItem('gclean_scan_' + state.account); localStorage.removeItem('gclean_log_' + state.account);
    state.records = []; state.senders = []; state.subjects = []; render(); toast('Törölve.');
  };
}

async function init() {
  bind();
  try {
    const cfg = await fetch('/api/config').then((r) => (r.ok ? r.json() : {}));
    state.clientId = cfg.clientId || null;
  } catch {}
  state.clientId ||= localStorage.getItem('gclean_client_id');
  state.account = localStorage.getItem('gclean_account');
  try {
    const t = JSON.parse(sessionStorage.getItem('gclean_token') || 'null');
    if (t && Date.now() < t.e) { state.token = t.t; state.tokenExp = t.e; }
  } catch {}
  if (state.account) await loadCached().catch(() => {});
  render();
  if (state.clientId) initAuth().catch((e) => toast(e.message, 6000));
}

async function afterLogin() {
  await loadCached();
  render();
  toast(`Csatlakoztatva: ${state.account} (${fmtNum(state.profile?.messagesTotal || 0)} levél a fiókban)`);
}

init();
