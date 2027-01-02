/*
  ============================================================
  Production Tracker — backend, running as a standalone Node/Express
  server instead of Google Apps Script.
  ============================================================
  This replaces Code.gs entirely. Supabase is untouched — it's still
  your database — the only thing being removed is the Google Apps
  Script layer that used to sit between the browser and Supabase.
  Every action (getOrders, addOrder, updateTailor, etc.) keeps the
  exact same name and the exact same {success, ...} response shape,
  so the rest of index.html barely needs to change — just how it
  reaches this server (see the updated apiCall() in index.html).

  ROW NUMBERING — unchanged from before.
    Orders:  row = database id + 2   (2 legacy header rows)
    Samples: row = database id + 1   (1 legacy header row)
  ============================================================
*/

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const PORT = process.env.PORT || 3000;

// One shared password per role/category, set as environment variables —
// never hardcoded here and never sent to the browser. Master, Tailor,
// Designer, and Pattern Master are NOT in this list — each person in
// those roles has their own individual password instead (managed from
// the Admin > Staff page, stored hashed in the "staff" table). If a
// shared role's env var isn't set, that role simply can't log in until
// an admin configures it.
const ROLE_PASSWORDS = {
  admin: process.env.ADMIN_PASSWORD,
  inventory: process.env.INVENTORY_PASSWORD,
  fulfillment: process.env.FULFILLMENT_PASSWORD,
  // Aeon Workstation supervisor — approves tailoring jobs only.
  atelier_supervisor: process.env.ATELIER_SUPERVISOR_PASSWORD
};

// Roles managed as individual people in the "staff" table instead of a
// single shared password. Tailors are capped (MAX_TAILOR_SLOTS) because
// of the order row layout; the others aren't.
const STAFF_ROLES = ['master', 'tailor', 'designer', 'patternmaster', 'machemb', 'handemb', 'handembworker', 'driver'];

Object.keys(ROLE_PASSWORDS).forEach(role => {
  if (!ROLE_PASSWORDS[role]) {
    console.warn(`Warning: no password set for role "${role}" (set ${role.toUpperCase()}_PASSWORD in the environment) — that role cannot log in yet.`);
  }
});

// Static secret for external tools/integrations to call this API directly
// (e.g. from a script, another app, or Claude) without going through the
// browser login flow. Grants full admin-level access — keep it as secret
// as any password. Set API_KEY in the environment to enable it; if unset,
// this form of access is simply disabled.
const API_KEY = process.env.API_KEY;
if (!API_KEY) {
  console.warn('Warning: no API_KEY set in the environment — external API-key access is disabled until one is configured.');
}

// ============================================================
// Shopify sync — best-effort, fire-and-forget. Never blocks or breaks the
// tracker's own actions if Shopify is slow, misconfigured, or an order
// simply doesn't exist there.
//
// IMPORTANT PLATFORM LIMITATION: Shopify does not let any app — including
// custom/private ones — write into the native order Timeline shown in the
// admin. That's a hard restriction on Shopify's side, not something this
// code can work around. This instead keeps a running, timestamped log in
// an order metafield (production_tracker.timeline), and mirrors the
// latest status into the order's Note field for an at-a-glance view.
// Both show directly on the Shopify order page.
// ============================================================
const SHOPIFY_STORE = process.env.SHOPIFY_STORE_DOMAIN; // e.g. your-store.myshopify.com
const SHOPIFY_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-01';
const SHOPIFY_ENABLED = !!(SHOPIFY_STORE && SHOPIFY_TOKEN);
if (!SHOPIFY_ENABLED) {
  console.warn('Shopify sync disabled — set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN to enable it.');
}

async function shopifyGraphQL(query, variables) {
  const res = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': SHOPIFY_TOKEN },
    body: JSON.stringify({ query, variables })
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

async function findShopifyOrder(orderNo) {
  const clean = String(orderNo || '').trim().replace(/^#/, '');
  if (!clean) return null;
  const data = await shopifyGraphQL(
    `query($q: String!) {
      orders(first: 1, query: $q) {
        edges { node { id name note
          metafield(namespace: "production_tracker", key: "timeline") { value }
          custNote: metafield(namespace: "production_tracker", key: "customer_note") { value }
        } }
      }
    }`,
    { q: `name:${clean} OR name:#${clean}` }
  );
  const edge = data && data.orders && data.orders.edges[0];
  return edge ? edge.node : null;
}

// Appends one timestamped line to the order's running log metafield, and
// mirrors the same line as the order's current Note. Swallows all errors —
// callers fire this without awaiting it, so a Shopify hiccup never slows
// down or breaks the tracker itself.
async function pushShopifyUpdate(orderNo, statusLine) {
  if (!SHOPIFY_ENABLED || !orderNo) return;
  try {
    const order = await findShopifyOrder(orderNo);
    if (!order) return; // no matching Shopify order — nothing to sync, not an error

    const ts = new Date().toLocaleString('en-GB', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' });
    const prevLog = (order.metafield && order.metafield.value) || '';
    const newLog = (prevLog ? prevLog + '\n' : '') + `[${ts}] ${statusLine}`;
    // The order note is overwritten with the status line, so keep the customer's own note aside the first time.
    const mfs = [{ namespace: 'production_tracker', key: 'timeline', type: 'multi_line_text_field', value: newLog }];
    const curNote = (order.note || '').trim();
    if (curNote && !(order.custNote && order.custNote.value) && !/^\[\d\d\/\d\d\/\d{4}/.test(curNote) && prevLog.indexOf(curNote) === -1) mfs.push({ namespace: 'production_tracker', key: 'customer_note', type: 'multi_line_text_field', value: curNote });

    await shopifyGraphQL(
      `mutation($input: OrderInput!) {
        orderUpdate(input: $input) { userErrors { field message } }
      }`,
      { input: {
        id: order.id,
        note: statusLine,
        metafields: mfs
      } }
    );
  } catch (e) {
    console.error('Shopify sync failed for order ' + orderNo + ':', e.message);
  }
}

// ============================================================
// Dousideh (the shop) sync — every timeline step of an order line is also
// sent to the shop, so the order page there shows the same timeline. When a
// line is Done (QC approved / production complete) the shop marks that piece
// fulfilled; when a Done line is reopened (QC approved it by mistake and it
// was sent back) the shop marks it unfulfilled again.
// Set on Render: DOUSIDEH_URL  = the "Updates address" shown in Dousideh
//                               (Settings → Connections → Production Tracker)
//                DOUSIDEH_SECRET = the secret shown next to it.
// Best-effort and fire-and-forget, with a few retries; never blocks an action.
// Dousideh sends orders IN through the normal /api with the API_KEY header.
// ============================================================
const DOUSIDEH_URL = process.env.DOUSIDEH_URL;
const DOUSIDEH_SECRET = process.env.DOUSIDEH_SECRET;
const DOUSIDEH_ENABLED = !!(DOUSIDEH_URL && DOUSIDEH_SECRET);
if (!DOUSIDEH_ENABLED) {
  console.warn('Dousideh sync disabled — set DOUSIDEH_URL and DOUSIDEH_SECRET to send the timeline to the shop.');
}
const DOUSIDEH_RETRY_MS = [5000, 30000, 120000, 600000];
function pushDousideh(ev, attempt) {
  attempt = attempt || 0;
  if (!DOUSIDEH_ENABLED || !ev || !ev.orderNo) return;
  fetch(DOUSIDEH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tracker-secret': DOUSIDEH_SECRET },
    body: JSON.stringify(ev)
  }).then(res => {
    if (res.status === 401) { console.error('Dousideh sync: the shop did not accept DOUSIDEH_SECRET — copy it again from Dousideh.'); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
  }).catch(e => {
    if (attempt < DOUSIDEH_RETRY_MS.length) setTimeout(() => pushDousideh(ev, attempt + 1), DOUSIDEH_RETRY_MS[attempt]);
    else console.error('Dousideh sync failed for order ' + ev.orderNo + ':', e.message);
  });
}

// Looks up an order's order_no from its internal row/id — used by the
// update handlers below to know what to sync to Shopify. Short-circuits
// instantly (no DB call) when Shopify sync isn't configured, so this adds
// zero latency for anyone who hasn't set it up.
async function getOrderNo(row) {
  if (!SHOPIFY_ENABLED) return null;
  const rows = await sbFetch('GET', `orders?id=eq.${row - 2}&select=order_no`);
  return (rows && rows[0]) ? rows[0].order_no : null;
}

// Stateless signed session tokens. A token is  base64url(JSON{role,name,iat}).HMAC
// and is verified with a server-side secret, so:
//   - it never expires on its own — people stay logged in until they press Logout;
//   - it survives server restarts / redeploys (nothing is kept in memory).
// Set SESSION_SECRET in the environment to a long random string. If it's missing
// we derive a stable secret from the Supabase key, so tokens still survive restarts.
// Changing the secret logs everybody out. Logout revokes the token (in memory).
const SESSION_SECRET = process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('aeon-session|' + (process.env.SUPABASE_SECRET_KEY || '') + '|' + (process.env.ADMIN_PASSWORD || '')).digest('hex');
const revokedTokens = new Set();

function b64u(buf) { return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); }
function signTokenPart(part) { return b64u(crypto.createHmac('sha256', SESSION_SECRET).update(part).digest()); }
function makeToken(role, name) {
  const part = b64u(JSON.stringify({ role, name: name || '', iat: Date.now(), n: crypto.randomBytes(6).toString('hex') }));
  return part + '.' + signTokenPart(part);
}
function getSession(token) {
  if (!token || typeof token !== 'string' || revokedTokens.has(token)) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const part = token.slice(0, dot), sig = token.slice(dot + 1);
  const expect = signTokenPart(part);
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return { role: p.role, name: p.name || '', createdAt: p.iat };
  } catch (e) { return null; }
}

// --- Password hashing for individual master/tailor accounts (scrypt) ---
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}
function verifyPassword(password, hash, salt) {
  try {
    const check = crypto.scryptSync(password, salt, 64);
    const stored = Buffer.from(hash, 'hex');
    return check.length === stored.length && crypto.timingSafeEqual(check, stored);
  } catch (e) {
    return false;
  }
}

async function doLoginAction(params) {
  const role = (params.role || '').toString();
  const password = (params.password || '').toString();
  const name = (params.name || '').toString();

  // Masters, tailors, designers, and pattern masters each have their own
  // individual password, stored (hashed) in the "staff" table and managed
  // from the Admin > Staff page.
  if (STAFF_ROLES.indexOf(role) !== -1) {
    if (!name) return { success: false, error: 'Please select your name.' };
    const roleFilter = role === 'handemb' ? 'in.(handemb,handembworker)' : `eq.${role}`;
    const rows = await sbFetch(
      'GET',
      `staff?select=id,name,password_hash,password_salt&role=${roleFilter}&name=eq.${encodeURIComponent(name)}&active=eq.true&limit=1`
    );
    const rec = rows && rows[0];
    if (!rec || !verifyPassword(password, rec.password_hash, rec.password_salt)) {
      return { success: false, error: 'Incorrect name or password.' };
    }
    const token = makeToken(role, name);
    return { success: true, token };
  }

  if (!(role in ROLE_PASSWORDS)) {
    return { success: false, error: 'Unknown role: ' + role };
  }
  const expected = ROLE_PASSWORDS[role];
  if (!expected) {
    return { success: false, error: 'This role has no password configured yet — ask your admin to set it up.' };
  }
  if (password !== expected) {
    return { success: false, error: 'Incorrect password.' };
  }

  const token = makeToken(role, name);
  return { success: true, token };
}

// Comma-separated list, e.g. "https://yourdomain.com,https://www.yourdomain.com"
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment (.env). Exiting.');
  process.exit(1);
}

const MAX_TAILOR_SLOTS = Infinity; // no limit on tailors
const MAX_FABRIC_SLOTS = 6;

// Which actions each role may call. Admin bypasses this check entirely.
const ROLE_PERMISSIONS = {
  inventory: ['getOrders', 'handPartsList', 'getOrder', 'getOrderByOrderNo', 'getOrderTimeline', 'orderNotesList', 'orderNoteAdd', 'orderNoteDelete', 'updateOrderDetails', 'updateFabric', 'updateFabricDetails', 'setSkuFabric', 'skuLineSet', 'skuLineRemove', 'skuConfirm', 'fabricStockList', 'updateMachEmb', 'updateHandEmb', 'markDone'],   // Release 117: orderNoteDelete = the same roles that may add a note
  master: ['getOrders', 'handPartsList', 'getOrder', 'getOrderByOrderNo', 'getOrderTimeline', 'orderNotesList', 'updateTailor', 'sendOrderEmb', 'embReady', 'embMasterReceive', 'masterStart', 'masterPause', 'masterResume', 'masterFinish', 'embConfirmReceivedBack', // masters can no longer return / reject — only QC rejects · Release 121: + embConfirmReceivedBack (assigned master only, checked server-side)
    'fabricRequestSheet', 'fabricSearch', 'fabricRequestCreate', 'fabricRequestMine', 'fabricRequestCancel',   // Release 132 (Automation #37): fabric requests (own orders only, checked server-side)
    'sampleReqLinks', 'sampleReqCreate', 'sampleReqMine', 'sampleReqCancel'],   // Release 136 (Automation #48): sample requests (own requests / own open orders + design samples only, checked server-side)
  tailor: [
    'getOrders', 'getOrder', 'getOrderByOrderNo', 'getOrderTimeline', 'orderNotesList', 'markDone', 'sendOrderEmb', 'getSamples', 'markSampleDone', 'sendSampleEmb',
    'embConfirmReceivedBack',   // Release 121: the assigned tailor confirms embroidery physically back (order or sample) — checked server-side
    // Aeon Workstation — tailor floor
    'atelierMyOrders', 'atelierStartJob', 'atelierPauseJob', 'atelierResumeJob', 'atelierFinishJob', // tailors can no longer return a job — only QC rejects
    
    'atelierMechanicCall', 'atelierMyToday', 'atelierMyHistory', 'atelierMyEarnings', 'atelierGetWorkingTimeConfig',
    'fabricRequestSheet', 'fabricSearch', 'fabricRequestCreate', 'fabricRequestMine', 'fabricRequestCancel',   // Release 132 (Automation #37): fabric requests (own orders only, checked server-side)
    'sampleReqLinks', 'sampleReqCreate', 'sampleReqMine', 'sampleReqCancel'   // Release 136 (Automation #48): sample requests (own requests / own open orders + design samples only, checked server-side)
  ],
  // Aeon Workstation supervisor: APPROVALS ONLY (list, approve, reject,
  // revert & reassign, scan-to-approve). Team today, standard times,
  // payroll, mechanic calls and find-job live in the Admin panel and are
  // deliberately not granted here.
  atelier_supervisor: [
    'atelierApprovalsList', 'atelierApproveJob', 'atelierRejectJob', 'atelierRevertJob', 'atelierSendToEmbroidery',
    'atelierFindPendingByCode', 'atelierGetWorkingTimeConfig',
    // Ready-made items: supervisor scans, then approves or rejects
    'readyMadeList', 'readyMadeFindByCode', 'readyMadeApprove', 'readyMadeReject'
  ],
  // Order embroidery desks: scan to receive, scan to start the timer, then
  // pause / finish / return. Each role is locked to its own kind server-side.
  handemb: ['getOrders', 'getOrder', 'getOrderByOrderNo', 'getOrderTimeline', 'orderNotesList', 'getSamples', 'receiveSampleEmb', 'embReceive', 'embAssignWorker', 'embStart', 'embPause', 'embResume', 'embFinish', 'embReturn', 'handPartsList', 'handPartStart', 'handPartPause', 'handPartResume', 'handPartFinish', 'handSplit', 'handPartAdd', 'handPartReassign', 'handPartRemove',
    'fpx'],   // Automation #71: Purchasing (materials by the kilo) — only the hand-embroidery DESK (Akil), checked in doFpx; workers are refused
  driver: ['getOrder', 'getOrderByOrderNo', 'driverList', 'driverPickup'],
  machemb: ['getOrders', 'getOrder', 'getOrderByOrderNo', 'getOrderTimeline', 'orderNotesList', 'getSamples', 'receiveSampleEmb', 'embReceive', 'embReceiveBatch', 'embBatch', 'abdBatches', 'embStart', 'embPause', 'embResume', 'embFinish', 'embReturn'],
  designer: ['getSamples', 'addSample', 'getSampleRefImage', 'setSampleRefImage'],   // Release 129 (Automation #32): + reference picture view / add-replace-remove (own samples only, checked server-side)
  patternmaster: ['getSamples', 'assignSampleTailor', 'startSamplePattern', 'samplePmPause', 'samplePmResume', 'samplePmFinish', 'embConfirmReceivedBack'],   // Release 121: + embConfirmReceivedBack (own samples only)
  samplemachemb: ['getSamples', 'receiveSampleEmb'],
  samplehandemb: ['getSamples', 'receiveSampleEmb'],
  // Same access as Admin, except it cannot delete orders/samples or remove
  // staff — those three stay Admin-only.
  fulfillment: [
    'getOrders', 'handPartsList', 'getOrder', 'getOrderByOrderNo', 'getOrderTimeline', 'orderNotesList', 'addOrder', 'updateOrderDetails',   // Release 139: updateOrderDetails may not change the order type (checked in doUpdateOrderDetails) · Release 141 (Automation #55): 'orderNoteAdd', 'orderNoteDelete' removed (notes read-only; updateOrderDetails may not change the note)
    // Release 139 (Automation #53): updateFabric, updateFabricDetails, setSkuFabric, skuLineSet, skuLineRemove, skuConfirm, updateMachEmb, updateHandEmb
    // and setEmbPerson removed: Admin decides fabric / ready-made / embroidery (clear refusal in checkPermission). Fulfillment keeps master + tailor and QC.
    'updateMaster', 'updateTailor',
    'masterStart', 'masterPause', 'masterResume', 'masterFinish', 'masterReturn',
    'driverList', 'driverPickup', 'driverAssign', 'embAdminReceive', 'embBatch', 'abdBatches', 'embUndoFinish', 'fabricStockList', 'embExtraFabric', 'shopList', 'shopOrder', 'shopFulfil', 'shopComment', 'shopNote', 'shopTags', 'shopEmail', 'embReady', 'embMasterReceive', 'embAssignWorker',   // Release 139: 'setEmbPerson' (Abdullah / Asif) removed from the start of this line
    'markDone', 'undoMarkDone', 'updateUrgent', 'atelierJobsForLine',
    'getSamples', 'addSample', 'assignSampleTailor', 'assignSampleMaster',
    'markSampleDone', 'undoSampleDone', 'sendSampleEmb', 'receiveSampleEmb', 'embConfirmReceivedBack',   // Release 121
    'listStaff', 'addStaff', 'reorderStaff',
    // Live tailor timers (read-only)
    'atelierLiveJobs',
    // QC-style approvals: approve when QC is not available, or send a piece
    // back (Tailor / Master / Fabric) — including ones QC approved by mistake.
    'atelierApprovalsList', 'atelierApproveJob', 'atelierRejectJob', 'atelierRevertJob', 'atelierSendToEmbroidery',
    'atelierRecentApproved',
    'readyMadeList', 'readyMadeFindByCode', 'readyMadeApprove', 'readyMadeReject'
  ]
};

// ============================================================
// Supabase REST helpers (same shape as the old sbFetch/sbSelectAll/etc.)
// ============================================================
async function sbFetch(method, path, body, extraHeaders) {
  const url = SUPABASE_URL + '/rest/v1/' + path;
  const headers = Object.assign(
    {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: 'Bearer ' + SUPABASE_SECRET_KEY,
      'Content-Type': 'application/json'
    },
    extraHeaders || {}
  );
  const opts = { method, headers };
  if (body !== undefined && body !== null) opts.body = JSON.stringify(body);

  const resp = await fetch(url, opts);
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error('Supabase ' + method + ' ' + path + ' failed (' + resp.status + '): ' + text);
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return text; }
}

// Pages through a table 1000 rows at a time until exhausted.
async function sbSelectAll(table, orderCol) {
  const all = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const path = table + '?select=*&order=' + orderCol + '.asc&limit=' + pageSize + '&offset=' + offset;
    const page = (await sbFetch('GET', path)) || [];
    all.push(...page);
    if (page.length < pageSize) break;
    offset += pageSize;
  }
  return all;
}

async function sbInsertOne(table, obj) {
  const result = await sbFetch('POST', table, obj, { Prefer: 'return=representation' });
  return Array.isArray(result) ? result[0] : result;
}

async function sbInsertMany(table, arr) {
  if (!arr.length) return;
  await sbFetch('POST', table, arr, { Prefer: 'return=minimal' });
}

async function sbUpdate(table, id, patch) {
  await sbFetch('PATCH', table + '?id=eq.' + id, patch, { Prefer: 'return=minimal' });
}


// --- Reversible copy of staff passwords so the admin can VIEW them in Settings (AES-256-GCM, key from env) ---
const PW_VIEW_KEY = crypto.createHash('sha256').update(String(process.env.PASSWORD_VIEW_KEY || process.env.SUPABASE_SECRET_KEY || 'aeon')).digest();
function encPw(pw) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', PW_VIEW_KEY, iv);
  const ct = Buffer.concat([c.update(String(pw), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function decPw(b64) {
  try {
    const b = Buffer.from(String(b64 || ''), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', PW_VIEW_KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { return null; }
}

async function sbGetMaxId(table) {
  const rows = await sbFetch('GET', table + '?select=id&order=id.desc&limit=1');
  return (rows && rows.length) ? rows[0].id : 0;
}

// ============================================================
// Staff (masters + tailors) — dynamic roster stored in Supabase, managed
// from the Admin > Staff page. Deactivating someone (removeStaff) is a
// soft-delete so past orders still show their name correctly. Display
// order is controlled by sort_order (lower = shown first), which the
// Admin > Staff page lets you change with up/down buttons.
// ============================================================
async function getActiveStaff(staffRole) {
  return (await sbFetch(
    'GET',
    `staff?select=id,name,sort_order&role=eq.${staffRole}&active=eq.true&order=sort_order.asc,created_at.asc`
  )) || [];
}
async function getActiveStaffNames(staffRole) {
  return (await getActiveStaff(staffRole)).map(s => s.name);
}

// Display names: a real name shown in front of the machine-number name (e.g. "Ayesha (M1)").
// Stored in staff.display_name (ALTER TABLE staff ADD COLUMN IF NOT EXISTS display_name text).
// Release 145 (Automation #60): a display name equal to the person's own name ("ALAUDIN" for ALAUDIN, any case / spacing) means NO display name, and
// copies of " (Name)" stuck on the end (left by the old on-screen repeat loop) are dropped: "ALAUDIN (ALAUDIN) (ALAUDIN)" -> "" , "Ayesha (M1)" -> "Ayesha".
// Used when saving (doSetDisplayName), when renaming (doRenameStaff) and when reading (getDisplayNames), so a bad value already stored is never served.
function dnNorm_(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); }
function dnClean_(name, dn) {
  let v = String(dn == null ? '' : dn).replace(/\s+/g, ' ').trim();
  const key = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!v || !key) return v;
  v = v.replace(new RegExp('(?:\\s*\\(\\s*' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+') + '\\s*\\))+$', 'i'), '').trim();
  return dnNorm_(v) === dnNorm_(key) ? '' : v;
}
async function getDisplayNames() {
  try {
    const rows = (await sbFetch('GET', 'staff?select=id,name,display_name&active=eq.true&display_name=not.is.null')) || [];
    const byName = {}, byId = {};
    rows.forEach(r => { const d = dnClean_(r.name, r.display_name); if (d) { byName[r.name] = d; byId[r.id] = d; } });
    return { byName, byId };
  } catch (e) { return { byName: {}, byId: {} }; }
}
async function doSetDisplayName(params) {
  const id = parseInt(params.id, 10);
  const raw = (params.displayName || '').toString().trim();
  if (!id) return { success: false, error: 'Invalid id.' };
  let rec = null;
  try { const rows = await sbFetch('GET', `staff?select=id,name&id=eq.${id}&limit=1`); rec = rows && rows[0]; } catch (e) {}
  if (!rec) return { success: false, error: 'Not found.' };
  const dn = dnClean_(rec.name, raw);
  try { await sbUpdate('staff', id, { display_name: dn || null }); }
  catch (e) { return { success: false, error: 'Could not save — run the SQL line: ALTER TABLE staff ADD COLUMN IF NOT EXISTS display_name text;' }; }
  return { success: true, displayName: dn, sameAsName: !!raw && !dn };
}
async function doGetRoster() {
  const [masters, tailors, designers, patternmasters, sampleMachEmb, sampleHandEmb, handEmbWorkers] = await Promise.all([
    getActiveStaffNames('master'),
    getActiveStaffNames('tailor'),
    getActiveStaffNames('designer'),
    getActiveStaffNames('patternmaster'),
    getActiveStaffNames('machemb'),
    Promise.all([getActiveStaffNames('handemb'), getActiveStaffNames('handembworker')]).then(([a, b]) => Array.from(new Set(a.concat(b)))),
    getActiveStaffNames('handembworker')
  ]);
  const dn = await getDisplayNames();
  const drivers = await getActiveStaffNames('driver');
  return { success: true, drivers, masters, tailors, designers, patternmasters, sampleMachEmb, sampleHandEmb, handEmbWorkers, machEmbStaff: sampleMachEmb, handEmbStaff: sampleHandEmb, handEmbDesk: await getActiveStaffNames('handemb'), displayNames: dn.byName };
}


// ============================================================
// SETTINGS (everyone in one place) + DEVICE NOTIFICATIONS (Web Push, no extra npm package)
// Needs settings_notifications.sql (staff.password_enc, staff.notify_on, push_subs, app_config).
// ============================================================
const SETTINGS_ROLES = ['master', 'tailor', 'designer', 'patternmaster', 'driver', 'machemb', 'handemb', 'handembworker'];
const devRoleOf = r => (r === 'handembworker' ? 'handemb' : r);
async function doListAllStaff() {
  let rows, setup = false;
  try { rows = await sbFetch('GET', `staff?select=id,name,role,sort_order,notify_on,password_enc&active=eq.true&order=sort_order.asc,created_at.asc`); }
  catch (e) { setup = true; rows = await sbFetch('GET', `staff?select=id,name,role,sort_order&active=eq.true&order=sort_order.asc,created_at.asc`); }
  let subs = [];
  try { subs = (await sbFetch('GET', 'push_subs?select=staff_role,staff_name')) || []; } catch (e) { setup = true; }
  const dn = await getDisplayNames();
  const staff = (rows || []).filter(r => SETTINGS_ROLES.indexOf(r.role) !== -1).map(r => ({
    id: r.id, name: r.name, role: r.role, display_name: dn.byId[r.id] || '',
    notify: !!r.notify_on, hasPw: !!r.password_enc,
    devices: subs.filter(s => s.staff_role === devRoleOf(r.role) && s.staff_name === r.name).length
  }));
  const adminDevices = subs.filter(s => ['admin', 'fulfillment', 'inventory'].indexOf(s.staff_role) !== -1).length;
  return { success: true, staff, setup, adminDevices };
}
async function doStaffReveal(params) {
  const id = parseInt(params.id, 10);
  if (!id) return { success: false, error: 'Invalid id.' };
  let rows;
  try { rows = await sbFetch('GET', `staff?select=name,password_enc&id=eq.${id}&limit=1`); }
  catch (e) { return { success: false, error: 'Run settings_notifications.sql in Supabase first.' }; }
  const r = rows && rows[0];
  if (!r) return { success: false, error: 'Not found.' };
  const pw = r.password_enc ? decPw(r.password_enc) : null;
  if (!pw) return { success: true, name: r.name, password: null };
  return { success: true, name: r.name, password: pw };
}
async function doSetNotifyAll(params) {
  const on = params.on !== false && params.on !== 'false';
  try { await sbFetch('PATCH', `staff?active=eq.true`, { notify_on: on }, { Prefer: 'return=minimal' }); }
  catch (e) { return { success: false, error: 'Run settings_notifications.sql in Supabase first.' }; }
  return { success: true, on };
}
async function doSetNotifyOne(params) {
  const id = parseInt(params.id, 10), on = params.on !== false && params.on !== 'false';
  if (!id) return { success: false, error: 'Invalid id.' };
  try { await sbFetch('PATCH', `staff?id=eq.${id}`, { notify_on: on }, { Prefer: 'return=minimal' }); }
  catch (e) { return { success: false, error: 'Run settings_notifications.sql in Supabase first.' }; }
  return { success: true, on };
}

// --- VAPID keys (generated once, kept in app_config) ---
let _vapid = null;
async function getVapid() {
  if (_vapid) return _vapid;
  let rec = null;
  try { const r = await sbFetch('GET', `app_config?key=eq.vapid&select=value&limit=1`); if (r && r[0]) rec = JSON.parse(r[0].value); } catch (e) { return null; }
  if (!rec) {
    const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = kp.publicKey.export({ format: 'jwk' });
    const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
    rec = { pub: raw, pem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    try { await sbInsertOne('app_config', { key: 'vapid', value: JSON.stringify(rec) }); } catch (e) { return null; }
  }
  _vapid = { pub: rec.pub, key: crypto.createPrivateKey(rec.pem) };
  return _vapid;
}
function vapidJwt(v, endpoint) {
  const aud = new URL(endpoint).origin;
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:' + (process.env.VAPID_SUBJECT || 'admin@aeonabaya.com') })).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key: v.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return h + '.' + p + '.' + sig;
}
const endpointHash = e => crypto.createHash('sha256').update(String(e)).digest('hex');
async function pushToSub(sub, msg) {
  const v = await getVapid(); if (!v) return;
  let pend = []; try { pend = JSON.parse(sub.pending || '[]'); } catch (e) {}
  pend.push({ t: msg.t, b: msg.b, u: msg.u || '', at: Date.now() }); pend = pend.slice(-10);
  try { await sbFetch('PATCH', `push_subs?id=eq.${sub.id}`, { pending: JSON.stringify(pend) }, { Prefer: 'return=minimal' }); } catch (e) { return; }
  try {
    const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: `vapid t=${vapidJwt(v, sub.endpoint)}, k=${v.pub}`, TTL: '86400', Urgency: 'high' } });
    if (r.status === 404 || r.status === 410) await sbFetch('DELETE', `push_subs?id=eq.${sub.id}`, undefined, { Prefer: 'return=minimal' });
  } catch (e) { console.error('push:', e.message); }
}
// Tell one person (by staff role + name). Never throws; the action that triggered it must not fail because of a push.
async function notifyStaff(staffRole, name, title, body) {
  try {
    if (!name) return;
    const subs = await sbFetch('GET', `push_subs?staff_role=eq.${devRoleOf(staffRole)}&staff_name=eq.${encodeURIComponent(name)}&select=*`);
    if (!subs || !subs.length) return;
    try { const st = await sbFetch('GET', `staff?select=notify_on&role=eq.${staffRole}&name=eq.${encodeURIComponent(name)}&active=eq.true&limit=1`); if (st && st[0] && st[0].notify_on === false) return; } catch (e) {}
    for (const s of subs) await pushToSub(s, { t: title, b: body });
  } catch (e) { console.error('notifyStaff:', e.message); }
}
async function notifyRoles(devRoles, title, body) {
  try {
    const subs = await sbFetch('GET', `push_subs?staff_role=in.(${devRoles.join(',')})&select=*`);
    for (const s of (subs || [])) await pushToSub(s, { t: title, b: body });
  } catch (e) { console.error('notifyRoles:', e.message); }
}
async function notifyHandDesk(title, body) {
  try { for (const n of await getActiveStaffNames('handemb')) await notifyStaff('handemb', n, title, body); } catch (e) {}
}
async function doPushInfo(params) {
  const v = await getVapid();
  if (!v) return { success: false, error: 'Run settings_notifications.sql in Supabase first.' };
  const role = (params.role || '').toString(), name = (params.authenticatedName || '').toString();
  // Everyone is asked on their own device; the admin can switch a person off later in Settings.
  let enabled = true;
  if (name) {
    try {
      const rr = role === 'handemb' ? 'in.(handemb,handembworker)' : `eq.${role}`;
      const st = await sbFetch('GET', `staff?select=notify_on&role=${rr}&name=eq.${encodeURIComponent(name)}&active=eq.true&limit=1`);
      if (st && st[0] && st[0].notify_on === false) enabled = false;
    } catch (e) {}
  }
  return { success: true, publicKey: v.pub, enabled };
}
async function doPushSubscribe(params) {
  const sub = params.subscription || {};
  const endpoint = (sub.endpoint || '').toString();
  if (!endpoint) return { success: false, error: 'No subscription.' };
  const role = (params.role || '').toString(), name = (params.authenticatedName || '').toString();
  const fields = { staff_role: role, staff_name: name, p256dh: (sub.keys && sub.keys.p256dh) || '', auth: (sub.keys && sub.keys.auth) || '', ehash: endpointHash(endpoint) };
  try {
    const ex = await sbFetch('GET', `push_subs?endpoint=eq.${encodeURIComponent(endpoint)}&select=id&limit=1`);
    if (ex && ex[0]) await sbFetch('PATCH', `push_subs?id=eq.${ex[0].id}`, fields, { Prefer: 'return=minimal' });
    else await sbInsertOne('push_subs', Object.assign({ endpoint, pending: '[]' }, fields));
  } catch (e) { return { success: false, error: 'Run settings_notifications.sql in Supabase first.' }; }
  return { success: true };
}
async function doPushUnsubscribe(params) {
  const endpoint = (params.endpoint || '').toString();
  if (endpoint) { try { await sbFetch('DELETE', `push_subs?endpoint=eq.${encodeURIComponent(endpoint)}`, undefined, { Prefer: 'return=minimal' }); } catch (e) {} }
  return { success: true };
}
async function doPushTest(params) {
  const id = parseInt(params.id, 10);
  const rows = await sbFetch('GET', `staff?select=name,role&id=eq.${id}&limit=1`);
  const r = rows && rows[0]; if (!r) return { success: false, error: 'Not found.' };
  await notifyStaff(r.role, r.name, 'Aeon Tracker', 'Test notification — it works.');
  return { success: true };
}

async function doListStaff(params) {
  const staffRole = (params.staffRole || '').toString();
  if (STAFF_ROLES.indexOf(staffRole) === -1) {
    return { success: false, error: 'Invalid staff role.' };
  }
  const dn = await getDisplayNames();
  return { success: true, staff: (await getActiveStaff(staffRole)).map(x => Object.assign({}, x, { display_name: dn.byId[x.id] || '' })) };
}

async function doAddStaff(params) {
  const staffRole = (params.staffRole || '').toString();
  const name = (params.name || '').toString().trim();
  const password = (params.password || '').toString();

  if (STAFF_ROLES.indexOf(staffRole) === -1) {
    return { success: false, error: 'Invalid staff role.' };
  }
  if (!name) return { success: false, error: 'Name is required.' };
  if (!password || password.length < 4) {
    return { success: false, error: 'Password must be at least 4 characters.' };
  }
  if (staffRole === 'tailor' && !/^\d{4}$/.test(password)) return { success: false, error: 'A tailor\'s password is their 4-digit PIN (numbers only).' };

  const current = await getActiveStaff(staffRole);
  // No cap on the number of tailors — the tailor name is stored directly on each order.

  const existing = await sbFetch(
    'GET',
    `staff?select=id,active&role=eq.${staffRole}&name=eq.${encodeURIComponent(name)}&limit=1`
  );
  const nextOrder = current.reduce((max, s) => Math.max(max, s.sort_order || 0), 0) + 1;
  const { hash, salt } = hashPassword(password);
  const extra = staffRole === 'tailor' ? { atelier_pin_hash: hash, atelier_pin_salt: salt } : {}; // one password = the tailor's PIN
  const withEnc = Object.assign({ password_enc: encPw(password) }, extra);
  async function tryWrite(fields) {
    if (existing && existing.length) {
      if (existing[0].active) return { success: false, error: 'That name is already on the list.' };
      await sbFetch('PATCH', `staff?id=eq.${existing[0].id}`, Object.assign({ password_hash: hash, password_salt: salt, active: true, sort_order: nextOrder }, fields), { Prefer: 'return=minimal' });
      return { success: true };
    }
    await sbInsertOne('staff', Object.assign({ role: staffRole, name, password_hash: hash, password_salt: salt, active: true, sort_order: nextOrder }, fields));
    return { success: true };
  }
  try { return await tryWrite(withEnc); }
  catch (e) { return await tryWrite(extra); } // password_enc column not added yet (settings_notifications.sql)
}

async function doRemoveStaff(params) {
  const id = parseInt(params.id, 10);
  if (!id) return { success: false, error: 'Invalid id.' };
  await sbFetch('PATCH', `staff?id=eq.${id}`, { active: false }, { Prefer: 'return=minimal' });
  return { success: true };
}

// Rename a staff member everywhere (staff list + every record that stores the name as text).
const RENAME_CASCADE = {
  tailor: [['orders', 'tailor'], ['design_samples', 'tailor'], ['atelier_jobs', 'tailor'], ['atelier_calls', 'tailor']],
  master: [['orders', 'master'], ['atelier_jobs', 'master']],
  patternmaster: [['design_samples', 'master']],
  handembworker: [['orders', 'hand_emb_person'], ['hand_emb_parts', 'person']]
};
async function doSetStaffPassword(params) {
  const id = parseInt(params.id, 10);
  const password = (params.password || '').toString();
  if (!id) return { success: false, error: 'Invalid id.' };
  if (password.length < 4) return { success: false, error: 'Password must be at least 4 characters.' };
  const rows = await sbFetch('GET', `staff?select=id,name,role&id=eq.${id}&active=eq.true&limit=1`);
  if (!rows || !rows.length) return { success: false, error: 'Not found.' };
  if (rows[0].role === 'tailor' && !/^\d{4}$/.test(password)) return { success: false, error: 'A tailor\'s password is their 4-digit PIN (numbers only).' };
  const { hash, salt } = hashPassword(password);
  const base = { password_hash: hash, password_salt: salt };
  if (rows[0].role === 'tailor') { base.atelier_pin_hash = hash; base.atelier_pin_salt = salt; }
  try { await sbFetch('PATCH', `staff?id=eq.${id}`, Object.assign({ password_enc: encPw(password) }, base), { Prefer: 'return=minimal' }); }
  catch (e) { await sbFetch('PATCH', `staff?id=eq.${id}`, base, { Prefer: 'return=minimal' }); }
  return { success: true, name: rows[0].name };
}

async function doRenameStaff(params) {
  const id = parseInt(params.id, 10);
  const newName = (params.newName || '').toString().trim();
  if (!id) return { success: false, error: 'Invalid id.' };
  if (!newName) return { success: false, error: 'Enter the new name.' };
  const rows = await sbFetch('GET', `staff?select=id,name,role&id=eq.${id}&limit=1`);
  const rec = rows && rows[0];
  if (!rec) return { success: false, error: 'Not found.' };
  if (rec.name === newName) return { success: true, unchanged: true };
  const dup = await sbFetch('GET', `staff?select=id&role=eq.${rec.role}&name=eq.${encodeURIComponent(newName)}&active=eq.true&limit=1`);
  if (dup && dup.length) return { success: false, error: 'That name is already on the list.' };
  await sbUpdate('staff', id, { name: newName });
  // Release 145 (Automation #60): renamed TO their display name (e.g. M1 "ALAUDIN" renamed to ALAUDIN) -> the display name is now redundant: cleared.
  let displayCleared = false;
  try {
    const d = await sbFetch('GET', `staff?select=id,display_name&id=eq.${id}&limit=1`), cur = d && d[0] && d[0].display_name;
    if (cur && !dnClean_(newName, cur)) { await sbUpdate('staff', id, { display_name: null }); displayCleared = true; }
  } catch (e) {}
  const failed = [];
  for (const [table, col] of (RENAME_CASCADE[rec.role] || [])) {
    try {
      await sbFetch('PATCH', `${table}?${col}=eq.${encodeURIComponent(rec.name)}`, { [col]: newName }, { Prefer: 'return=minimal' });
    } catch (e) { failed.push(table + '.' + col); }
  }
  return { success: true, oldName: rec.name, newName, role: rec.role, failed, displayCleared };
}

async function doReorderStaff(params) {
  const id = parseInt(params.id, 10);
  const direction = (params.direction || '').toString();
  if (!id || (direction !== 'up' && direction !== 'down')) {
    return { success: false, error: 'Invalid request.' };
  }

  const me = await sbFetch('GET', `staff?select=id,role&id=eq.${id}&limit=1`);
  const rec = me && me[0];
  if (!rec) return { success: false, error: 'Not found.' };

  const list = await getActiveStaff(rec.role);
  const idx = list.findIndex(s => s.id === id);
  if (idx === -1) return { success: false, error: 'Not found.' };
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= list.length) return { success: true }; // already at the edge

  const a = list[idx], b = list[swapIdx];
  const aOrder = (a.sort_order != null) ? a.sort_order : idx;
  const bOrder = (b.sort_order != null) ? b.sort_order : swapIdx;
  await Promise.all([
    sbUpdate('staff', a.id, { sort_order: bOrder }),
    sbUpdate('staff', b.id, { sort_order: aOrder })
  ]);
  return { success: true };
}

// ============================================================
// Express app
// ============================================================
const app = express();
app.use(express.json({ limit: '6mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(
  cors({
    origin: ALLOWED_ORIGINS.includes('*') ? true : ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key', 'Mcp-Session-Id', 'Mcp-Protocol-Version']
  })
);


// ============================================================
// SKU IMAGES FROM TELEGRAM
// A Telegram bot receives product photos (posted/forwarded with a caption like
// "SKU: 1300") and stores each file_id in Supabase table `sku_images`.
// Anyone logged in can click a SKU in the tracker to view its photos.
// Env: TELEGRAM_BOT_TOKEN (required), TELEGRAM_WEBHOOK_SECRET (optional).
// ============================================================
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
function tgSecretFor(token, explicit) {   // Release 147: shared by the webhook route and the self-registration below
  return explicit || (token ? crypto.createHash('sha256').update('tg|' + token).digest('hex').slice(0, 24) : '');
}
const TG_SECRET = tgSecretFor(TG_TOKEN, process.env.TELEGRAM_WEBHOOK_SECRET);
function tgParseSku(text) {
  const m = /SKU\s*[:#\-]?\s*([A-Za-z0-9][A-Za-z0-9._\/\-]*)/i.exec(String(text || ''));
  return m ? m[1].toUpperCase() : '';
}
// A replaced picture must replace, not add:
//  - editing a photo in Telegram (same message) swaps that image;
//  - posting a new photo / album for a SKU removes that SKU's older photos.
// Release 147 (Automation #69): the caption on Telegram is the truth, also when it is EDITED.
//  - A post = one single photo, or one album (media_group_id). The caption SKU applies to the whole post: album pictures
//    without a caption take the album's SKU, also when the captioned picture arrives after them.
//  - Caption edited A -> B: the whole post (all album pictures) moves to B and becomes B's current photo - B's other rows
//    are removed (same rule as a new post), A no longer shows it.
//  - Caption edited to no SKU: the post's rows stay stored (caption kept) with sku = NULL, so the tracker stops showing
//    them; a later edit that adds a SKU again brings the whole post back under that SKU.
//  - Edited post the bot never received: stored as a new post under the caption SKU (how a missed post is pulled in).
//  - The same photo (file_unique_id) reposted / forwarded: the one row moves to the new post's SKU - never a duplicate.
//  - Edited media (same message, new photo): the row's picture is swapped, the image cache is cleared.
// Updates are applied one at a time (album pictures arrive as separate, overlapping webhook calls).
let tgSkuQueue = Promise.resolve();
function tgHandleMessage(msg, edited) {
  const run = () => tgApplySkuPhoto(msg, !!edited);
  const p = tgSkuQueue.then(run, run);
  tgSkuQueue = p.catch(() => {});
  return p;
}
async function tgSkuRows(q) { try { return (await sbFetch('GET', q)) || []; } catch (e) { return null; } }   // null = query refused
async function tgApplySkuPhoto(msg, edited) {
  if (!msg) return;
  let fileId = '', uniq = '';
  if (msg.photo && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1]; fileId = p.file_id; uniq = p.file_unique_id;
  } else if (msg.document && /^image\//.test(msg.document.mime_type || '')) {
    fileId = msg.document.file_id; uniq = msg.document.file_unique_id;
  }
  if (!fileId) return;
  const enc = encodeURIComponent;
  const caption = msg.caption || '';
  const key = msg.chat && msg.message_id != null ? msg.chat.id + ':' + msg.message_id : '';
  // The row that came from this exact message, and the row that already holds this exact photo.
  let byMsg = null, msgCol = true;
  if (key) {
    const r = await tgSkuRows(`sku_images?tg_msg=eq.${enc(key)}&select=id,sku,caption,media_group_id&order=id.asc&limit=1`);
    if (r === null) msgCol = false; else byMsg = r[0] || null;      // null: tg_msg column not added -> match by photo only
  }
  const u = uniq ? await tgSkuRows(`sku_images?file_unique_id=eq.${enc(uniq)}&select=id,sku,caption,media_group_id&limit=1`) : [];
  const byUniq = (u && u[0]) || null;
  const target = byMsg || byUniq;
  const group = msg.media_group_id ? String(msg.media_group_id) : (edited && target && target.media_group_id ? String(target.media_group_id) : '');
  // Which SKU this picture belongs to now.
  const own = tgParseSku(caption);
  let sku = own, postWide = !!own;                                   // postWide: this caption decides for the whole album
  if (!own) {
    const carrier = !!(target && tgParseSku(target.caption || ''));    // this message carried the post's SKU before the edit
    if (edited && (carrier || !group)) { sku = ''; postWide = true; }  // SKU removed from the caption -> post leaves the tracker
    else if (group) {
      const g = await tgSkuRows(`sku_images?media_group_id=eq.${enc(group)}&sku=not.is.null&select=sku&order=id.desc&limit=1`);
      sku = (g && g[0] && g[0].sku) || '';
    }
  }
  if (!target && edited && !sku) return;                             // an edit of a post we never had, still without SKU: nothing to show
  const row = { file_id: fileId, file_unique_id: uniq, media_group_id: group || null, caption: caption || null };
  const keepSku = !sku && !edited && !!target;                       // a repost without any SKU does not take the photo away from its SKU
  if (!keepSku) row.sku = sku || null;
  let id, changed = !target || (!keepSku && (target.sku || '') !== sku);
  if (target) {
    id = target.id;
    if (byMsg && byUniq && byUniq.id !== byMsg.id) {                 // the new picture was already stored on another row: this message wins
      await sbFetch('DELETE', `sku_images?id=eq.${byUniq.id}`, undefined, { Prefer: 'return=minimal' });
      skuImgCache.delete(byUniq.id);
    }
    await sbFetch('PATCH', `sku_images?id=eq.${id}`, msgCol && key ? Object.assign({ tg_msg: key }, row) : row, { Prefer: 'return=minimal' });
  } else {
    const ins = Object.assign({ sku: null }, row);
    const saved = await sbFetch('POST', 'sku_images?on_conflict=file_unique_id', msgCol && key ? Object.assign({ tg_msg: key }, ins) : ins, { Prefer: 'resolution=merge-duplicates,return=representation' });
    id = saved && saved[0] && saved[0].id;
  }
  if (id) skuImgCache.delete(id);                                    // picture swapped or moved: never serve the old cached image
  // The caption decides for the whole album: move (or clear) the other pictures of this post too.
  if (group && postWide) {
    const sibs = (await tgSkuRows(`sku_images?media_group_id=eq.${enc(group)}&select=id,sku`)) || [];
    const move = sibs.filter(r => r.id !== id && (r.sku || '') !== sku);
    if (move.length) {
      await sbFetch('PATCH', `sku_images?id=in.(${move.map(r => r.id).join(',')})`, { sku: sku || null }, { Prefer: 'return=minimal' });
      move.forEach(r => skuImgCache.delete(r.id));
      changed = true;
    }
  }
  // This post is now the SKU's current photo: remove the SKU's other photos (anything that is not part of this post).
  // A new post always does this; an edit only when it moved the post to this SKU (a typo fix on an old post keeps newer ones).
  if (sku && id && (!edited || changed)) {
    try {
      const old = (await tgSkuRows(`sku_images?sku=eq.${enc(sku)}&select=id,media_group_id`)) || [];
      const drop = old.filter(r => r.id !== id && !(group && r.media_group_id === group));
      if (drop.length) {
        await sbFetch('DELETE', `sku_images?id=in.(${drop.map(r => r.id).join(',')})`, undefined, { Prefer: 'return=minimal' });
        drop.forEach(r => skuImgCache.delete(r.id));
      }
    } catch (e) { console.error('telegram replace:', e.message); }
  }
}
app.post('/telegram/:secret', async (req, res) => {
  if (!TG_TOKEN || req.params.secret !== TG_SECRET) return res.sendStatus(403);
  res.sendStatus(200);
  try {
    const u = req.body || {};
    if (slipSeenUpdate(u.update_id)) return;                       // Release 112: Telegram re-sent an update we already handled
    // Release 112: order-slip bot - button taps, and messages in the order-slip group. A photo captioned "SKU: x" is still a
    // product photo for the SKU gallery (old behaviour, every chat); the slip flow only takes what it recognises.
    if (u.callback_query) { await slipOnCallback(u.callback_query); return; }
    if (u.message && await slipOnMessage(u.message)) return;
    const edited = !!(u.edited_channel_post || u.edited_message);
    await tgHandleMessage(u.channel_post || u.message || u.edited_channel_post || u.edited_message, edited);
  } catch (e) { console.error('telegram webhook:', e.message); }
});
// Release 147 (Automation #69): the server registers its own Telegram webhook on start-up, so edited posts
// (edited_channel_post / edited_message) are always delivered. Production only: TELEGRAM_BOT_TOKEN and RENDER_EXTERNAL_URL
// (set by Render) must both be present - local / dev never registers. Opt out with TELEGRAM_WEBHOOK_AUTOREGISTER=0.
// Never logs the token, the secret or the webhook URL. A failure is a warning only (one retry 30 s later); start-up never waits.
const TG_WEBHOOK_UPDATES = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'callback_query'];
async function tgRegisterWebhook(opts) {
  const o = opts || {}, env = o.env || process.env, doFetch = o.fetch || fetch, log = o.log || console;
  const retryMs = o.retryMs != null ? o.retryMs : 30000;
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const base = String(env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (!token || !base) return { skipped: 'not production' };
  if (/^(0|false|off|no)$/i.test(String(env.TELEGRAM_WEBHOOK_AUTOREGISTER || '').trim())) {
    log.log('Telegram webhook auto-registration is off (TELEGRAM_WEBHOOK_AUTOREGISTER).');
    return { skipped: 'opt-out' };
  }
  const secret = tgSecretFor(token, env.TELEGRAM_WEBHOOK_SECRET);
  const body = { url: base + '/telegram/' + secret, allowed_updates: TG_WEBHOOK_UPDATES, drop_pending_updates: false };
  const clean = s => [token, secret, base].reduce((t, x) => (x ? t.split(x).join('***') : t), String(s || '')).slice(0, 200);
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await doFetch(`https://api.telegram.org/bot${token}/setWebhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => null);
      if (j && j.ok) { log.log('Telegram webhook registered (updates: ' + TG_WEBHOOK_UPDATES.join(', ') + ').'); return { ok: true, attempts: attempt }; }
      throw new Error((j && j.description) || ('HTTP ' + r.status));
    } catch (e) {
      log.warn('Telegram webhook auto-registration failed (attempt ' + attempt + ' of 2): ' + clean(e && e.message));
      if (attempt < 2) await new Promise(res => setTimeout(res, retryMs));
    }
  }
  return { ok: false };
}
if (require.main === module) setTimeout(() => { tgRegisterWebhook().catch(() => {}); }, 3000);

// ============================================================
// ORDER-SLIP BOT (Release 112)
// Staff post a photo of a printed order slip in the order-slip Telegram group. The bot reads the label's QR
// (order + SKU + tracker row), shows the SKU's fabrics from the Fabric & SKU register (code, QR no., metres, stock,
// shelf), lets the poster edit metres / pick another roll (barcode) / skip a part, then asks which master gets the
// order. Confirm = the metres leave the register (register update 56: reservations/issue_custom - one transaction,
// never floors at 0, never deducts the same line twice) AND the line is given to that master in the tracker, with a
// receipt. Release 113: a barcode change on a line is ALSO saved to that SKU's sheet in the register (FUSS) on Confirm,
// before any metres leave (register update 53: skus/set_line), so the next slip of the same SKU shows the new barcode.
// Metres edits never touch the sheet.
// Set-up: the group must be switched on - env TELEGRAM_SLIP_CHAT_IDS (comma list) and/or app_config key
// 'tg_slip_chats' (JSON array of chat ids). /slipid in any chat replies with that chat's id. Sessions live in memory and
// in app_config ('tg_slip:<id>') so a redeploy does not lose an open slip; they expire after 60 minutes.
// ============================================================
const SLIP_TTL_MS = 60 * 60 * 1000;
const SLIP_SESS = new Map();          // id -> session
const SLIP_ASKS = new Map();          // 'chatId:userId' -> { msgId, at, slipMsgId }  ("could not read the QR - type order + SKU")
const SLIP_HINT_AT = new Map();       // chatId -> when the "not switched on" hint was last sent
const SLIP_SEEN = [];                 // recent update_ids
const SLIP_CLOSED = ['done', 'cancelled', 'expired'];
let _slipChats = { at: 0, set: null };
let _slipLoadedCfg = false;
let _slipQr = null;                   // { jsQR, jpeg, PNG } once loaded; false when a package is missing
const SLIP_SEL = 'id,order_no,sku,master,master_assigned_at,master_work,tailor,is_done,cleanup_at,fabric_status,fabric_source,garment_type,size,length,machine_emb,hand_emb,mach_emb_person,hand_emb_person,fabric_name,order_type';
const SLIP_HELP = '<b>Order slips</b>\n' +
  '1. Post a photo of the printed order slip here (the QR must be visible).\n' +
  '2. Check the fabrics: ✏️ metres, 🔀 barcode (another roll of the same fabric), ⏭ skip a line.\n' +
  '3. Tap 👷 Choose master, pick the master, then ✅ Confirm.\n' +
  'The metres leave the Fabric register and the order goes to that master in the tracker - you get a receipt.\n' +
  'A changed barcode is also saved to the SKU sheet in FUSS, so the next slip of that SKU shows the new barcode. Changed metres are for this order only.\n\n' +
  'No QR on the slip? Type <code>/slip ORDER SKU</code>, e.g. <code>/slip 17797 1312</code>.\n' +
  'Only the person who posted the slip can edit or confirm it. A slip expires after 60 minutes.';

// ---- Telegram API (fetch; the token never appears in errors or logs) ----
async function tgApi(method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
  const j = await r.json().catch(() => null);
  if (!j || !j.ok) throw new Error('Telegram ' + method + ': ' + ((j && j.description) || ('HTTP ' + r.status)));
  return j.result;
}
const tgEsc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tgPlain = html => String(html || '').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function tgSend(chatId, html, extra) { return tgApi('sendMessage', Object.assign({ chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }, extra || {})); }
async function tgEdit(chatId, messageId, html, keyboard) {
  try { return await tgApi('editMessageText', { chat_id: chatId, message_id: messageId, text: html, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: keyboard || [] } }); }
  catch (e) { if (/not modified/i.test(e.message)) return null; throw e; }
}
async function tgAnswer(cbId, text, alert) { try { await tgApi('answerCallbackQuery', Object.assign({ callback_query_id: cbId }, text ? { text: String(text).slice(0, 190), show_alert: !!alert } : {})); } catch (e) {} }
async function tgDelete(chatId, messageId) { if (!messageId) return; try { await tgApi('deleteMessage', { chat_id: chatId, message_id: messageId }); } catch (e) {} }
function slipSeenUpdate(id) { if (id == null) return false; if (SLIP_SEEN.indexOf(id) !== -1) return true; SLIP_SEEN.push(id); if (SLIP_SEEN.length > 500) SLIP_SEEN.shift(); return false; }

// ---- parsing (pure) ----
// What the label's QR says: SCRIPT_URL?scan=1&order=17797&sku=1312&row=9521 (row = tracker orders.id + 2, from the
// tracker's bulkPrintOrders / openPrintWindow). Older or hand-written slips: "17797 1312", "Order 17797 SKU 1312",
// "17797-1312". Sample labels (?kind=sample) are not order slips.
function slipParseQr(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /[?&](order|scan|kind)=/i.test(t)) {
    let q = null;
    try { q = new URL(t).searchParams; } catch (e) { try { q = new URLSearchParams(t.slice(t.indexOf('?') + 1)); } catch (e2) { q = null; } }
    if (!q) return null;
    if ((q.get('kind') || '').toLowerCase() === 'sample') return { sample: true, code: q.get('code') || '' };
    const orderNo = String(q.get('order') || '').trim().replace(/^#/, ''), sku = String(q.get('sku') || '').trim().toUpperCase(), row = parseInt(q.get('row'), 10);
    if (!/^[a-z0-9][a-z0-9._\/-]{0,30}$/i.test(orderNo)) return null;
    return { orderNo, sku, row: row >= 2 ? row : null, via: 'url' };
  }
  const p = slipParseText(t);
  return p ? Object.assign(p, { via: 'text' }) : null;
}
// A typed / captioned slip request: "17797 1312", "#17797 1312-M-55", "order 17797 sku 1312", "17797/1312", "17797-1312",
// "17797" (order only - the bot then asks which line). Anything else (chat, long text) -> null.
function slipParseText(text) {
  let t = String(text || '').trim().toLowerCase();
  if (!t || t.length > 80) return null;
  if (t.charAt(0) === '/') { if (!/^\/slip(@\w+)?(\s|$)/.test(t)) return null; t = t.replace(/^\/slip(@\w+)?/, ''); }
  t = t.replace(/\b(order|slip|sku|no\.?|number)\b/g, ' ').replace(/[#:,;]+/g, ' ').trim();
  let tok = t.split(/[\s\/]+/).filter(Boolean);
  if (tok.length === 1 && /^\d{3,8}-[a-z0-9]/.test(tok[0])) { const i = tok[0].indexOf('-'); tok = [tok[0].slice(0, i), tok[0].slice(i + 1)]; }
  if (!tok.length || tok.length > 2) return null;
  if (!/^\d{3,8}$/.test(tok[0])) return null;
  if (tok.length === 2 && !/^[a-z0-9][a-z0-9._-]{0,29}$/.test(tok[1])) return null;
  return { orderNo: tok[0], sku: tok.length === 2 ? tok[1].toUpperCase() : '', row: null };
}
// callback_data: slip:<sessionId>:<action>[:<arg>] (Telegram allows 64 bytes). Amounts / codes are never carried in it -
// the handler re-reads the session.
function slipCb(sid, action, arg) {
  const d = 'slip:' + sid + ':' + action + (arg === undefined || arg === null || arg === '' ? '' : ':' + arg);
  if (Buffer.byteLength(d, 'utf8') > 64) throw new Error('callback data too long: ' + d);
  return d;
}
function slipParseCb(data) {
  const m = /^slip:([a-z0-9]{4,16}):([a-zA-Z]{1,4})(?::([\w:.-]{0,40}))?$/.exec(String(data || ''));
  return m ? { sid: m[1], action: m[2], arg: m[3] === undefined ? '' : m[3] } : null;
}
const slipNow = () => Date.now();
const slipNorm = x => String(x || '').trim().toLowerCase().replace(/\s+/g, '').replace(/^#/, '');
function slipBase(sku) { const raw = slipNorm(sku); const p0 = raw.split(/[-_\/]+/)[0]; return /^\d+[a-z]?$/.test(p0) ? p0 : raw; }   // 981-M-55 -> 981 (like doSetSkuFabric)
const slipSkuMatch = (a, b) => !!a && !!b && (slipNorm(a) === slipNorm(b) || slipBase(a) === slipBase(b));
const slipQty = n => String(Math.round((Number(n) || 0) * 1000) / 1000);
const slipKw = ms => new Date(ms || Date.now()).toLocaleString('en-GB', { timeZone: 'Asia/Kuwait', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const slipFab = l => [l.code ? '<code>' + tgEsc(l.code) + '</code>' : '', l.fabricId ? 'QR ' + l.fabricId : ''].filter(Boolean).join(' · ');
const slipName = l => [l.name, l.colour].filter(Boolean).join(' ');
const slipDeductible = l => !!l.linked && !l.skipped && l.qty > 0;
const slipExpired = s => !s || slipNow() > Number(s.expiresAt || 0);
const slipOpen = s => !!s && SLIP_CLOSED.indexOf(s.status) === -1 && !slipExpired(s);
const slipUserName = f => ([f.first_name, f.last_name].filter(Boolean).join(' ') || f.username || ('user ' + f.id)).toString().slice(0, 60);
// Who may tap / reply: only the poster, only while the slip is open. '' = fine, otherwise the alert text.
function slipCanTouch(s, userId) {
  if (!s) return 'This slip is finished or expired. Post the slip again.';
  if (SLIP_CLOSED.indexOf(s.status) !== -1) return 'This slip is already ' + s.status + '.';
  if (slipExpired(s)) return 'This slip expired (60 minutes). Post it again.';
  if (String(s.userId) !== String(userId)) return 'Only ' + s.userName + ' (who posted the slip) can do this.';
  return '';
}
// Pure session-line transitions: metres ('qty', text), skip toggle ('skip'), another roll ('fab', item), back to the
// sheet's roll ('orig'). Return { ok } or { error }.
function slipApplyEdit(s, kind, n, value) {
  const l = (s.lines || []).find(x => x.n === Number(n));
  if (!l) return { error: 'That line is not on this slip.' };
  if (!l.linked) return { error: 'That part has no barcode in the register - it is not deducted.' };
  const mark = () => { l.changed = l.qty !== l.origQty || (!!l.orig && l.orig.fabricId !== l.fabricId); };
  if (kind === 'qty') {
    const m = /^(\d+(?:[.,]\d+)?)\s*(m|mtr|mtrs|metres?|meters?|pcs?|pieces?)?\.?$/i.exec(String(value || '').trim());
    if (!m) return { error: 'Type a number, e.g. 2.5 (0 = skip this line).' };
    const q = Math.round(parseFloat(m[1].replace(',', '.')) * 1000) / 1000;
    if (!(q >= 0)) return { error: 'Type a number, e.g. 2.5' };
    if (q > 1000) return { error: 'That is more than 1000 - please check the metres.' };
    if (q === 0) { l.skipped = true; return { ok: true, skipped: true }; }
    l.qty = q; l.skipped = false; mark();
    return { ok: true, qty: q };
  }
  if (kind === 'skip') { l.skipped = !l.skipped; return { ok: true, skipped: l.skipped }; }
  if (kind === 'fab') {
    const f = value;
    if (!f || !f.fabricId) return { error: 'No stock item.' };
    const dup = s.lines.find(x => x !== l && x.linked && !x.skipped && Number(x.fabricId) === Number(f.fabricId));
    Object.assign(l, { fabricId: Number(f.fabricId), code: f.code || '', name: f.name || '', colour: f.colour || '', stock: f.stock == null ? null : Number(f.stock), shelf: f.shelf || '', unit: f.unit || l.unit });
    mark();
    return { ok: true, warn: dup ? 'Line ' + dup.n + ' uses the same stock item - both will be taken from it.' : '' };
  }
  if (kind === 'orig') { if (!l.orig) return { error: 'No original roll.' }; Object.assign(l, l.orig); mark(); return { ok: true }; }
  return { error: 'Unknown edit.' };
}

// ---- Release 113: barcode changes go to the SKU sheet in FUSS (pure decisions) ----
// The register SKU the sheet belongs to: the register's own SKU string when the sheet was read, else the base SKU the
// way doSetSkuFabric derives it (981-M-55 -> 981, case kept).
function slipSheetSku(s) {
  if (s && s.sheet && s.sheet.sku) return String(s.sheet.sku);
  const raw = String((s && s.sku) || '').trim(), p0 = raw.split(/[-_\s\/]+/)[0];
  return /^\d+[a-z]?$/i.test(p0) ? p0 : raw;
}
// How the register finds the sheet line: its id (newest sessions), else component + nth (register update 53 accepts
// both; after a FUSS draft is applied the ids change, so both are sent when known). null = an old session line that
// carries neither - that line's barcode cannot be saved from this slip (never a crash).
function slipSheetRef(l) {
  if (!l) return null;
  const ref = {};
  if (l.lineId != null && Number(l.lineId) > 0) ref.lineId = Number(l.lineId);
  if (l.component && l.nth != null && l.nth !== '' && !isNaN(Number(l.nth))) { ref.component = String(l.component); ref.nth = Number(l.nth); }
  return ref.lineId || ref.component ? ref : null;
}
// What the sheet holds for this line right now: the roll saved earlier in this session, else the roll the sheet had.
const slipSheetHas = l => (l && l.sheetSaved && l.sheetSaved.fabricId) ? l.sheetSaved : (l && l.orig) ? l.orig : null;
// A line needs the sheet corrected when its roll differs from what the sheet holds. Metres do not count; a skipped line
// still counts (the correction is for the SKU, not this order); back to the sheet's roll = nothing to save.
function slipSheetNeeds(l) {
  if (!l || !l.linked || !l.fabricId) return false;
  const has = slipSheetHas(l);
  return !!has && Number(has.fabricId) !== Number(l.fabricId);
}
// { save: [lines the register can update], noRef: [changed lines an old session cannot address] }
function slipSheetChanges(s) {
  const out = { save: [], noRef: [] };
  ((s && s.lines) || []).forEach(l => { if (!slipSheetNeeds(l)) return; (slipSheetRef(l) ? out.save : out.noRef).push(l); });
  return out;
}
// POST skus/set_line body - the exact stock item (fabricId wins in the register; code is for the log), never metres,
// so the sheet's metres per piece stay as they are even when the order's metres were edited.
function slipSheetPayload(s, l) {
  const ref = slipSheetRef(l); if (!ref) return null;
  const body = Object.assign({ sku: slipSheetSku(s) }, ref, { fabricId: Number(l.fabricId), by: String((s && s.userName) || '') + ' (Telegram slip)' });
  if (l.code) body.code = String(l.code);
  return body;
}
const slipRoll = x => x ? (x.code || ('QR ' + x.fabricId)) : '?';
// "Main fabric 5010001 → 5010002" (HTML-escaped)
const slipSheetLine = l => { const has = slipSheetHas(l); return tgEsc(l.part) + ' ' + tgEsc(slipRoll(has)) + ' → ' + tgEsc(slipRoll(l)); };
// "💾 Will also save to FUSS: ..." lines for the prompt / summary ('' when nothing changed)
function slipSheetPlan(s) {
  const c = slipSheetChanges(s), sku = tgEsc(slipSheetSku(s));
  let t = '';
  c.save.forEach(l => { t += '💾 Will also save to FUSS for SKU ' + sku + ': ' + slipSheetLine(l) + (l.skipped ? ' (line skipped here - not deducted, but the SKU sheet is corrected)' : '') + '\n'; });
  c.noRef.forEach(l => { t += '⚠️ ' + slipSheetLine(l) + ' is used for this order only - this slip is too old to save it to FUSS. Post the slip again if the sheet must change.\n'; });
  return t;
}
// "💾 Saved to FUSS for SKU 1312: ..." lines for the receipt / cancel / expiry texts ('' when nothing was saved)
function slipSheetDone(s) {
  const done = ((s && s.lines) || []).filter(l => l.sheetSaved && l.sheetSaved.fabricId);
  if (!done.length) return '';
  return done.map(l => '💾 Saved to FUSS for SKU ' + tgEsc(slipSheetSku(s)) + ': ' + tgEsc(l.part) + ' ' + tgEsc(slipRoll(l.sheetSaved.from)) + ' → ' + tgEsc(slipRoll(l.sheetSaved))).join('\n') + '\n';
}

// ---- message texts + keyboards (pure) ----
function slipHeader(s) {
  const L = s.line || {};
  const bits = [L.garment, L.size ? 'size ' + L.size : '', L.length ? 'length ' + L.length : ''].filter(Boolean).join(' · ');
  let t = '🧾 <b>Order ' + tgEsc(s.orderNo) + ' · SKU ' + tgEsc(s.sku) + '</b>' + (s.sheet && s.sheet.name ? ' ' + tgEsc(s.sheet.name) : '') + '\n';
  if (bits) t += tgEsc(bits) + '\n';
  t += 'Stage: ' + tgEsc(L.stage || '?');
  if (L.master) t += ' — ⚠️ already with Master <b>' + tgEsc(L.master) + '</b>; confirming will reassign';
  return t + '\n';
}
function slipPromptText(s) {
  let t = slipHeader(s);
  const sh = s.sheet || {};
  if (sh.regError) t += '⚠️ ' + tgEsc(sh.regError) + '\n';
  else if (!sh.found) t += '⚠️ SKU ' + tgEsc(s.sku) + ' has no sheet in the Fabric & SKU register - nothing can be deducted. You can still give it to a master.\n';
  else if (sh.status !== 'approved') t += '⚠️ FUSS: this SKU is <b>' + tgEsc(sh.status || 'not checked') + '</b>, not approved - check the fabrics below.\n';
  if (sh.missing && sh.missing.length) t += '⚠️ No barcode yet in FUSS for: ' + tgEsc(sh.missing.join(', ')) + '.\n';
  if (s.prior && s.prior.length) t += '⚠️ <b>Metres were already taken out for this order + SKU:</b> ' + s.prior.map(u => slipQty(u.qty) + ' ' + tgEsc(u.unit || 'm') + ' ' + tgEsc(u.name || '') + (u.code ? ' (' + tgEsc(u.code) + ')' : '') + ' on ' + tgEsc(String(u.at || '').slice(0, 10))).join('; ') + '. Check before you confirm.\n';
  if (s.notice) t += '\n' + s.notice + '\n';
  t += '\n<b>Fabrics</b>\n';
  if (!s.lines.length) t += '(none)\n';
  s.lines.forEach(l => {
    if (!l.linked) { t += l.n + '. ' + tgEsc(l.part) + ' — ' + tgEsc(slipName(l) || '?') + ' — ' + slipQty(l.qty) + ' ' + tgEsc(l.unit) + ' — <i>no barcode, not deducted</i>\n'; return; }
    const low = l.stock != null && Number(l.stock) < l.qty;
    t += l.n + '. ' + (l.skipped ? '⏭ <s>' : '') + tgEsc(l.part) + ' — ' + slipFab(l) + ' — ' + tgEsc(slipName(l)) + ' — <b>' + slipQty(l.qty) + ' ' + tgEsc(l.unit) + '</b>' + (l.skipped ? '</s> skipped' : '');
    t += ' (stock ' + (l.stock == null ? '?' : slipQty(l.stock)) + (l.shelf ? ', shelf ' + tgEsc(l.shelf) : '') + ')' + (low && !l.skipped ? ' ⚠️ not enough' : '') + (l.changed ? ' ✏️' : '') + '\n';
  });
  const plan = slipSheetPlan(s);
  if (plan) t += '\n' + plan;
  const n = s.lines.filter(slipDeductible).length;
  t += '\n' + n + ' line' + (n === 1 ? '' : 's') + ' will be deducted. Posted by ' + tgEsc(s.userName) + ' · expires ' + slipKw(s.expiresAt);
  return t;
}
function slipPromptKeyboard(s) {
  const rows = [];
  s.lines.filter(l => l.linked).forEach(l => rows.push([
    { text: '✏️ metres #' + l.n, callback_data: slipCb(s.id, 'm', l.n) },
    { text: '🔀 barcode #' + l.n, callback_data: slipCb(s.id, 'b', l.n) },
    { text: (l.skipped ? '↩️ restore' : '⏭ skip') + ' #' + l.n, callback_data: slipCb(s.id, 'k', l.n) }]));
  rows.push([{ text: '👷 Choose master / Proceed', callback_data: slipCb(s.id, 'p') }]);
  rows.push([{ text: '❌ Cancel', callback_data: slipCb(s.id, 'c') }]);
  return rows;
}
function slipBarcodeText(s, l) {
  return slipHeader(s) + '\n🔀 <b>Barcode for line ' + l.n + ' (' + tgEsc(l.part) + ')</b>\nNow: ' + slipFab(l) + ' ' + tgEsc(slipName(l)) + ' (stock ' + (l.stock == null ? '?' : slipQty(l.stock)) + ')\n' +
    'Choose another roll of the same fabric, or type a code / QR no. On Confirm the new barcode is also saved to the SKU sheet in FUSS (SKU ' + tgEsc(slipSheetSku(s)) + '), so the next slip of this SKU shows it. The sheet\'s metres are not changed.';
}
function slipBarcodeKeyboard(s, l) {
  const rows = [];
  (l.alts || []).forEach(a => { if (Number(a.id) === Number(l.fabricId)) return; rows.push([{ text: ((a.code || 'QR ' + a.id) + ' · ' + [a.name, a.colour].filter(Boolean).join(' ') + ' · ' + slipQty(a.stock) + (a.unit || 'm')).slice(0, 60), callback_data: slipCb(s.id, 'ba', l.n + ':' + a.id) }]); });
  rows.push([{ text: '⌨️ Type a code / QR no.', callback_data: slipCb(s.id, 'bt', l.n) }]);
  if (l.orig && Number(l.orig.fabricId) !== Number(l.fabricId)) rows.push([{ text: ('↩️ Back to the sheet roll (' + (l.orig.code || 'QR ' + l.orig.fabricId) + ')').slice(0, 60), callback_data: slipCb(s.id, 'bo', l.n) }]);
  rows.push([{ text: '⬅️ Back', callback_data: slipCb(s.id, 'bx') }]);
  return rows;
}
function slipMasterText(s) {
  const n = s.lines.filter(slipDeductible).length;
  return slipHeader(s) + (s.notice ? '\n' + s.notice + '\n' : '') + '\n👷 <b>Which master gets this order?</b>\n' + n + ' fabric line' + (n === 1 ? '' : 's') + ' will be deducted when you confirm.';
}
function slipMasterKeyboard(s) {
  const rows = [], cur = (s.line && s.line.master) || '', list = s.masters || [];
  for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2).map((m, j) => ({ text: ('👷 ' + m + (m === cur ? ' (current)' : '')).slice(0, 60), callback_data: slipCb(s.id, 'mc', i + j) })));
  rows.push([{ text: '⬅️ Back', callback_data: slipCb(s.id, 'bk') }, { text: '❌ Cancel', callback_data: slipCb(s.id, 'c') }]);
  return rows;
}
function slipSummaryText(s) {
  const cur = (s.line && s.line.master) || '';
  let t = slipHeader(s) + (s.notice ? '\n' + s.notice + '\n' : '') + '\n<b>Please check, then Confirm</b>\n👷 Master: <b>' + tgEsc(s.master) + '</b>' + (cur && cur !== s.master ? ' (replaces ' + tgEsc(cur) + ')' : cur === s.master ? ' (already assigned - will be assigned again now)' : '') + '\n\n<b>Deduct from the Fabric register</b>\n';
  const ded = s.lines.filter(slipDeductible);
  if (s.regDone) t += '(already taken out earlier - nothing will be deducted again)\n';
  else if (!ded.length) t += '(nothing - no line with a barcode)\n';
  else ded.forEach(l => { const after = l.stock == null ? null : Math.round((Number(l.stock) - l.qty) * 1000) / 1000; t += '• ' + slipFab(l) + ' ' + tgEsc(slipName(l)) + ' — <b>' + slipQty(l.qty) + ' ' + tgEsc(l.unit) + '</b> (' + (l.stock == null ? '?' : slipQty(l.stock)) + ' → ' + (after == null ? '?' : slipQty(after)) + ')' + (after != null && after < 0 ? ' ⚠️ not enough stock' : '') + '\n'; });
  const sk = s.lines.filter(l => l.linked && l.skipped), un = s.lines.filter(l => !l.linked);
  if (sk.length) t += 'Skipped: ' + sk.map(l => '#' + l.n + ' ' + tgEsc(l.part)).join(', ') + '\n';
  if (un.length) t += 'Not deducted (no barcode): ' + un.map(l => tgEsc(l.part) + ' ' + slipQty(l.qty) + ' ' + tgEsc(l.unit)).join(', ') + '\n';
  if (s.prior && s.prior.length) t += '⚠️ Metres were already taken out for this order + SKU before - make sure this is not a double deduction.\n';
  const plan = slipSheetPlan(s), done = slipSheetDone(s);   // Release 113
  if (plan || done) t += '\n<b>SKU sheet (FUSS)</b>\n' + done + plan;
  return t;
}
function slipSummaryKeyboard(s) {
  const fuss = slipSheetChanges(s).save.length > 0;
  return [[{ text: fuss ? '✅ Confirm — save to FUSS + deduct + assign' : '✅ Confirm — deduct + assign', callback_data: slipCb(s.id, 'cf') }], [{ text: '⬅️ Back', callback_data: slipCb(s.id, 'bk') }, { text: '❌ Cancel', callback_data: slipCb(s.id, 'c') }]];
}
function slipReceiptText(s, r) {
  const cur = (s.line && s.line.master) || '';
  let t = '✅ <b>Order ' + tgEsc(s.orderNo) + ' · SKU ' + tgEsc(s.sku) + (s.sheet && s.sheet.name ? ' ' + tgEsc(s.sheet.name) : '') + ' — issued to Master ' + tgEsc(s.master) + '</b>\n\n<b>Taken out of the Fabric register</b>\n';
  const iss = (r && r.issued) || [];
  if (!iss.length) t += (r && r.alreadyIssued) ? '(already taken out earlier - nothing deducted again)\n' : '(nothing - no line with a barcode)\n';
  iss.forEach(l => { t += '• ' + (l.code ? '<code>' + tgEsc(l.code) + '</code> · ' : '') + 'QR ' + (l.qr || l.fabricId) + ' ' + tgEsc([l.name, l.colour].filter(Boolean).join(' ')) + ' — <b>' + slipQty(l.qty) + ' ' + tgEsc(l.unit || 'm') + '</b> (' + slipQty(l.stockBefore) + ' → ' + slipQty(l.stockAfter) + ')\n'; });
  const sk = s.lines.filter(l => l.linked && l.skipped), un = s.lines.filter(l => !l.linked);
  if (sk.length) t += 'Skipped: ' + sk.map(l => '#' + l.n + ' ' + tgEsc(l.part)).join(', ') + '\n';
  if (un.length) t += 'Not deducted (no barcode): ' + un.map(l => tgEsc(l.part)).join(', ') + '\n';
  const done = slipSheetDone(s);   // Release 113
  if (done) t += '\n' + done;
  t += '\n<b>Tracker</b>: line given to Master ' + tgEsc(s.master) + (cur && cur !== s.master ? ' (was ' + tgEsc(cur) + ')' : '') + ', fabric Available.\n';
  t += 'By ' + tgEsc(s.userName) + ' · ' + slipKw(s.doneAt || slipNow()) + ' (Kuwait)';
  return t;
}

// ---- sessions (memory + app_config) ----
async function slipSave(s) { s.updatedAt = slipNow(); SLIP_SESS.set(s.id, s); try { await cfgSet('tg_slip:' + s.id, s); } catch (e) { console.error('slip save:', e.message); } }
async function slipLoad(id) {
  if (SLIP_SESS.has(id)) return SLIP_SESS.get(id);
  try { const s = await cfgGet('tg_slip:' + id); if (s && s.id === id) { SLIP_SESS.set(id, s); return s; } } catch (e) {}
  return null;
}
async function slipDrop(s) { if (!s) return; s.updatedAt = slipNow(); SLIP_SESS.set(s.id, s); try { await cfgDel('tg_slip:' + s.id); } catch (e) {} }
// open slips of one poster in one chat (after a restart the app_config copies are read once)
async function slipSessionsFor(chatId, userId) {
  if (!_slipLoadedCfg) {
    _slipLoadedCfg = true;
    try {
      const rows = (await sbFetch('GET', `app_config?key=like.${encodeURIComponent('tg_slip:')}*&select=key,value&limit=200`)) || [];
      rows.forEach(r => { try { const s = JSON.parse(r.value); if (s && s.id && !SLIP_SESS.has(s.id)) SLIP_SESS.set(s.id, s); } catch (e) {} });
    } catch (e) { _slipLoadedCfg = false; }
  }
  return [...SLIP_SESS.values()].filter(s => String(s.chatId) === String(chatId) && String(s.userId) === String(userId) && slipOpen(s)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
async function slipChatAllowed(chatId) {
  if (!_slipChats.set || slipNow() - _slipChats.at > 60000) {
    const set = new Set(String(process.env.TELEGRAM_SLIP_CHAT_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
    try { const c = await cfgGet('tg_slip_chats'); (Array.isArray(c) ? c : []).forEach(x => set.add(String(x).trim())); } catch (e) {}
    _slipChats = { at: slipNow(), set };
  }
  return _slipChats.set.has(String(chatId));
}
async function slipExpire(s) {
  if (!s || SLIP_CLOSED.indexOf(s.status) !== -1 || s.status === 'executing') return;
  s.status = 'expired';
  const extra = s.regDone ? '\n⚠️ The metres WERE taken out of the Fabric register, but the tracker assignment was not done - give the line to the master in the tracker.' : ' Nothing was deducted or assigned.';
  const done = slipSheetDone(s);   // Release 113: a sheet correction that already happened stays
  if (s.messageId) { try { await tgEdit(s.chatId, s.messageId, slipHeader(s) + '\n⏰ This slip expired after 60 minutes without Confirm.' + extra + ' Post the slip again.' + (done ? '\n' + done : ''), []); } catch (e) {} }
  await slipDrop(s);
}
const _slipSweep = setInterval(() => {
  for (const s of SLIP_SESS.values()) {
    if (slipExpired(s) && SLIP_CLOSED.indexOf(s.status) === -1 && s.status !== 'executing') slipExpire(s).catch(() => {});
    else if (SLIP_CLOSED.indexOf(s.status) !== -1 && slipNow() - (s.updatedAt || 0) > 2 * SLIP_TTL_MS) SLIP_SESS.delete(s.id);
  }
  for (const [k, a] of SLIP_ASKS) if (slipNow() - a.at > 30 * 60 * 1000) SLIP_ASKS.delete(k);
}, 5 * 60 * 1000);
if (_slipSweep.unref) _slipSweep.unref();

// ---- QR reading (pure JS: jsqr + jpeg-js / pngjs) ----
function slipQrLib() {
  if (_slipQr !== null) return _slipQr;
  try { _slipQr = { jsQR: require('jsqr'), jpeg: require('jpeg-js'), PNG: require('pngjs').PNG }; }
  catch (e) { _slipQr = false; console.error('Order-slip bot: QR packages missing (npm install jsqr jpeg-js pngjs): ' + e.message); }
  return _slipQr;
}
// nearest-neighbour shrink so a 12 MP photo does not cost seconds in jsQR
function slipShrink(img, maxSide) {
  const f = Math.max(img.width, img.height) / maxSide;
  if (f <= 1) return img;
  const w = Math.max(1, Math.round(img.width / f)), h = Math.max(1, Math.round(img.height / f)), out = new Uint8ClampedArray(w * h * 4), src = img.data;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor(y * f));
    for (let x = 0; x < w; x++) { const si = (sy * img.width + Math.min(img.width - 1, Math.floor(x * f))) * 4, di = (y * w + x) * 4; out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255; }
  }
  return { width: w, height: h, data: out };
}
// The QR text in a JPEG / PNG buffer, or null. Tried at <=1600px, then half, then half again (big modules read better small).
function slipDecodeImage(buf, mime) {
  const lib = slipQrLib();
  if (!lib || !buf || !buf.length) return null;
  const isPng = /png/i.test(mime || '') || (buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50);
  let img;
  try { img = isPng ? lib.PNG.sync.read(buf) : lib.jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512, maxResolutionInMP: 50 }); }
  catch (e) { return null; }
  if (!img || !img.width || !img.height || !img.data) return null;
  let cur = slipShrink(img, 1600);
  for (let i = 0; i < 3; i++) {
    const r = lib.jsQR(cur.data instanceof Uint8ClampedArray ? cur.data : new Uint8ClampedArray(cur.data.buffer, cur.data.byteOffset, cur.data.byteLength), cur.width, cur.height, { inversionAttempts: 'attemptBoth' });
    if (r && r.data) return r.data;
    if (Math.max(cur.width, cur.height) < 500) break;
    cur = slipShrink(cur, Math.round(Math.max(cur.width, cur.height) / 2));
  }
  return null;
}
async function slipFetchFile(fileId) {
  const f = await tgApi('getFile', { file_id: fileId });
  if (!f || !f.file_path) return null;
  if (f.file_size && f.file_size > 12 * 1024 * 1024) return null;
  const r = await fetch(`https://api.telegram.org/file/bot${TG_TOKEN}/${f.file_path}`);
  if (!r.ok) return null;
  return { buf: Buffer.from(await r.arrayBuffer()), path: f.file_path };
}
// The QR text of a photo / image-document message (largest photo size first, then the next one), or null.
async function slipReadQr(msg) {
  const cands = [];
  if (msg.photo && msg.photo.length) msg.photo.slice().sort((a, b) => (b.width || 0) - (a.width || 0)).slice(0, 2).forEach(p => cands.push({ id: p.file_id, mime: 'image/jpeg' }));
  else if (msg.document && /^image\/(jpeg|jpg|png)$/i.test(msg.document.mime_type || '')) cands.push({ id: msg.document.file_id, mime: msg.document.mime_type });
  for (const c of cands) {
    try { const f = await slipFetchFile(c.id); if (!f) continue; const t = slipDecodeImage(f.buf, /\.png$/i.test(f.path) ? 'image/png' : c.mime); if (t) return t; }
    catch (e) { console.error('slip qr:', e.message); }
  }
  return null;
}

// ---- tracker line + register sheet ----
function slipLineState(rec) {
  if (!rec) return { error: 'That order line is no longer in the tracker.' };
  if (rec.cleanup_at) return { error: 'Order ' + tgEsc(rec.order_no) + ' · SKU ' + tgEsc(rec.sku) + ' was removed from the tracker (data cleanup) - nothing to issue.' };
  if (rec.is_done) return { error: 'Order ' + tgEsc(rec.order_no) + ' · SKU ' + tgEsc(rec.sku) + ' is already <b>Done</b> - nothing to issue.' };
  return { rec };
}
// The tracker line a slip points at: row (orders.id + 2) is exact; order no. + SKU is the fallback.
// Returns { rec } | { choose: [recs] } | { error }
async function slipResolveLine(p) {
  const on = String(p.orderNo || '').replace(/^#/, '').trim();
  if (p.row) {
    const rec = ((await sbFetch('GET', `orders?id=eq.${p.row - 2}&select=${SLIP_SEL}&limit=1`)) || [])[0];
    if (rec && slipNorm(rec.order_no) === slipNorm(on) && (!p.sku || slipSkuMatch(rec.sku, p.sku))) return slipLineState(rec);
  }
  let rows = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(on)}&select=${SLIP_SEL}&limit=100`)) || [];
  if (!rows.length) rows = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent('#' + on)}&select=${SLIP_SEL}&limit=100`)) || [];
  rows = rows.filter(r => !isBlankOrder_(r));
  if (!rows.length) return { error: 'Order <b>' + tgEsc(on) + '</b> is not in the Production Tracker.' };
  const same = p.sku ? rows.filter(r => slipSkuMatch(r.sku, p.sku)) : rows;
  if (!same.length) return { error: 'Order <b>' + tgEsc(on) + '</b> has no line with SKU <b>' + tgEsc(p.sku) + '</b>. Its lines: ' + rows.map(r => tgEsc(r.sku || '?')).join(', ') + '.' };
  const live = same.filter(r => !r.is_done && !r.cleanup_at);
  if (!live.length) return slipLineState(same[0]);
  if (live.length === 1) return slipLineState(live[0]);
  return { choose: live };
}
async function slipBuildSheet(rec) {
  const f = await doSkuFabrics({ sku: rec.sku });
  const out = { found: !!(f.success && f.found), sku: f.found ? String(f.sku || '') : '', name: f.name || '', status: f.status || '', missing: f.missing || [], regError: f.success ? '' : (f.error || 'Could not read the Fabric & SKU register.'), lines: [] };
  (f.lines || []).forEach((l, i) => {
    const linked = !!l.linked;
    // Release 113: lineId + nth (+ component) are how the register finds this sheet line when a barcode change is saved to FUSS
    out.lines.push({ n: i + 1, part: l.part, component: l.component, lineId: l.lineId != null ? Number(l.lineId) : null, nth: l.nth != null ? Number(l.nth) : null, sheetSaved: null,
      linked, fabricId: linked ? Number(l.id) : null, code: l.code || '', name: l.name || '', colour: l.color || '', type: l.type || '',
      qty: Number(l.qty) || 0, origQty: Number(l.qty) || 0, unit: l.unit || 'm', stock: l.stock == null ? null : Number(l.stock), shelf: l.shelf || '', skipped: false, changed: false,
      orig: linked ? { fabricId: Number(l.id), code: l.code || '', name: l.name || '', colour: l.color || '', stock: l.stock == null ? null : Number(l.stock), shelf: l.shelf || '', unit: l.unit || 'm' } : null,
      alts: (l.alts || []).slice(0, 8).map(a => ({ id: Number(a.id), code: a.code || '', name: a.name || '', colour: a.color || '', stock: Number(a.stock) || 0, unit: a.unit || 'm', main: !!a.main })) });
  });
  return out;
}
// stock already taken out of the register for this order (+ same SKU) - a soft warning; the hard guard is issue_custom
async function slipPriorUses(orderNo, sku) {
  const out = [];
  try {
    const j = await fabRegCall('GET', { resource: 'history', action: 'order_uses', orders: String(orderNo).replace(/^#/, '') });
    (j.uses || []).forEach(u => { if (!u.sku || slipSkuMatch(u.sku, sku)) out.push({ at: u.at, qty: u.qty, unit: u.unit, code: u.code, name: u.name }); });
  } catch (e) {}
  return out.slice(-6);
}
// A register stock item by code (exact, case-insensitive) or QR no. ("431", "QR 431", "#431").
async function slipFindStock(text) {
  const raw = String(text || '').trim();
  if (!raw) return { error: 'Type the code or QR no.' };
  const inv = await doGetFabricInventory();
  const fabs = (_fabRegRaw && _fabRegRaw.fabrics) || [];
  if (!fabs.length) return { error: 'Could not read the Fabric & SKU register' + (inv.error ? ': ' + inv.error : '.') };
  const code = raw.toLowerCase();
  let hits = fabs.filter(f => String(f.code || '').trim().toLowerCase() === code);
  if (!hits.length) { const m = /^(?:qr\s*)?#?\s*(\d+)$/i.exec(raw); if (m) hits = fabs.filter(f => Number(f.id) === Number(m[1])); }
  if (!hits.length) return { error: 'No stock item with code or QR no. "' + raw + '" in the register.' };
  if (hits.length > 1) return { error: 'Code "' + raw + '" is on ' + hits.length + ' stock items - type the QR no. instead (' + hits.map(f => 'QR ' + f.id).join(', ') + ').' };
  const f = hits[0];
  return { fab: { fabricId: Number(f.id), code: f.code || '', name: f.name || '', colour: f.color_name || '', stock: Number(f.stock) || 0, shelf: f.storage_location || '', unit: f.unit || 'm' } };
}
function slipRefreshStock(s) {   // newest stock numbers from the register's cached list (the register itself decides at Confirm)
  const fabs = (_fabRegRaw && _fabRegRaw.fabrics) || [];
  if (!fabs.length) return;
  const by = {}; fabs.forEach(f => { by[Number(f.id)] = f; });
  s.lines.forEach(l => { const f = l.linked && by[Number(l.fabricId)]; if (f) { l.stock = Number(f.stock) || 0; l.shelf = f.storage_location || l.shelf; } });
}

// ---- the flow ----
function slipNewSession(msg, slipMsgId) {
  const from = msg.from || {};
  return { id: crypto.randomBytes(4).toString('hex'), chatId: msg.chat.id, userId: from.id, userName: slipUserName(from), slipMsgId: slipMsgId || msg.message_id, messageId: null,
    orderNo: '', sku: '', row: null, orderId: null, line: {}, sheet: null, lines: [], prior: [], master: '', masters: [], status: 'new', pending: null, notice: '',
    regDone: false, regResult: null, createdAt: slipNow(), expiresAt: slipNow() + SLIP_TTL_MS, updatedAt: slipNow() };
}
async function slipFill(s, rec) {
  Object.assign(s, { orderNo: rec.order_no, sku: rec.sku, row: rec.id + 2, orderId: rec.id, status: 'editing', pending: null, notice: '', view: '',
    line: { garment: rec.garment_type || '', size: rec.size || '', length: rec.length || '', stage: ceoStage(rec, null), master: rec.master || '', fabricStatus: rec.fabric_status || '', fabricSource: rec.fabric_source || '', orderType: rec.order_type || '' } });
  const [sheet, prior] = await Promise.all([slipBuildSheet(rec), slipPriorUses(rec.order_no, rec.sku)]);
  s.sheet = { found: sheet.found, sku: sheet.sku || '', name: sheet.name, status: sheet.status, missing: sheet.missing, regError: sheet.regError };
  s.lines = sheet.lines; s.prior = prior;
}
async function slipShow(s, html, keyboard) {
  if (s.messageId) { try { await tgEdit(s.chatId, s.messageId, html, keyboard); return; } catch (e) { console.error('slip edit:', e.message); } }
  const m = await tgSend(s.chatId, html, { reply_markup: { inline_keyboard: keyboard || [] }, reply_to_message_id: s.slipMsgId, allow_sending_without_reply: true });
  s.messageId = m.message_id;
}
const slipShowPrompt = s => { s.view = ''; return slipShow(s, slipPromptText(s), slipPromptKeyboard(s)); };
async function slipBegin(msg, p, slipMsgId) {
  const chatId = msg.chat.id;
  const r = await slipResolveLine(p);
  if (r.error) { await tgSend(chatId, '❌ ' + r.error, { reply_to_message_id: slipMsgId || msg.message_id, allow_sending_without_reply: true }); return null; }
  const s = slipNewSession(msg, slipMsgId);
  if (r.choose) {
    s.status = 'choosing_line'; s.orderNo = String(p.orderNo).replace(/^#/, ''); s.sku = p.sku || '';
    s.choices = r.choose.map(x => ({ id: x.id, sku: x.sku, text: (x.sku + ' · ' + [x.garment_type, x.size, x.length].filter(Boolean).join(' ') + ' · ' + ceoStage(x, null) + (x.master ? ' (' + x.master + ')' : '')).slice(0, 60) }));
    const kb = s.choices.map(c => [{ text: c.text, callback_data: slipCb(s.id, 'L', c.id) }]);
    kb.push([{ text: '❌ Cancel', callback_data: slipCb(s.id, 'c') }]);
    await slipShow(s, 'Order <b>' + tgEsc(s.orderNo) + '</b> has ' + r.choose.length + ' open lines' + (s.sku ? ' with SKU ' + tgEsc(s.sku) : '') + ' - which one is this slip?', kb);
    await slipSave(s);
    return s;
  }
  await slipFill(s, r.rec);
  await slipShowPrompt(s);
  await slipSave(s);
  return s;
}
async function slipOnMessage(msg) {
  if (!msg || !msg.chat || msg.chat.id == null) return false;
  const chatId = msg.chat.id, from = msg.from || {}, text = String(msg.text || '').trim();
  const cmd = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (cmd && cmd[1].toLowerCase() === 'slipid') {
    await tgSend(chatId, 'Chat id: <code>' + tgEsc(chatId) + '</code>\nTitle: ' + tgEsc(msg.chat.title || msg.chat.first_name || '') + '\nType: ' + tgEsc(msg.chat.type || '') + '\n\nSend this id to Muse to switch on order slips in this chat.');
    return true;
  }
  const hasImage = !!((msg.photo && msg.photo.length) || (msg.document && /^image\//i.test(msg.document.mime_type || '')));
  if (hasImage && tgParseSku(msg.caption || '')) return false;                       // product photo for the SKU gallery: old flow
  if (hasImage && msg.media_group_id && !msg.caption) return false;                  // an album picture without a caption = product photos (old flow); slips come as single photos
  const allowed = await slipChatAllowed(chatId);
  if (!allowed) {
    // one short hint when a real slip lands in a chat that is not switched on (never for ordinary photos / albums)
    if (!hasImage || msg.media_group_id) return false;
    if (slipNow() - (SLIP_HINT_AT.get(String(chatId)) || 0) < 10 * 60 * 1000) return false;
    const qr = await slipReadQr(msg).catch(() => null), p = qr ? slipParseQr(qr) : null;
    if (p && p.orderNo) {
      SLIP_HINT_AT.set(String(chatId), slipNow());
      await tgSend(chatId, 'This chat is not switched on for order slips yet. Chat id: <code>' + tgEsc(chatId) + '</code> — send it to Muse.', { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }).catch(() => {});
    }
    return false;
  }
  if (cmd) {
    const c = cmd[1].toLowerCase();
    if (c === 'help' || c === 'sliphelp' || c === 'start') { await tgSend(chatId, SLIP_HELP); return true; }
    if (c === 'slip') {
      const p = slipParseText(text);
      if (!p) { await tgSend(chatId, 'Type the order number and SKU after /slip, e.g. <code>/slip 17797 1312</code>', { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }); return true; }
      await slipBegin(msg, p);
      return true;
    }
    return false;
  }
  if (hasImage) {
    const qr = await slipReadQr(msg).catch(e => { console.error('slip qr:', e.message); return null; });
    let p = qr ? slipParseQr(qr) : null;
    if (p && p.sample) { await tgSend(chatId, 'That is a sample label' + (p.code ? ' (' + tgEsc(p.code) + ')' : '') + ', not an order slip.', { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }); return true; }
    if (!p) p = slipParseText(msg.caption || '');
    if (!p) {
      const ask = await tgSend(chatId, '🤔 I could not read the QR on this picture. Reply to this message with the order number and SKU, e.g. <code>17797 1312</code>',
        { reply_to_message_id: msg.message_id, allow_sending_without_reply: true, reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'order SKU' } });
      SLIP_ASKS.set(chatId + ':' + from.id, { msgId: ask.message_id, at: slipNow(), slipMsgId: msg.message_id });
      return true;
    }
    await slipBegin(msg, p);
    return true;
  }
  if (!text || from.id == null) return false;
  // typed answers: metres / code for a pending edit, or order + SKU after "could not read the QR"
  const replyTo = msg.reply_to_message ? msg.reply_to_message.message_id : null;
  const mine = await slipSessionsFor(chatId, from.id);
  const pend = mine.find(s => s.pending && (replyTo ? s.pending.msgId === replyTo : true));
  if (pend) { await slipOnTyped(pend, msg); return true; }
  const ask = SLIP_ASKS.get(chatId + ':' + from.id);
  if (ask) {
    const p = slipParseText(text);
    if (p) { SLIP_ASKS.delete(chatId + ':' + from.id); tgDelete(chatId, ask.msgId); await slipBegin(msg, p, ask.slipMsgId); return true; }
    if (replyTo === ask.msgId) { await tgSend(chatId, 'Please type the order number and SKU, e.g. <code>17797 1312</code>', { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }); return true; }
  }
  return false;
}
async function slipOnTyped(s, msg) {
  const p = s.pending, text = String(msg.text || '').trim();
  const fail = async t => { await tgSend(s.chatId, '❌ ' + t + ' Reply again.', { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }); };
  if (p.kind === 'qty') {
    const r = slipApplyEdit(s, 'qty', p.n, text);
    if (r.error) return fail(r.error);
    s.notice = r.skipped ? '⏭ Line ' + p.n + ' skipped (0 metres).' : '✏️ Line ' + p.n + ' set to ' + slipQty(r.qty) + '.';
  } else if (p.kind === 'code') {
    const f = await slipFindStock(text);
    if (f.error) return fail(tgEsc(f.error));
    const r = slipApplyEdit(s, 'fab', p.n, f.fab);
    if (r.error) return fail(r.error);
    s.notice = '🔀 Line ' + p.n + ' now uses ' + tgEsc(f.fab.code || 'QR ' + f.fab.fabricId) + ' ' + tgEsc([f.fab.name, f.fab.colour].filter(Boolean).join(' ')) + (slipSheetNeeds(s.lines.find(x => x.n === Number(p.n))) ? ' - saved to FUSS on Confirm.' : '.') + (r.warn ? ' ⚠️ ' + tgEsc(r.warn) : '');
  } else return;
  s.pending = null; s.status = 'editing';
  tgDelete(s.chatId, p.msgId);
  await slipShowPrompt(s);
  await slipSave(s);
}
async function slipOnCallback(cb) {
  const d = slipParseCb(cb.data), from = cb.from || {};
  let answered = false;
  const ans = (text, alert) => { if (answered) return Promise.resolve(); answered = true; return tgAnswer(cb.id, text, alert); };
  if (!d) return ans();
  const s = await slipLoad(d.sid);
  const bad = slipCanTouch(s, from.id);
  if (bad) { await ans(bad, true); if (s && slipExpired(s) && SLIP_CLOSED.indexOf(s.status) === -1) await slipExpire(s); return; }
  try { await slipAct(s, d.action, d.arg, ans); }
  catch (e) { console.error('slip callback:', e.message); await ans('Something went wrong: ' + e.message.slice(0, 150), true); }
  await ans();
}
async function slipAct(s, action, arg, ans) {
  const n = parseInt(arg, 10);
  const lineOf = () => s.lines.find(l => l.n === n && l.linked);
  if (s.status === 'executing') return ans('Working on it - please wait.', true);
  if (action === 'c') {
    const was = s.status; s.status = 'cancelled';
    let t = slipHeader(s) + '\n❌ Cancelled by ' + tgEsc(s.userName) + '.';
    t += s.regDone ? ' ⚠️ The metres WERE already taken out of the Fabric register; the master was NOT assigned - do that in the tracker.' : (was === 'choosing_line' ? '' : ' Nothing was deducted or assigned.');
    const done = slipSheetDone(s); if (done) t += '\n' + done;   // Release 113: a sheet correction that already happened stays
    await slipShow(s, t, []); await slipDrop(s); return;
  }
  if (action === 'L') {
    if (s.status !== 'choosing_line') return ans('Already chosen.', true);
    const rec = ((await sbFetch('GET', `orders?id=eq.${n}&select=${SLIP_SEL}&limit=1`)) || [])[0];
    const st = slipLineState(rec);
    if (st.error) return ans(tgPlain(st.error), true);
    await ans('Reading the fabrics…');
    await slipFill(s, rec); await slipShowPrompt(s); await slipSave(s); return;
  }
  if (['m', 'b', 'k', 'ba', 'bo', 'bt', 'bx', 'p'].indexOf(action) !== -1 && s.status !== 'editing') return ans('Use ⬅️ Back first.', true);
  if (action === 'm' || action === 'bt') {
    const l = lineOf(); if (!l) return ans('That line is not on this slip.', true);
    if (s.pending && s.pending.msgId) tgDelete(s.chatId, s.pending.msgId);
    const txt = action === 'm' ? '✏️ Line ' + l.n + ' (' + tgEsc(l.part) + ') — reply with the new metres (now ' + slipQty(l.qty) + ' ' + tgEsc(l.unit) + '). Type 0 to skip it.'
      : '⌨️ Line ' + l.n + ' (' + tgEsc(l.part) + ') — reply with the register code or QR no. of the roll to use. On Confirm it is also saved to the SKU sheet in FUSS.';
    const ask = await tgSend(s.chatId, txt, { reply_to_message_id: s.slipMsgId, allow_sending_without_reply: true, reply_markup: { force_reply: true, selective: true, input_field_placeholder: action === 'm' ? 'metres' : 'code or QR no.' } });
    s.pending = { kind: action === 'm' ? 'qty' : 'code', n: l.n, msgId: ask.message_id };
    await slipSave(s); return ans();
  }
  if (action === 'k') {
    const r = slipApplyEdit(s, 'skip', n); if (r.error) return ans(r.error, true);
    s.notice = r.skipped ? '⏭ Line ' + n + ' skipped - it will not be deducted.' : '↩️ Line ' + n + ' restored.';
    await slipShowPrompt(s); await slipSave(s); return;
  }
  if (action === 'b') { const l = lineOf(); if (!l) return ans('That line is not on this slip.', true); s.view = 'barcode:' + l.n; await slipShow(s, slipBarcodeText(s, l), slipBarcodeKeyboard(s, l)); await slipSave(s); return; }
  if (action === 'ba') {
    const [ln, fid] = String(arg).split(':').map(x => parseInt(x, 10));
    const l = s.lines.find(x => x.n === ln && x.linked); const a = l && (l.alts || []).find(x => Number(x.id) === fid);
    if (!l || !a) return ans('That roll is not in the list any more.', true);
    const r = slipApplyEdit(s, 'fab', ln, { fabricId: a.id, code: a.code, name: a.name, colour: a.colour, stock: a.stock, shelf: '', unit: a.unit });
    if (r.error) return ans(r.error, true);
    slipRefreshStock(s);
    s.notice = '🔀 Line ' + ln + ' now uses ' + tgEsc(a.code || 'QR ' + a.id) + ' ' + tgEsc([a.name, a.colour].filter(Boolean).join(' ')) + (slipSheetNeeds(l) ? ' - saved to FUSS on Confirm.' : '.') + (r.warn ? ' ⚠️ ' + tgEsc(r.warn) : '');
    await slipShowPrompt(s); await slipSave(s); return;
  }
  if (action === 'bo') { const r = slipApplyEdit(s, 'orig', n); if (r.error) return ans(r.error, true); s.notice = '↩️ Line ' + n + ' back to the sheet roll.'; await slipShowPrompt(s); await slipSave(s); return; }
  if (action === 'bx') { s.notice = ''; await slipShowPrompt(s); await slipSave(s); return; }
  if (action === 'p') {
    const masters = await getActiveStaffNames('master');
    if (!masters.length) return ans('There are no active masters in the tracker (Admin > Staff).', true);
    s.masters = masters; s.status = 'choosing_master'; s.notice = ''; s.pending = null;
    await slipShow(s, slipMasterText(s), slipMasterKeyboard(s)); await slipSave(s); return;
  }
  if (action === 'mc') {
    if (s.status !== 'choosing_master') return ans('Use ⬅️ Back first.', true);
    const m = (s.masters || [])[n]; if (!m) return ans('Choose a master from the list.', true);
    s.master = m; s.status = 'confirming'; s.notice = '';
    try { await doGetFabricInventory(); slipRefreshStock(s); } catch (e) {}
    await slipShow(s, slipSummaryText(s), slipSummaryKeyboard(s)); await slipSave(s); return;
  }
  if (action === 'bk') {
    if (s.status === 'confirming') { s.status = 'choosing_master'; s.notice = ''; await slipShow(s, slipMasterText(s), slipMasterKeyboard(s)); }
    else if (s.status === 'choosing_master') { if (s.regDone) return ans('The metres are already deducted - choose the master.', true); s.status = 'editing'; s.notice = ''; await slipShowPrompt(s); }
    else if (s.status === 'tracker_failed' || s.status === 'issued_wait') { s.status = 'choosing_master'; s.masters = await getActiveStaffNames('master'); s.notice = ''; await slipShow(s, slipMasterText(s), slipMasterKeyboard(s)); }
    else return ans();
    await slipSave(s); return;
  }
  if (action === 'cf') { if (s.status !== 'confirming') return ans('Use ⬅️ Back first.', true); return slipExecute(s, ans); }
  if (action === 'am' || action === 'rt') {   // assign the master without touching the register (already issued / tracker retry)
    if (s.status !== 'issued_wait' && s.status !== 'tracker_failed') return ans();
    s.regDone = true; return slipExecute(s, ans);
  }
  return ans();
}
// Register call for Confirm. Reads the JSON itself (unlike fabRegCall) so 'alreadyIssued' and the short-stock list come through.
async function slipRegIssue(s, ded) {
  const base = fabRegBase();
  const body = { orderNo: String(s.orderNo).replace(/^#/, ''), lineRef: String(s.orderId), sku: s.sku, master: s.master, by: s.userName, source: 'telegram-slip',
    lines: ded.map(l => ({ fabricId: l.fabricId, qty: l.qty, component: l.component || 'fabric', material: slipName(l), unit: l.unit })) };
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(base + (base.includes('?') ? '&' : '?') + new URLSearchParams({ resource: 'reservations', action: 'issue_custom' }), { method: 'POST', signal: ctl.signal, headers: fabRegKeyHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }), body: JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!j) return { ok: false, error: 'The Fabric & SKU register answered with something unreadable (HTTP ' + r.status + ').', network: true };
    if (j.alreadyIssued) return { ok: true, alreadyIssued: true, lines: j.lines || [] };
    if (j.ok) return { ok: true, issued: j.issued || [] };
    if (/unknown resource/i.test(j.error || '')) return { ok: false, error: 'The Fabric & SKU register does not have update 56 yet (reservations/issue_custom) - upload api.php first.' };
    return { ok: false, error: j.error || ('HTTP ' + r.status), short: Array.isArray(j.short) ? j.short : null };
  } catch (e) { return { ok: false, error: 'Could not reach the Fabric & SKU register: ' + e.message, network: true }; }
  finally { clearTimeout(t); }
}
// Release 113: save every changed barcode to the SKU sheet in the register (FUSS) - one skus/set_line per line, in order,
// never metres. A line that is saved is marked (l.sheetSaved) so a retry does not redo it, and the correction stands
// even if the deduction or the assignment fails afterwards. Returns { saved: [lines], failed: [{ l, error }], noRef: [lines] }.
async function slipSheetSave(s, rec) {
  const c = slipSheetChanges(s), out = { saved: [], failed: [], noRef: c.noRef }, who = s.userName + ' (Telegram slip)';
  const line = rec ? { orderId: rec.id, orderNo: rec.order_no, sku: rec.sku } : { orderId: s.orderId, orderNo: s.orderNo, sku: s.sku };
  c.noRef.forEach(l => console.error('slip sheet: line ' + l.n + ' (' + l.part + ') of SKU ' + slipSheetSku(s) + ' has no lineId / nth (old session) - barcode not saved to FUSS'));
  for (const l of c.save) {
    const body = slipSheetPayload(s, l), from = slipSheetHas(l);
    try {
      const j = await fabRegCall('POST', { resource: 'skus', action: 'set_line' }, body);
      const fab = (j && j.fabric) || {};
      l.sheetSaved = { fabricId: Number(fab.id) || Number(l.fabricId), code: fab.code || l.code || '', from: { fabricId: Number(from.fabricId), code: from.code || '' }, at: slipNow(), lineId: j && j.lineId ? Number(j.lineId) : (l.lineId || null) };
      if (l.sheetSaved.lineId) l.lineId = l.sheetSaved.lineId;        // after a FUSS draft was applied the register gives the new line id
      out.saved.push(l);
      _fabInvCache = { at: 0, data: null };                              // the next slip of this SKU reads the new barcode at once
      logOrderEvent(line, 'fabric', 'Barcode saved to FUSS for SKU ' + slipSheetSku(s) + ' via Telegram slip: ' + l.part + ' ' + slipRoll(from) + ' → ' + slipRoll(l.sheetSaved) + ' ' + [l.name, l.colour].filter(Boolean).join(' ') + (l.skipped ? ' (line skipped on this order)' : ''), who);
    } catch (e) {
      const old = /unknown|not found|HTTP 404/i.test(e.message) ? ' (the register needs update 53: skus/set_line)' : '';
      // the register adds a line when it cannot find the one asked for (and then wants a part) - for a slip that means the sheet changed
      const msg = /Choose which part to add/i.test(e.message) ? 'that line is no longer on the SKU sheet in FUSS (the sheet changed after the slip was posted) - post the slip again.' : e.message + old;
      out.failed.push({ l, error: msg });
      break;                                                             // stop at the first failure: nothing is deducted or assigned
    }
    await slipSave(s);                                                   // each saved line is remembered before the next call
  }
  return out;
}
// Confirm: claim the session (double-tap safe), re-check the line + master, save changed barcodes to the SKU sheet (FUSS),
// deduct in the register, then assign in the tracker. If the register deducted but the tracker failed, the session stays
// open for a retry of the tracker part only.
async function slipExecute(s, ans) {
  const prev = s.status;
  s.status = 'executing'; SLIP_SESS.set(s.id, s);
  await ans('Working…');
  await slipSave(s);
  let rec = null, masters = [];
  try {
    rec = ((await sbFetch('GET', `orders?id=eq.${s.orderId}&select=${SLIP_SEL}&limit=1`)) || [])[0];
    const st = slipLineState(rec);
    if (st.error) { s.status = 'cancelled'; await slipShow(s, slipHeader(s) + '\n❌ ' + st.error + (s.regDone ? '\n⚠️ The metres WERE already taken out of the Fabric register.' : ''), []); await slipDrop(s); return; }
    masters = await getActiveStaffNames('master');
    if (masters.indexOf(s.master) === -1) { s.status = 'choosing_master'; s.masters = masters; s.notice = '⚠️ ' + tgEsc(s.master) + ' is no longer an active master - choose again.'; await slipShow(s, slipMasterText(s), slipMasterKeyboard(s)); await slipSave(s); return; }
    const blocked = masterBlockReason(rec);   // same rule as the tracker's Master column - checked BEFORE any metres leave the register
    if (blocked && !s.regDone) { s.status = 'editing'; s.notice = '❌ <b>Nothing was deducted and no master was assigned.</b> ' + tgEsc(blocked); await slipShowPrompt(s); await slipSave(s); return; }
  } catch (e) { s.status = 'confirming'; s.notice = '⚠️ Could not read the tracker: ' + tgEsc(e.message) + ' - try again.' + (prev !== 'confirming' ? ' (nothing was deducted by this tap)' : ''); await slipShow(s, slipSummaryText(s), slipSummaryKeyboard(s)); await slipSave(s); return; }
  // Release 113: changed barcodes go to the SKU sheet in FUSS now - after the checks, BEFORE any metres leave. Lines already
  // saved in an earlier attempt are not sent again. On a failure nothing is deducted or assigned; the sheet keeps what was saved.
  if (slipSheetChanges(s).save.length) {
    const sv = await slipSheetSave(s, rec);
    if (sv.failed.length) {
      const f = sv.failed[0];
      s.status = 'confirming';
      s.notice = '❌ <b>Could not save the barcode to FUSS</b> for line ' + f.l.n + ' (' + slipSheetLine(f.l) + '): ' + tgEsc(f.error) + '\n' +
        (s.regDone ? 'The master was NOT assigned.' : 'Nothing was deducted and no master was assigned.') + (sv.saved.length ? ' The line(s) saved before it stay saved.' : '') + ' Tap Confirm to try again, or go ⬅️ Back to change the barcode.';
      await slipShow(s, slipSummaryText(s), slipSummaryKeyboard(s)); await slipSave(s); return;
    }
  }
  const ded = s.lines.filter(slipDeductible);
  if (ded.length && !s.regDone) {
    const reg = await slipRegIssue(s, ded);
    if (reg.alreadyIssued) {
      s.status = 'issued_wait'; s.regResult = reg;
      const lines = (reg.lines || []).map(l => '• ' + (l.code ? '<code>' + tgEsc(l.code) + '</code> · ' : '') + 'QR ' + (l.fabricId || l.qrCode) + ' ' + tgEsc([l.name, l.colour].filter(Boolean).join(' ')) + ' — ' + slipQty(l.qty) + ' ' + tgEsc(l.unit || 'm') + (l.issuedAt ? ' (' + tgEsc(String(l.issuedAt).slice(0, 16)) + ')' : '')).join('\n');
      const done = slipSheetDone(s);   // Release 113: the sheet correction was done before the deduction was tried
      await slipShow(s, slipHeader(s) + '\n⚠️ <b>The Fabric register already took the metres out for this order line earlier:</b>\n' + (lines || '(no detail)') + '\n\n<b>Nothing was deducted again.</b>' + (done ? '\n' + done : '') + ' Give the line to Master ' + tgEsc(s.master) + ' anyway?',
        [[{ text: '👷 Assign master anyway (no deduction)', callback_data: slipCb(s.id, 'am') }], [{ text: '⬅️ Back', callback_data: slipCb(s.id, 'bk') }, { text: '❌ Cancel', callback_data: slipCb(s.id, 'c') }]]);
      await slipSave(s); return;
    }
    if (!reg.ok) {
      if (reg.short) { const by = {}; reg.short.forEach(x => { by[Number(x.fabricId)] = x; }); s.lines.forEach(l => { const x = l.linked && by[Number(l.fabricId)]; if (x) l.stock = Number(x.have); }); }
      if (reg.network) { s.status = 'confirming'; s.notice = '⚠️ ' + tgEsc(reg.error) + ' Nothing is known to be deducted. Tap Confirm again - the register never deducts the same slip twice.'; await slipShow(s, slipSummaryText(s), slipSummaryKeyboard(s)); }
      else { s.status = 'editing'; s.notice = '❌ <b>Nothing was deducted and no master was assigned.</b> ' + tgEsc(reg.error) + ' Change the metres or the barcode, or skip the line, then try again.'; await slipShowPrompt(s); }
      await slipSave(s); return;
    }
    s.regDone = true; s.regResult = reg;
    await slipSave(s);                        // the deduction is a fact now - remembered before the tracker is touched
  } else if (!ded.length && !s.regResult) s.regResult = { ok: true, issued: [] };
  try {
    await slipAssign(s, rec, masters);
  } catch (e) {
    console.error('slip assign:', e.message);
    s.status = 'tracker_failed'; s.expiresAt = Math.max(s.expiresAt, slipNow() + 24 * 3600e3);
    const iss = (s.regResult && s.regResult.issued) || [];
    await slipShow(s, slipHeader(s) + '\n⚠️ <b>Metres ' + (iss.length ? 'WERE taken out of the Fabric register' : 'did not need deducting') + ', but the tracker assignment FAILED:</b> ' + tgEsc(e.message) + '\n' + iss.map(l => '• ' + tgEsc(l.code || 'QR ' + l.fabricId) + ' ' + slipQty(l.qty) + ' ' + tgEsc(l.unit || 'm')).join('\n') + '\n\nTap Retry to assign Master ' + tgEsc(s.master) + ' again - nothing will be deducted twice.',
      [[{ text: '🔁 Retry tracker assignment', callback_data: slipCb(s.id, 'rt') }], [{ text: '👷 Choose another master', callback_data: slipCb(s.id, 'bk') }, { text: '❌ Close', callback_data: slipCb(s.id, 'c') }]]);
    await slipSave(s);
  }
}
async function slipAssign(s, rec, masters) {
  const who = s.userName + ' (Telegram)';
  const patch = { fabric_status: 'Available', fabric_source: /^RM:/.test(rec.fabric_source || '') ? rec.fabric_source : null, fabric_purchase_status: null, rework_note: null };
  const r = await assignMasterToLine(rec, s.master, patch, masters);
  if (!r.success) throw new Error(r.error);
  _fabInvCache = { at: 0, data: null };
  const line = { orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, iss = (s.regResult && s.regResult.issued) || [];
  if (iss.length) logOrderEvent(line, 'fabric', 'Fabric issued via Telegram slip: ' + iss.map(l => (l.code || 'QR ' + l.fabricId) + ' ' + [l.name, l.colour].filter(Boolean).join(' ') + ' ' + slipQty(l.qty) + ' ' + (l.unit || 'm') + ' (' + slipQty(l.stockBefore) + ' → ' + slipQty(l.stockAfter) + ')').join(', '), who);
  else if (s.regResult && s.regResult.alreadyIssued) logOrderEvent(line, 'fabric', 'Telegram slip: the register had already issued the fabric for this line - not deducted again', who);
  logOrderEvent(line, 'cutting', `In cutting — assigned to Master: ${s.master} (Telegram slip)`, who);
  s.status = 'done'; s.doneAt = slipNow();
  await slipShow(s, slipReceiptText(s, s.regResult), []);
  await slipDrop(s);
}
async function doGetSkuImages(params) {
  const sku = (params.sku || '').toString().trim().toUpperCase();
  if (!sku) return { success: false, error: 'No SKU.' };
  const { used, rows } = await skuImagePost(sku);   // Release 128 (Automation #31): matching moved to a shared helper, same result
  return { success: true, sku, matched: used, images: rows.map(r => ({ id: r.id, caption: r.caption || '' })), configured: !!TG_TOKEN };
}
// Release 128 (Automation #31): the base-SKU matching + newest-post rule of getSkuImages, shared with inventorySkuImage.
// sku = already trimmed + upper-cased. Returns { used, rows } - rows = the newest post (album or single photo), [] when nothing matched.
async function skuImagePost(sku) {
  // Orders may carry a variant SKU like "879-XXL-60" while Telegram has the base "879".
  // Try the full SKU first, then progressively shorter prefixes (879-XXL, 879).
  const parts = sku.split(/[-_\s\/]+/).filter(Boolean);
  const cands = [sku];
  for (let n = parts.length - 1; n >= 1; n--) { const c = parts.slice(0, n).join('-'); if (cands.indexOf(c) === -1) cands.push(c); }
  let rows = [], used = sku;
  for (const c of cands) {
    rows = (await sbFetch('GET', `sku_images?sku=eq.${encodeURIComponent(c)}&select=id,caption,media_group_id&order=id.asc&limit=60`)) || [];
    if (rows.length) {
      used = c;
      // Show only the newest post: its whole album, or the single newest photo.
      const last = rows[rows.length - 1];
      rows = last.media_group_id ? rows.filter(r => r.media_group_id === last.media_group_id) : [last];
      break;
    }
  }
  return { used, rows };
}
const skuImgCache = new Map();
async function doGetSkuImage(params) {
  if (!TG_TOKEN) return { success: false, error: 'Telegram bot is not configured on the server.' };
  const id = parseInt(params.id, 10);
  if (!id) return { success: false, error: 'Invalid image.' };
  if (skuImgCache.has(id)) return { success: true, dataUrl: skuImgCache.get(id) };
  const rows = await sbFetch('GET', `sku_images?id=eq.${id}&select=file_id&limit=1`);
  if (!rows || !rows[0]) return { success: false, error: 'Image not found.' };
  const f = await (await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getFile?file_id=${encodeURIComponent(rows[0].file_id)}`)).json();
  if (!f.ok) return { success: false, error: 'Telegram: ' + (f.description || 'could not get file') };
  const r = await fetch(`https://api.telegram.org/file/bot${TG_TOKEN}/${f.result.file_path}`);
  if (!r.ok) return { success: false, error: 'Could not download the image.' };
  const buf = Buffer.from(await r.arrayBuffer());
  const mime = /\.png$/i.test(f.result.file_path) ? 'image/png' : 'image/jpeg';
  const dataUrl = 'data:' + mime + ';base64,' + buf.toString('base64');
  if (skuImgCache.size > 200) skuImgCache.delete(skuImgCache.keys().next().value);
  skuImgCache.set(id, dataUrl);
  return { success: true, dataUrl };
}
// Release 128 (Automation #31): ONE photo for the Inventory app's Count stock screen, called server-to-server by its PHP API.
// Gated ONLY by the shared secret INVENTORY_IMAGE_KEY (Render env) sent in the x-inventory-key header, compared in constant time.
// Env unset or wrong / missing key -> refused, nothing else revealed. No role, no session: this action is NOT in ROLE_PERMISSIONS or
// routeAction, so the key opens this one action and nothing else, and every other action's checks are unchanged.
function inventoryKeyOk(req) {
  const want = process.env.INVENTORY_IMAGE_KEY || '';
  const got = ((req && req.headers && req.headers['x-inventory-key']) || '').toString();
  if (!want || !got) return false;
  const a = crypto.createHash('sha256').update(got).digest(), b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}
async function doInventorySkuImage(req, params) {
  if (!inventoryKeyOk(req)) return { success: false, error: 'Not allowed.' };
  const sku = ((params && params.sku) || '').toString().trim().toUpperCase().slice(0, 80);
  if (!sku) return { success: false, error: 'No SKU.' };
  try {
    const { used, rows } = await skuImagePost(sku);   // same base-SKU matching + newest post as the tracker's getSkuImages
    if (!rows.length) return { success: true, found: false };
    const img = await doGetSkuImage({ id: rows[0].id });   // first photo of the newest post, same Telegram download + cache
    if (!img || !img.success || !img.dataUrl) return { success: true, found: false };
    return { success: true, found: true, matchedSku: used, source: 'telegram', dataUrl: img.dataUrl };
  } catch (e) { console.error('inventorySkuImage', e && e.message); return { success: false, error: 'Image lookup failed.' }; }
}


// ============================================================
// FULFILLMENT — Shopify orders inside the tracker (list, order page, receipt,
// fulfil, comments, webhooks). One store from SHOPIFY_STORE_DOMAIN/TOKEN, or
// several from SHOPIFY_STORES='[{"key":"A","name":"Aeon Abaya","domain":"x.myshopify.com","token":"shpat_..."}]'.
// ============================================================
// Hekayeeh comes from Dousideh (its own shop), not Shopify. Env: DOUSIDEH_API_URL (shop address), DOUSIDEH_API_KEY.
const DSH = {
  base: (process.env.DOUSIDEH_API_URL || process.env.DOUSIDEH_BASE_URL || (() => { try { return process.env.DOUSIDEH_URL ? new URL(process.env.DOUSIDEH_URL).origin : ''; } catch (e) { return ''; } })()).replace(/\/+$/, '').replace(/\/api$/, ''),
  key: process.env.DOUSIDEH_API_KEY || process.env.DOUSIDEH_API_TOKEN || process.env.DOUSIDEH_KEY || process.env.DOUSIDEH_TOKEN || '',
  name: process.env.DOUSIDEH_STORE_NAME || 'Hekayeeh'
};
// Release 71: no staff login and no extra key. The shop's orders are read and changed with the connection the Tracker
// already has — DOUSIDEH_URL + DOUSIDEH_SECRET (the same two values that send the timeline to the shop). The shop
// (its update-98 or newer) answers at /api/production-tracker/shop/… and writes every change on the order with the
// staff member's name. DOUSIDEH_EMAIL / DOUSIDEH_PASSWORD / DOUSIDEH_API_KEY are no longer needed (they are only used
// if DOUSIDEH_SECRET is missing).
const DSH_SECRET = process.env.DOUSIDEH_SECRET || '';
const DSH_ON = !!(DSH.base && (DSH_SECRET || DSH.key || process.env.DOUSIDEH_EMAIL));
if (!DSH_ON) console.warn('Hekayeeh (Dousideh) orders disabled — set DOUSIDEH_URL and DOUSIDEH_SECRET (the same two as for the timeline).');
// one call to the shop with the Tracker's secret; `who` = the staff member, for the shop's history
async function dshSecretFetch(method, path, body, query, who) {
  const url = DSH.base + path.replace(/^\/api\/orders/, '/api/production-tracker/shop/orders') + (query ? '?' + new URLSearchParams(query) : '');
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 25000);
  let r;
  try {
    r = await fetch(url, { method, signal: ctl.signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-tracker-secret': DSH_SECRET }, body: method === 'GET' ? undefined : JSON.stringify(Object.assign({}, body || {}, { who: who || '' })) });
  } catch (e) { throw new Error(e.name === 'AbortError' ? DSH.name + ' took too long to answer' : 'could not reach ' + DSH.name + ' (' + e.message + ')'); }
  finally { clearTimeout(timer); }
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = null; }
  if (r.status === 401) throw new Error(DSH.name + ' did not accept DOUSIDEH_SECRET — copy it again from Dousideh (Settings → Connections → Production Tracker)');
  if (r.status === 404 && !(j && j.error)) throw new Error(DSH.name + ' needs its update-98 or newer for this page');
  if (!r.ok) throw new Error((j && (j.error || j.message)) || (DSH.name + ' answered HTTP ' + r.status));
  if (j == null) throw new Error(DSH.name + ' answered with a web page, not data — check DOUSIDEH_URL');
  return j;
}
const SHOP_STORES = ((list) => DSH_ON ? list.filter(s => !/hakay|hekay/i.test(s.name)).concat([{ key: 'H', name: DSH.name, kind: 'dousideh' }]) : list)((() => {
  try { const j = JSON.parse(process.env.SHOPIFY_STORES || 'null'); if (Array.isArray(j) && j.length) return j.filter(s => s.domain && s.token).map((s, i) => ({ key: s.key || String.fromCharCode(65 + i), name: s.name || s.domain, domain: s.domain, token: s.token })); } catch (e) {}
  return SHOPIFY_ENABLED ? [{ key: 'A', name: process.env.SHOPIFY_STORE_NAME || 'Aeon Abaya', domain: SHOPIFY_STORE, token: SHOPIFY_TOKEN }] : [];
})());
const isDsh = st => st && st.kind === 'dousideh';
// Dousideh's admin API only takes a logged-in session, so the tracker logs in as a
// staff account (DOUSIDEH_EMAIL / DOUSIDEH_PASSWORD) and re-logs in when the session ends.
const DSH_LOGIN = { email: process.env.DOUSIDEH_EMAIL || '', password: process.env.DOUSIDEH_PASSWORD || '', path: process.env.DOUSIDEH_LOGIN_PATH || '' };
let dshSess = null; // { bearer, cookie }
async function dshLogin() {
  if (!DSH_LOGIN.email || !DSH_LOGIN.password) throw new Error('Dousideh needs a staff login — set DOUSIDEH_EMAIL and DOUSIDEH_PASSWORD on Render');
  const paths = DSH_LOGIN.path ? [DSH_LOGIN.path] : ['/api/auth/login', '/api/admin/login', '/api/admin/auth/login', '/api/login', '/api/users/login', '/api/staff/login'];
  let why = '';
  for (const p of paths) {
    let r; try { r = await fetch(DSH.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ email: DSH_LOGIN.email, password: DSH_LOGIN.password }) }); } catch (e) { why = e.message; continue; }
    if (r.status === 404 || r.status === 405) continue;
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = null; }
    if (!r.ok) { why = 'HTTP ' + r.status + ((j && (j.error || j.message)) ? ': ' + (j.error || j.message) : ''); continue; }
    const d = (j && (j.data || j)) || {};
    const bearer = d.token || d.accessToken || d.access_token || d.jwt || (j && (j.token || j.accessToken)) || '';
    const sc = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || ''];
    const cookie = sc.filter(Boolean).map(c => c.split(';')[0]).join('; ');
    if (!bearer && !cookie) { why = 'login gave no session'; continue; }
    if (!DSH_LOGIN.path) DSH_LOGIN.path = p;
    return (dshSess = { bearer, cookie });
  }
  throw new Error('Dousideh staff login failed' + (why ? ' (' + why + ')' : '') + ' — check DOUSIDEH_EMAIL / DOUSIDEH_PASSWORD');
}
async function dshFetch(method, path, body, query, retried, who) {
  if (DSH_SECRET) return dshSecretFetch(method, path, body, query, who);
  const url = DSH.base + path + (query ? '?' + new URLSearchParams(query) : '');
  if (!dshSess && DSH_LOGIN.email) await dshLogin();
  const h = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const tok = (dshSess && dshSess.bearer) || DSH.key;
  if (tok) { h.Authorization = 'Bearer ' + tok; h['x-api-key'] = tok; }
  if (dshSess && dshSess.cookie) h.Cookie = dshSess.cookie;
  const r = await fetch(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = null; }
  if (r.status === 401 || r.status === 403) {
    if (!retried && DSH_LOGIN.email) { dshSess = null; return dshFetch(method, path, body, query, true); }
    throw new Error((DSH_LOGIN.email ? 'Dousideh refused the staff login' : 'Dousideh needs a staff login — set DOUSIDEH_EMAIL and DOUSIDEH_PASSWORD on Render') + ' (HTTP ' + r.status + ((j && (j.error || j.message)) ? ': ' + (j.error || j.message) : '') + ')');
  }
  if (!r.ok) throw new Error('Dousideh HTTP ' + r.status + ((j && (j.error || j.message)) ? ': ' + (j.error || j.message) : ''));
  if (j == null) throw new Error('Dousideh answered with a web page, not data — check DOUSIDEH_API_URL');
  return j;
}
const DSH_PAY = { paid: 'PAID', pending: 'PENDING', authorized: 'AUTHORIZED', partially_paid: 'PARTIALLY_PAID', refunded: 'REFUNDED', partially_refunded: 'PARTIALLY_REFUNDED', failed: 'FAILED', voided: 'VOIDED' };
const DSH_FUL = { unfulfilled: 'UNFULFILLED', partial: 'PARTIALLY_FULFILLED', partially_fulfilled: 'PARTIALLY_FULFILLED', fulfilled: 'FULFILLED' };
function dshAddr(a) { return a ? { name: a.fullName || '', address1: a.street || '', address2: a.street2 || '', city: a.city || '', province: a.state || '', zip: a.zipCode || '', country: a.country || '', phone: a.phone || '' } : null; }
function dshSlim(o, st) {
  const items = (o.items || []).map(li => {
    const qty = Math.max(0, (li.quantity || 0) - (li.refundedQuantity || 0));
    return { id: li._id, title: li.productName || '', variant: li.variantName || '', sku: li.sku || '', qty, left: Math.max(0, qty - (li.fulfilledQuantity || 0)),
      img: li.image ? (/^https?:/.test(li.image) ? li.image : DSH.base + li.image) : '', price: Number(li.price) || 0, total: (Number(li.price) || 0) * qty, attrs: [] };
  }).filter(li => li.qty > 0);
  const sa = dshAddr(o.shippingAddress), ba = dshAddr(o.billingAddress);
  const note = o.note || o.notes || o.customerNote || '';
  return {
    store: st.key, storeName: st.name, id: o._id, name: '#' + o.orderNumber, no: String(o.orderNumber || ''),
    createdAt: o.createdAt, updatedAt: o.updatedAt, closed: !!o.archived, cancelledAt: o.status === 'cancelled' ? (o.cancelledAt || o.updatedAt) : null,
    pay: DSH_PAY[o.paymentStatus] || String(o.paymentStatus || '').toUpperCase(), ful: DSH_FUL[o.fulfillmentStatus] || String(o.fulfillmentStatus || '').toUpperCase(),
    source: (o.channel && o.channel.label) || o.source || '', gateways: [o.paymentGateway || o.paymentMethod].filter(Boolean),
    customer: (sa && sa.name) || (ba && ba.name) || o.email || 'Guest', email: o.email || '', phone: o.phone || (sa && sa.phone) || '',
    ship: sa, bill: ba, shipping: (o.shipping && o.shipping.method) || '',
    note, shopNote: note, trackerLog: '', attrs: [], tags: o.tags || [], items, itemCount: items.reduce((x, i) => x + i.qty, 0),
    tracking: (o.fulfillments || []).map(f => ({ number: f.trackingNumber || '', company: f.carrier || '', url: f.trackingUrl || '' })).filter(t => t.number || t.url),
    totals: { currency: o.currency || 'KWD', subtotal: Number(o.subtotal) || 0, shipping: Number(o.shippingCost) || 0, tax: Number(o.taxAmount) || 0, discount: Number(o.discountAmount) || 0, total: Number(o.total) || 0 },
    trkRows: ((o.tracker && o.tracker.rows) || []).map(r => ({ itemId: r.itemId, row: r.row, sku: r.sku }))
  };
}
async function dshFetchAll(st) {
  const since = Date.now() - 90 * 86400000, out = [];
  for (let page = 1; page <= 6; page++) {
    const j = await dshFetch('GET', '/api/orders', null, { limit: 100, page });
    const arr = j.orders || [];
    let old = false;
    arr.forEach(o => { if (Date.parse(o.createdAt) < since) old = true; else out.push(dshSlim(o, st)); });
    if (old || !arr.length || page >= (j.pages || 1)) break;
  }
  return out;
}
const shopStore = key => SHOP_STORES.find(s => s.key === key) || SHOP_STORES[0];
async function shopGQL(store, query, variables) {
  const res = await fetch(`https://${store.domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': store.token }, body: JSON.stringify({ query, variables }) });
  const json = await res.json();
  if (json.errors) throw new Error(json.errors.map(e => e.message).join('; '));
  return json.data;
}
const SHOP_ORDER_FIELDS = `
  id name createdAt updatedAt closed cancelledAt note tags sourceName paymentGatewayNames
  displayFinancialStatus displayFulfillmentStatus email phone
  customer { displayName email phone }
  shippingAddress { name address1 address2 city province zip country phone }
  billingAddress { name address1 address2 city province zip country phone }
  shippingLine { title }
  customAttributes { key value }
  custNote: metafield(namespace: "production_tracker", key: "customer_note") { value }
  trkLog: metafield(namespace: "production_tracker", key: "timeline") { value }
  subtotalPriceSet { shopMoney { amount currencyCode } }
  totalShippingPriceSet { shopMoney { amount } }
  totalTaxSet { shopMoney { amount } }
  totalDiscountsSet { shopMoney { amount } }
  totalPriceSet { shopMoney { amount currencyCode } }
  lineItems(first: 50) { edges { node { id title sku quantity currentQuantity unfulfilledQuantity variantTitle
    image { url(transform: { maxWidth: 160, maxHeight: 160 }) }
    originalUnitPriceSet { shopMoney { amount } } discountedTotalSet { shopMoney { amount } }
    customAttributes { key value } } } }
  fulfillments(first: 10) { status createdAt trackingInfo { number company url } }`;
const money = m => (m && m.shopMoney) ? Number(m.shopMoney.amount) : 0;
function shopSlimOrder(n, store) {
  const items = (n.lineItems ? n.lineItems.edges : []).map(e => e.node).map(li => ({
    id: li.id, title: li.title, variant: li.variantTitle || '', sku: li.sku || '', qty: li.currentQuantity != null ? li.currentQuantity : li.quantity, left: li.unfulfilledQuantity || 0,
    img: li.image ? li.image.url : '', price: money(li.originalUnitPriceSet), total: money(li.discountedTotalSet), attrs: (li.customAttributes || []).filter(a => a.value)
  })).filter(li => li.qty > 0);
  const trk = (n.fulfillments || []).flatMap(f => f.trackingInfo || []).filter(t => t.number || t.url);
  const cust = n.customer || {};
  const sa = n.shippingAddress || null;
  return {
    store: store.key, storeName: store.name, id: n.id, name: n.name, no: String(n.name || '').replace(/^#/, ''),
    createdAt: n.createdAt, updatedAt: n.updatedAt, closed: !!n.closed, cancelledAt: n.cancelledAt || null,
    pay: n.displayFinancialStatus || '', ful: n.displayFulfillmentStatus || '', source: n.sourceName || '', gateways: n.paymentGatewayNames || [],
    customer: cust.displayName || (sa && sa.name) || n.email || 'Guest', email: n.email || cust.email || '', phone: n.phone || cust.phone || (sa && sa.phone) || '',
    ship: sa, bill: n.billingAddress || null, shipping: n.shippingLine ? n.shippingLine.title : '',
    note: (n.custNote && n.custNote.value) || n.note || '', shopNote: n.note || '', trackerLog: (n.trkLog && n.trkLog.value) || '',
    attrs: (n.customAttributes || []).filter(a => a.value), tags: n.tags || [], items, itemCount: items.reduce((s, i) => s + i.qty, 0), tracking: trk,
    totals: { currency: (n.totalPriceSet && n.totalPriceSet.shopMoney.currencyCode) || '', subtotal: money(n.subtotalPriceSet), shipping: money(n.totalShippingPriceSet), tax: money(n.totalTaxSet), discount: money(n.totalDiscountsSet), total: money(n.totalPriceSet) }
  };
}
// ---- cache: per store, orders from the last 90 days (max 250) ----
const SHOP_CACHE = {}; // key -> { at, orders }
const SHOP_TTL = 3 * 60 * 1000;
async function shopFetchAll(store) {
  const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  let cursor = null, out = [], pages = 0;
  do {
    const d = await shopGQL(store, `query($c: String, $q: String) { orders(first: 50, after: $c, query: $q, sortKey: CREATED_AT, reverse: true) { pageInfo { hasNextPage endCursor } edges { node { ${SHOP_ORDER_FIELDS} } } } }`, { c: cursor, q: `created_at:>=${since}` });
    const conn = d.orders;
    conn.edges.forEach(e => out.push(shopSlimOrder(e.node, store)));
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null; pages++;
  } while (cursor && pages < 5);
  return out;
}
async function shopOrders(store, force) {
  const c = SHOP_CACHE[store.key];
  if (!force && c && Date.now() - c.at < SHOP_TTL) return c.orders;
  const orders = isDsh(store) ? await dshFetchAll(store) : await shopFetchAll(store);
  SHOP_CACHE[store.key] = { at: Date.now(), orders };
  return orders;
}
function shopBust(key) { delete SHOP_CACHE[key]; }
async function shopFindByNo(orderNo) {
  const clean = String(orderNo || '').trim().replace(/^#/, '');
  for (const st of SHOP_STORES) {
    if (isDsh(st)) continue;
    try {
      const d = await shopGQL(st, `query($q: String!) { orders(first: 1, query: $q) { edges { node { ${SHOP_ORDER_FIELDS} } } } }`, { q: `name:${clean} OR name:#${clean}` });
      const e = d.orders.edges[0]; if (e) return { store: st, order: shopSlimOrder(e.node, st), raw: e.node };
    } catch (e) {}
  }
  return null;
}
async function doShopList(params) {
  if (!SHOP_STORES.length) return { success: false, error: 'No shop is configured on the server (Shopify or Dousideh).' };
  const force = params.force === true || params.force === 'true';
  const all = [], errors = [];
  for (const st of SHOP_STORES) { try { all.push(...await shopOrders(st, force)); } catch (e) { errors.push(st.name + ': ' + e.message); } }
  all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  // tracker lines for the production column (order_no + sku -> row)
  const nos = [...new Set(all.map(o => o.no))];
  let trk = [];
  for (let i = 0; i < nos.length; i += 100) {
    try { trk.push(...((await sbFetch('GET', `orders?order_no=in.(${nos.slice(i, i + 100).map(n => '"' + n.replace(/"/g, '') + '"').join(',')})&select=id,order_no,sku,is_done,cleanup_at`)) || [])); } catch (e) {}
  }
  const rowsByNo = {}; trk.forEach(r => { (rowsByNo[r.order_no] = rowsByNo[r.order_no] || []).push({ row: r.id + 2, sku: r.sku, done: !!r.is_done }); });
  all.forEach(o => { o.trk = rowsByNo[o.no] || []; });
  return { success: true, stores: SHOP_STORES.map(s => ({ key: s.key, name: s.name })), orders: all.map(o => Object.assign({}, o, { totals: undefined, bill: undefined })), errors, at: Date.now() };
}
async function doShopOrder(params) {
  const st = shopStore((params.store || '').toString()); if (!st) return { success: false, error: 'Shopify is not configured.' };
  const id = (params.id || '').toString(); if (!id) return { success: false, error: 'Missing order id.' };
  if (isDsh(st)) {
    const raw = await dshFetch('GET', '/api/orders/' + encodeURIComponent(id));
    const o = dshSlim(raw, st);
    o.events = (raw.timeline || []).filter(e => e.type !== 'production').map(e => ({ at: e.createdAt, text: String(e.message || '').replace(/<[^>]+>/g, ''), who: e.by || '', src: DSH.name, emailRef: e.type === 'email' ? String((e.meta && e.meta.emailId) || (/^Email sent to /.test(e.message || '') && e._id) || '') : '' }));
    o.fulfillmentOrders = [];
    let trkRows = [], trkEvents = [];
    const rowIds = o.trkRows.map(r => Number(r.row) - 2).filter(n => n > 0);
    try { trkRows = (await sbFetch('GET', rowIds.length ? `orders?id=in.(${rowIds.join(',')})&select=id,sku,is_done` : `orders?order_no=eq.${encodeURIComponent(o.no)}&select=id,sku,is_done`)) || []; } catch (e) {}
    try { trkEvents = (await sbFetch('GET', trkRows.length ? `order_events?order_id=in.(${trkRows.map(r => r.id).join(',')})&select=at,kind,text,actor,sku&order=at.desc&limit=300` : `order_events?order_no=eq.${encodeURIComponent(o.no)}&select=at,kind,text,actor,sku&order=at.desc&limit=300`)) || []; } catch (e) {}
    o.trk = trkRows.map(r => ({ row: r.id + 2, sku: r.sku, done: !!r.is_done }));
    o.trkEvents = trkEvents.map(e => ({ at: e.at, text: e.text + (e.sku ? ' · ' + e.sku : ''), who: e.actor || '', src: 'Tracker', kind: e.kind }));
    return { success: true, order: o };
  }
  const d = await shopGQL(st, `query($id: ID!) { order(id: $id) { ${SHOP_ORDER_FIELDS}
    events(first: 100, sortKey: CREATED_AT, reverse: true) { edges { node { id message createdAt ... on BasicEvent { attributeToUser attributeToApp appTitle } } } }
    fulfillmentOrders(first: 10) { edges { node { id status lineItems(first: 50) { edges { node { id remainingQuantity lineItem { id } } } } } } } } }`, { id });
  if (!d.order) return { success: false, error: 'Order not found on Shopify.' };
  const o = shopSlimOrder(d.order, st);
  o.events = d.order.events.edges.map(e => e.node).map(ev => ({ at: ev.createdAt, text: String(ev.message || '').replace(/<[^>]+>/g, ''), who: ev.appTitle || '', src: 'Shopify' }));
  o.fulfillmentOrders = d.order.fulfillmentOrders.edges.map(e => e.node).filter(f => ['OPEN', 'IN_PROGRESS', 'SCHEDULED', 'ON_HOLD'].indexOf(f.status) !== -1)
    .map(f => ({ id: f.id, lines: f.lineItems.edges.map(x => x.node).filter(l => l.remainingQuantity > 0).map(l => ({ id: l.id, lineItemId: l.lineItem.id, left: l.remainingQuantity })) }));
  // tracker side: lines + events
  let trkRows = [], trkEvents = [];
  try { trkRows = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(o.no)}&select=id,sku,is_done,master,tailor,fabric_status,machine_emb,hand_emb,mach_emb_person,hand_emb_person,remarks,cleanup_at`)) || []; } catch (e) {}
  try { trkEvents = (await sbFetch('GET', `order_events?order_no=eq.${encodeURIComponent(o.no)}&select=at,kind,text,actor,sku&order=at.desc&limit=300`)) || []; } catch (e) {}
  o.trk = trkRows.map(r => ({ row: r.id + 2, sku: r.sku, done: !!r.is_done }));
  o.trkEvents = trkEvents.map(e => ({ at: e.at, text: e.text + (e.sku ? ' · ' + e.sku : ''), who: e.actor || '', src: 'Tracker', kind: e.kind }));
  return { success: true, order: o };
}
// Fulfil on Shopify (all remaining items, or only the given line item ids) + mark the tracker lines done.
async function shopFulfil(st, orderId, lineItemIds, tracking, notify) {
  const d = await shopGQL(st, `query($id: ID!) { order(id: $id) { name fulfillmentOrders(first: 10) { edges { node { id status lineItems(first: 50) { edges { node { id remainingQuantity lineItem { id } } } } } } } } }`, { id: orderId });
  if (!d.order) throw new Error('Order not found on Shopify.');
  const want = lineItemIds && lineItemIds.length ? new Set(lineItemIds) : null;
  const groups = d.order.fulfillmentOrders.edges.map(e => e.node).filter(f => ['OPEN', 'IN_PROGRESS', 'SCHEDULED'].indexOf(f.status) !== -1).map(f => ({
    fulfillmentOrderId: f.id,
    fulfillmentOrderLineItems: f.lineItems.edges.map(x => x.node).filter(l => l.remainingQuantity > 0 && (!want || want.has(l.lineItem.id))).map(l => ({ id: l.id, quantity: l.remainingQuantity }))
  })).filter(g => g.fulfillmentOrderLineItems.length);
  if (!groups.length) return { already: true, name: d.order.name };
  const f = { lineItemsByFulfillmentOrder: groups, notifyCustomer: notify !== false };
  if (tracking && (tracking.number || tracking.url)) f.trackingInfo = { number: tracking.number || undefined, company: tracking.company || undefined, url: tracking.url || undefined };
  const r = await shopGQL(st, `mutation($f: FulfillmentV2Input!) { fulfillmentCreateV2(fulfillment: $f) { fulfillment { id status } userErrors { field message } } }`, { f });
  const ue = r.fulfillmentCreateV2.userErrors;
  if (ue && ue.length) throw new Error(ue.map(u => u.message).join('; '));
  shopBust(st.key);
  return { fulfilled: true, name: d.order.name };
}
async function doShopFulfil(params) {
  const st = shopStore((params.store || '').toString()); if (!st) return { success: false, error: 'Shopify is not configured.' };
  const id = (params.id || '').toString(); if (!id) return { success: false, error: 'Missing order id.' };
  const who = (params.authenticatedName || params.role || 'fulfillment').toString();
  if (isDsh(st)) {
    let raw; try { raw = await dshFetch('GET', '/api/orders/' + encodeURIComponent(id)); } catch (e) { return { success: false, error: e.message }; }
    const o = dshSlim(raw, st), want = Array.isArray(params.lineItemIds) && params.lineItemIds.length ? new Set(params.lineItemIds) : null;
    const items = o.items.filter(i => i.left > 0 && (!want || want.has(i.id))).map(i => ({ itemId: i.id, quantity: i.left }));
    if (!items.length) return { success: true, already: true };
    const t = params.tracking || {};
    try { await dshFetch('POST', '/api/orders/' + encodeURIComponent(id) + '/fulfillments', { items, carrier: t.company || undefined, trackingNumber: t.number || undefined, trackingUrl: t.url || undefined, notifyCustomer: params.notify !== false && params.notify !== 'false' }, null, false, who); }
    catch (e) { return { success: false, error: 'Dousideh refused: ' + e.message }; }
    shopBust(st.key);
    // the tracker rows Dousideh sent for these items → Done
    const ids = new Set(items.map(i => i.itemId));
    const rows = o.trkRows.filter(r => ids.has(r.itemId)).map(r => Number(r.row) - 2).filter(n => n > 0);
    try {
      const recs = rows.length ? ((await sbFetch('GET', `orders?id=in.(${rows.join(',')})&is_done=eq.false&select=id,sku,order_no`)) || []) : [];
      for (const rec of recs) { await sbUpdate('orders', rec.id, { is_done: true, done_at: new Date().toISOString() }); logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'done', 'Fulfilled in ' + st.name + ' by ' + who + ' — marked Done', who); }
      if (typeof qcStockHook === 'function') recs.forEach(rec => qcStockHook(rec.id, { source: 'Fulfilled in ' + st.name + ' → Done', actor: who }));   // Release 131: Done → hook (a Hekayeeh order is not Aeon Abaya → excluded)
    } catch (e) {}
    return { success: true };
  }
  let r;
  try { r = await shopFulfil(st, id, Array.isArray(params.lineItemIds) ? params.lineItemIds : null, params.tracking || null, params.notify !== false && params.notify !== 'false'); }
  catch (e) { return { success: false, error: 'Shopify refused: ' + e.message }; }
  const no = String(r.name || '').replace(/^#/, '');
  // tracker lines of this order -> Done (all of them, or the SKUs that were fulfilled)
  try {
    const skus = Array.isArray(params.skus) ? params.skus.filter(Boolean) : [];
    let q = `orders?order_no=eq.${encodeURIComponent(no)}&is_done=eq.false&select=id,sku`;
    if (skus.length) q += `&sku=in.(${skus.map(s => '"' + String(s).replace(/"/g, '') + '"').join(',')})`;
    const rows = (await sbFetch('GET', q)) || [];
    for (const row of rows) {
      await sbUpdate('orders', row.id, { is_done: true, done_at: new Date().toISOString() });
      logOrderEvent({ orderId: row.id, orderNo: no, sku: row.sku }, 'done', 'Fulfilled on Shopify by ' + who + ' — marked Done', who);
      if (typeof qcStockHook === 'function') qcStockHook(row.id, { source: 'Fulfilled on Shopify → Done', actor: who });   // Release 131: Done → +1 (the fulfilment already took it off: lands at 0)
    }
  } catch (e) {}
  logOrderEvent({ orderNo: no }, 'done', r.already ? 'Already fulfilled on Shopify' : 'Order fulfilled on Shopify (' + st.name + ') by ' + who, who);
  return { success: true, already: !!r.already };
}
// Tracker side finished the whole order -> fulfil it on Shopify (best effort, never blocks).
async function shopifyMaybeFulfill(orderNo, who) {
  try {
    if (!SHOP_STORES.length || !orderNo) return;
    const open = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(orderNo)}&is_done=eq.false&select=id&limit=1`);
    if (open && open.length) return; // other lines still in production
    const f = await shopFindByNo(orderNo);
    if (!f || f.order.cancelledAt || f.order.ful === 'FULFILLED') return;
    const r = await shopFulfil(f.store, f.order.id, null, null, true);
    if (r.fulfilled) logOrderEvent({ orderNo: String(orderNo) }, 'done', 'All lines done in the tracker → fulfilled on Shopify (' + f.store.name + ')', who || 'tracker');
  } catch (e) { console.error('shopifyMaybeFulfill:', e.message); }
}
// Comment: kept in the tracker timeline and appended to the order's tracker log on Shopify (Shopify has no API to add timeline comments).
async function doShopComment(params) {
  const no = (params.no || '').toString().replace(/^#/, ''), text = (params.text || '').toString().trim().slice(0, 500);
  if (!no || !text) return { success: false, error: 'Nothing to post.' };
  const who = (params.authenticatedName || params.role || '').toString();
  logOrderEvent({ orderNo: no }, 'comment', text, who);
  pushShopifyUpdate(no, `Comment (${who}): ${text}`);
  return { success: true };
}
// Release 87: "View email" — the email the shop sent the customer (order confirmation, shipped…), read from Dousideh.
async function doShopEmail(params) {
  const st = shopStore((params.store || '').toString()); if (!st) return { success: false, error: 'Shopify is not configured.' };
  const id = (params.id || '').toString(), ref = (params.ref || '').toString();
  if (!id || !/^[0-9a-f]{24}$/i.test(ref)) return { success: false, error: 'Missing email.' };
  if (!isDsh(st) || !DSH_SECRET) return { success: false, error: 'Emails can be opened for ' + DSH.name + ' orders only.' };
  try {
    const j = await dshFetch('GET', '/api/orders/' + encodeURIComponent(id) + '/emails/' + ref);
    const m = (j && j.email) || {};
    return { success: true, email: { to: m.to || '', subject: m.subject || '', html: String(m.html || ''), sentAt: m.sentAt || null, rebuilt: !!m.rebuilt } };
  } catch (e) { return { success: false, error: /update-98/.test(e.message) ? DSH.name + ' needs its update-100 or newer to show emails' : e.message }; }
}
async function doShopNote(params) {
  const st = shopStore((params.store || '').toString()); if (!st) return { success: false, error: 'Shopify is not configured.' };
  const id = (params.id || '').toString(), note = (params.note || '').toString().slice(0, 2000);
  if (isDsh(st)) {
    if (!DSH_SECRET) return { success: false, error: 'Edit the note for ' + st.name + ' orders in Dousideh.' };
    try { await dshFetch('POST', '/api/orders/' + encodeURIComponent(id) + '/note', { note }, null, false, (params.authenticatedName || params.role || '').toString()); }
    catch (e) { return { success: false, error: st.name + ' refused: ' + e.message }; }
    shopBust(st.key);
    return { success: true };
  }
  const r = await shopGQL(st, `mutation($input: OrderInput!) { orderUpdate(input: $input) { userErrors { message } } }`, { input: { id, metafields: [{ namespace: 'production_tracker', key: 'customer_note', type: 'multi_line_text_field', value: note || ' ' }] } });
  const ue = r.orderUpdate.userErrors; if (ue && ue.length) return { success: false, error: ue.map(u => u.message).join('; ') };
  shopBust(st.key);
  return { success: true };
}
async function doShopTags(params) {
  const st = shopStore((params.store || '').toString()); if (!st) return { success: false, error: 'Shopify is not configured.' };
  const id = (params.id || '').toString(), tags = (Array.isArray(params.tags) ? params.tags : String(params.tags || '').split(',')).map(t => t.trim()).filter(Boolean);
  if (isDsh(st)) {
    if (!DSH_SECRET) return { success: false, error: 'Edit tags for ' + st.name + ' orders in Dousideh.' };
    try { await dshFetch('POST', '/api/orders/' + encodeURIComponent(id) + '/tags', { tags }, null, false, (params.authenticatedName || params.role || '').toString()); }
    catch (e) { return { success: false, error: st.name + ' refused: ' + e.message }; }
    shopBust(st.key);
    return { success: true };
  }
  const r = await shopGQL(st, `mutation($input: OrderInput!) { orderUpdate(input: $input) { userErrors { message } } }`, { input: { id, tags } });
  const ue = r.orderUpdate.userErrors; if (ue && ue.length) return { success: false, error: ue.map(u => u.message).join('; ') };
  shopBust(st.key);
  return { success: true };
}
// ---- Webhooks (orders/create, orders/updated, orders/cancelled, fulfillments/*) ----
const SHOP_WH_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || '';
app.post('/shopify/webhook', async (req, res) => {
  try {
    const hmac = req.get('X-Shopify-Hmac-Sha256') || '', topic = req.get('X-Shopify-Topic') || '', dom = req.get('X-Shopify-Shop-Domain') || '';
    if (!SHOP_WH_SECRET) { console.warn('Shopify webhook received but SHOPIFY_WEBHOOK_SECRET is not set — ignored.'); return res.status(401).end(); }
    const digest = crypto.createHmac('sha256', SHOP_WH_SECRET).update(req.rawBody || Buffer.alloc(0)).digest('base64');
    if (digest.length !== hmac.length || !crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmac))) return res.status(401).end();
    res.status(200).end();
    const st = SHOP_STORES.find(s => s.domain === dom) || SHOP_STORES.find(s => !isDsh(s)); if (!st) return;
    const body = req.body || {};
    const no = String(body.name || body.order_number || (body.order_id ? '' : '')).replace(/^#/, '');
    const prev = (SHOP_CACHE[st.key] && SHOP_CACHE[st.key].orders.find(o => o.no === no)) || null;
    shopBust(st.key);
    if (!no) return;
    if (topic === 'orders/cancelled') { logOrderEvent({ orderNo: no }, 'shopify', 'Order cancelled on Shopify' + (body.cancel_reason ? ' — ' + body.cancel_reason : ''), 'Shopify'); notifyRoles(['admin', 'fulfillment'], 'Order cancelled', 'Shopify order #' + no + ' was cancelled.'); }
    else if (topic === 'orders/create') { logOrderEvent({ orderNo: no }, 'shopify', 'New order on Shopify (' + st.name + ') — ' + (body.line_items || []).length + ' line(s)', 'Shopify'); }
    else if (topic === 'orders/updated') {
      if (prev && (body.note || '') !== (prev.shopNote || '')) logOrderEvent({ orderNo: no }, 'shopify', 'Note changed on Shopify: ' + (body.note || '(cleared)'), 'Shopify');
      if (prev && String(body.tags || '') !== prev.tags.join(', ')) logOrderEvent({ orderNo: no }, 'shopify', 'Tags changed on Shopify: ' + (body.tags || '(none)'), 'Shopify');
      if (prev && body.fulfillment_status === 'fulfilled' && prev.ful !== 'FULFILLED') logOrderEvent({ orderNo: no }, 'shopify', 'Marked fulfilled on Shopify', 'Shopify');
    }
  } catch (e) { console.error('shopify webhook:', e.message); try { res.status(200).end(); } catch (_) {} }
});

app.get('/health', (req, res) => res.json({ ok: true }));
// The service worker asks here what to show when a (payload-less) push arrives. Only a device's own hash can read its messages.
app.get('/push/inbox', async (req, res) => {
  try {
    const h = (req.query.h || '').toString();
    if (!/^[0-9a-f]{64}$/.test(h)) return res.json({ msgs: [] });
    const rows = await sbFetch('GET', `push_subs?ehash=eq.${h}&select=id,pending&limit=1`);
    const r = rows && rows[0];
    if (!r) return res.json({ msgs: [] });
    let msgs = []; try { msgs = JSON.parse(r.pending || '[]'); } catch (e) {}
    if (msgs.length) await sbFetch('PATCH', `push_subs?id=eq.${r.id}`, { pending: '[]' }, { Prefer: 'return=minimal' });
    res.json({ msgs });
  } catch (e) { res.json({ msgs: [] }); }
});

// Accept both GET (query string) and POST (JSON body) — merged the same
// way Apps Script's e.parameter + postData used to be, so you can switch
// the frontend to POST without breaking anything mid-migration.
app.all('/api', async (req, res) => {
  const params = Object.assign({}, req.query, req.body || {});
  const action = params.action;

  try {
    if (action === 'login') {
      return res.json(await doLoginAction(params));
    }
    if (action === 'logout') {
      if (params.token) revokedTokens.add(params.token);
      return res.json({ success: true });
    }
    if (action === 'getRoster') {
      // Just names, needed to populate the login screen before anyone is
      // logged in — no session required, nothing sensitive returned.
      return res.json(await doGetRoster());
    }
    if (action === 'atelierListTailors') {
      // Names for the tailor sign-in grid — no session yet, nothing sensitive.
      return res.json(await doAtelierListTailors());
    }
    if (action === 'atelierTailorLogin') {
      return res.json(await doAtelierTailorLogin(params));
    }
    if (action === 'inventorySkuImage') {
      // Release 128 (Automation #31): Inventory app server-to-server, shared-secret header only (see doInventorySkuImage)
      return res.json(await doInventorySkuImage(req, params));
    }

    // API key auth — for external tools/integrations (Claude, scripts,
    // other apps), as an alternative to the browser's password/session
    // login. Grants full admin-level access, so the key must be treated
    // as a secret exactly like any of the role passwords.
    const apiKey = (req.headers['x-api-key'] || params.apiKey || '').toString();
    let role;
    let authenticatedName = '';
    if (API_KEY && apiKey && apiKey === API_KEY) {
      role = 'admin';
    } else {
      // Every other action requires a valid session from a successful
      // password login. The role (and, for individually-logged-in staff,
      // their real name) used for permission/ownership checks comes from
      // the session set at login time, never from whatever the browser
      // sends, so a client can't just claim to be someone else.
      const session = getSession(params.token);
      if (!session) {
        return res.json({ success: false, error: 'Session expired. Please log in again.' });
      }
      role = session.role;
      authenticatedName = session.name || '';
    }

    const permissionError = checkPermission(action, role);
    const result = permissionError || (await routeAction(action, Object.assign({}, params, { role, authenticatedName })));
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(200).json({ success: false, error: err.toString() });
  }
});

function checkPermission(action, role) {
  if (!action) return { success: false, error: 'Missing action.' };
  if (!role) return { success: false, error: 'Missing role — please log in again.' };
  if (action === 'pushInfo' || action === 'pushSubscribe' || action === 'pushUnsubscribe') return null;
  if (action === 'getOrders' || action === 'getFabricInventory' || action === 'skuFabrics' || action === 'rmdStock' || action === 'rmdWhere' || action === 'getSamples' || action === 'getSkuImages' || action === 'getSkuImage' || action === 'getSampleRefImage') return role === 'driver' ? { success: false, error: 'Not allowed.' } : null;
  // Release 129 (Automation #32): getSampleRefImage = same gate as getSamples / getSkuImages (every role but driver); setSampleRefImage = designer (list) + admin
  if (role === 'admin') return null;
  // Release 139 (Automation #53): Admin decides fabric / ready-made / embroidery — Fulfillment is refused even when it calls the action directly.
  if (role === 'fulfillment' && ['updateFabric', 'updateFabricDetails', 'setSkuFabric', 'skuLineSet', 'skuLineRemove', 'skuConfirm', 'updateMachEmb', 'updateHandEmb', 'setEmbPerson'].indexOf(action) !== -1) {
    return { success: false, adminOnly: true, error: "Only Admin decides fabric, ready-made and embroidery. Fulfillment can choose the master and tailor for an alteration, or send a ready-made piece to QC." };
  }
  // Release 141 (Automation #55): Fulfillment reads order notes (orderNotesList) but cannot add or delete them. Shopify comments / notes unchanged.
  if (role === 'fulfillment' && (action === 'orderNoteAdd' || action === 'orderNoteDelete')) {
    return { success: false, adminOnly: true, notesReadOnly: true, error: 'Only Admin and Inventory can add or delete order notes. Fulfillment can read them.' };
  }

  const allowed = ROLE_PERMISSIONS[role];
  if (!allowed) return { success: false, error: 'Unknown role: ' + role };
  if (allowed.indexOf(action) === -1) {
    return { success: false, error: 'Role "' + role + '" is not permitted to perform "' + action + '".' };
  }
  return null;
}

// ============================================================
// ORDER TIMELINE — a permanent, local history of every step an order goes
// through (added, fabric, cutting, tailoring, QC, embroidery, done...).
// Stored in the Supabase table `order_events` (see order_events.sql).
// Logging is best-effort: it can never block or break the action itself.
// ============================================================
function actorOf(params) {
  return ((params && (params.authenticatedName || params.role)) || '').toString();
}

// Fire-and-forget insert. `line` = { orderId?, orderNo, sku }.
function logOrderEvent(line, kind, text, actor) {
  if (!line || (!line.orderId && !line.orderNo)) return;
  const at = new Date().toISOString();
  sbFetch('POST', 'order_events', {
    order_id: line.orderId || null,
    order_no: line.orderNo || null,
    sku: line.sku || null,
    kind, text: String(text || ''), actor: actor || null,
    at
  }, { Prefer: 'return=minimal' }).catch(e => console.error('order_events insert failed:', e.message));
  // the same step on the shop's order timeline (row = the line, so the shop knows which piece)
  pushDousideh({ orderNo: line.orderNo || null, sku: line.sku || null, row: line.orderId != null ? line.orderId + 2 : null,
                 kind, text: String(text || ''), actor: actor || null, at });
}

// For handlers that only know order_no + sku (Atelier jobs): resolve the row id.
async function logLineEvent(orderNo, sku, kind, text, actor) {
  try {
    if (!orderNo) return;
    let id = null;
    if (sku) {
      const r = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(orderNo)}&sku=eq.${encodeURIComponent(sku)}&select=id&limit=1`);
      id = r && r[0] ? r[0].id : null;
    }
    logOrderEvent({ orderId: id, orderNo, sku }, kind, text, actor);
  } catch (e) { console.error('logLineEvent failed:', e.message); }
}

const EMB_WORD = { mach: 'Machine embroidery', hand: 'Hand embroidery' };
// Release 109: " (took 1h 5m)" from the working time carried along after Done (AREC / MREC / BACK / GREEN |doneStamp|totalMs)
function embTookText(value) { const ms = parseEmbValue(value).totalMs; return ms ? ' (took ' + fmtWorkedMs(ms) + ')' : ''; }
function describeEmbValue(kindWord, value, params) {
  const code = (value || '').split('|')[0];
  if (value === 'CLEAR') return ['embroidery', `${kindWord} — reset`];
  if (code === 'NEED') return ['embroidery', `${kindWord} — marked as needed`];
  if (code === 'SKIP') return ['embroidery', `${kindWord} — skipped (not needed)`];
  if (code === 'RED') {
    const bits = [];
    if (params.person) bits.push('to ' + params.person);
    if (params.metersSent) bits.push(params.metersSent + 'm sent');
    return ['embroidery', `${kindWord} — sent out${bits.length ? ' (' + bits.join(', ') + ')' : ''}`];
  }
  if (code === 'GREEN') {
    return ['embroidery', `${kindWord} — received back${params.metersReceived ? ' (' + params.metersReceived + 'm)' : ''}`];
  }
  return ['embroidery', `${kindWord} — ${value}`];
}

// Turns a successful action into a human-readable timeline entry.
// Returns [kind, text] or null when the action is not a status change.
function describeAction(action, p, result) {
  const kindWord = (p.kind === 'hand' ? EMB_WORD.hand : EMB_WORD.mach);
  switch (action) {
    case 'updateFabric':
      if (p.value === 'Not Available') return ['fabric', `Fabric: Not Available (${p.source}, ${p.purchaseStatus})`];
      return ['fabric', `Fabric: ${p.value}`];
    case 'updateFabricDetails': {
      const bits = [p.fabricName, p.fabricColor, p.meters ? p.meters + ' m' : ''].filter(Boolean).join(', ');
      return ['fabric', bits ? `Fabric details set: ${bits}` : 'Fabric details cleared'];
    }
    case 'updateMachEmb': return describeEmbValue(EMB_WORD.mach, p.value, p);
    case 'updateHandEmb': return describeEmbValue(EMB_WORD.hand, p.value, p);
    case 'sendOrderEmb': return ['embroidery', result.fromMaster ? `Machine embroidery — master ${result.master || ''} handed it to ${result.person} (cutting time stopped)` : `Machine embroidery — tailor${result.tailor ? ' ' + result.tailor : ''} handed it to ${result.person}`];
    case 'setEmbPerson': return ['embroidery', result.person ? `Machine embroidery — admin chose ${result.person}` : 'Machine embroidery — person cleared'];
    case 'embReady': return ['embroidery', 'Hand embroidery — cutting done, ready for hand embroidery (Akil)' + (result.totalMs ? ` · master cutting time stopped (${Math.max(1, Math.round(result.totalMs / 60000))} min)` : '')];
    case 'embAssignWorker': return ['embroidery', `Hand embroidery — assigned to ${result.person}`];
    case 'embAdminReceive': return ['embroidery', `Machine embroidery — admin received it back from ${result.person || 'Abdullah'}${embTookText(result.value)}`];
    case 'embMasterReceive': return ['embroidery', `${result.kind === 'mach' ? 'Machine' : 'Hand'} embroidery — master received the item${result.person ? ' from ' + result.person : ''}${embTookText(result.value)}`];
    // Release 121 (Automation #19): the receiver (master / tailor / admin) confirmed the piece is physically back although the embroidery desk never
    // updated the tracker. Samples log themselves (params.row is a sample row, not an order row) - see doEmbConfirmReceivedBack.
    case 'embConfirmReceivedBack': return (result.already || result.sample) ? null : ['embroidery', embReceivedBackText(result.kind, result.by)];
    // Release 114: the (corrected) person is named on every machine-desk step; embFixText adds "name corrected from X to Y" only when it changed
    case 'embReceive': return result.already ? null : ['embroidery', `${kindWord}${p.kind === 'mach' && result.person ? ' (' + result.person + ')' : ''} — received at the embroidery desk${embFixText(result)}`];
    case 'embStart': return result.already ? null : ['embroidery', `${kindWord}${result.person ? ' (' + result.person + ')' : ''} — work started${embFixText(result)}`];
    case 'embPause': return ['embroidery', `${kindWord}${result.person ? ' (' + result.person + ')' : ''} — paused (${p.reason})${embFixText(result)}`];
    case 'embResume': return result.already ? null : ['embroidery', `${kindWord}${result.person ? ' (' + result.person + ')' : ''} — resumed${embFixText(result)}`];
    case 'embFinish': return ['embroidery', `${kindWord}${result.person ? ' (' + result.person + ')' : ''} — finished${result.backTo ? ' — back with ' + result.backTo : result.readyFor ? ' — ready for ' + result.readyFor : ''}${embFixText(result)}`];
    case 'embReturn': return ['embroidery', `${kindWord}${p.kind === 'mach' && result.person ? ' (' + result.person + ')' : ''} — returned, needs to be picked up again${embFixText(result)}`];
    case 'masterStart': return result.already ? null : ['cutting', `Cutting started — Master ${result.master || ''}`];
    case 'masterPause': return ['cutting', result.sentToHand ? `Cutting paused — Master ${result.master || ''} sent it to hand embroidery (timer paused)` : `Cutting paused — Master ${result.master || ''} (${result.reason || 'no reason'})`];
    case 'masterResume': return result.already ? null : ['cutting', `Cutting resumed — Master ${result.master || ''}`];
    case 'masterFinish': return result.already ? null : ['cutting', `Cutting finished — Master ${result.master || ''}${result.totalMs ? ' (took ' + Math.max(1, Math.round(result.totalMs / 60000)) + ' min)' : ''}`];
    case 'masterReturn': return ['cutting', `Returned by master ${result.master || ''} — ${result.reason}; back to unassigned`];
    case 'updateMaster':
      return p.master ? ['cutting', `In cutting — assigned to Master: ${p.master}`] : ['cutting', 'Master unassigned'];
    case 'updateTailor': {
      const cj = (result && result.cancelledJobs) || [];   // Release 146 (Automation #65): Admin cancelled the blocking job in the same action
      const cx = cj.length ? ` — ${cj.map(j => `${j.tailor}'s job (${j.status === 'pending' ? 'waiting for QC' : 'in progress'})`).join(', ')} cancelled, no piece pay` : '';
      return p.tailor ? ['tailoring', `Assigned to Tailor: ${p.tailor}${cj.length ? ' (reassigned)' : ''}${cx}`] : ['tailoring', `Tailor unassigned${cx}`];
    }
    case 'markDone': return ['done', 'Marked Done — production complete'];
    case 'undoMarkDone': return ['reopened', 'Done status undone — order reopened'];
    case 'updateUrgent':
      return p.urgent === 'Yes' ? ['urgent', `Marked URGENT — produce by ${p.urgentDate}`] : ['urgent', 'Urgent flag removed'];
    case 'readyMadeApprove': return ['done', 'Ready-made approved — production complete'];
    case 'readyMadeReject': {
      const to = p.reason === 'tailor' ? `Tailor ${p.person}` : p.reason === 'master' ? `Master ${p.person}` : 'the fabric step';
      return ['rework', `Ready-made rejected — sent back to ${to}`];
    }
    default: return null;
  }
}

async function routeAction(action, params) {
  const result = await routeActionInner(action, params);
  try {
    if (result && result.success) {
      if (action === 'addOrder' && result.row) {
        const bits = [params.sku && ('SKU ' + params.sku), params.garmentType, params.orderType].filter(Boolean).join(' · ');
        logOrderEvent({ orderId: result.row - 2, orderNo: (params.orderNo || '').toString().trim(), sku: (params.sku || '').toString().trim() },
          'added', `Order added to production${bits ? ' (' + bits + ')' : ''}` + (params.urgent === 'Yes' ? ` — URGENT, produce by ${params.urgentDate}` : ''),
          actorOf(params));
      } else {
        const d = describeAction(action, params, result);
        const row = parseInt(params.row, 10);
        if (d && row >= 2) {
          sbFetch('GET', `orders?id=eq.${row - 2}&select=order_no,sku&limit=1`).then(r => {
            const rec = r && r[0];
            if (rec) logOrderEvent({ orderId: row - 2, orderNo: rec.order_no, sku: rec.sku }, d[0], d[1], actorOf(params));
          }).catch(e => console.error('order event lookup failed:', e.message));
        }
      }
    }
  } catch (e) { console.error('order event hook failed:', e.message); }
  return result;
}

async function routeActionInner(action, params) {
  switch (action) {
    case 'getOrders': return doGetOrders();
    case 'getFabricInventory': return doGetFabricInventory();
    case 'shopProducts': return params.role === 'admin' ? doShopProducts(params) : { success: false, error: 'Not allowed.' };
    case 'shopProductsAll': return params.role === 'admin' ? doShopProductsAll(params) : { success: false, error: 'Not allowed.' };   // Release 102: + draft / archived (FUSS Scan)
    case 'rmdStock': return doRmdStock(params);
    case 'skuFabrics': return doSkuFabrics(params);
    case 'rmdWhere': return doRmdWhere(params);
    case 'issuedReport': return params.role === 'admin' ? doIssuedReport(params) : { success: false, error: 'Not allowed.' };   // Release 103
    case 'sampleUpload': return params.role === 'admin' ? doSampleUpload(params) : { success: false, error: 'Not allowed.' };   // Release 101 (FUSS Scan, via the register's API key)
    case 'sampleGet': return params.role === 'admin' ? doSampleGet(params) : { success: false, error: 'Not allowed.' };
    case 'sampleSetQty': return params.role === 'admin' ? doSampleSetQty(params) : { success: false, error: 'Not allowed.' };
    case 'getOrder': return doGetOrder(params);
    case 'getOrderByOrderNo': return doGetOrderByOrderNo(params);
    case 'getOrderTimeline': return doGetOrderTimeline(params);
    case 'orderNotesList': return doOrderNotesList(params);   // Release 111
    case 'orderNoteAdd': return doOrderNoteAdd(params);       // Release 111
    case 'orderNoteDelete': return doOrderNoteDelete(params); // Release 117
    case 'dousidehPing': return { success: true, sendsBack: DOUSIDEH_ENABLED };
    case 'dousidehOrderEvents': return doDousidehOrderEvents(params);
    case 'addOrder': return r139AddOrder(params);   // Release 139 (Automation #53): = doAddOrder; for Fulfillment the order type also sets the embroidery columns here
    case 'updateFabric': return doUpdateFabric(params);
    case 'updateFabricDetails': return doUpdateFabricDetails(params);
    case 'updateMachEmb': return doUpdateMachEmb(params);
    case 'updateHandEmb': return doUpdateHandEmb(params);
    case 'sendOrderEmb': return doSendOrderEmb(params);
    case 'setEmbPerson': return doSetEmbPerson(params);
    case 'embReady': return doEmbReady(params);
    case 'embAssignWorker': return doEmbAssignWorker(params);
    case 'embAdminReceive': return doEmbAdminReceive(params);
    case 'embMasterReceive': return doEmbMasterReceive(params);
    case 'embConfirmReceivedBack': return doEmbConfirmReceivedBack(params);   // Release 121
    case 'embReceiveBatch': return doEmbReceiveBatch(params);
    case 'embBatch': return doEmbBatch(params);
    case 'abdBatches': return { success: true, batches: (await cfgGet('abd_batches')) || {} };
    case 'embUndoFinish': return doEmbUndoFinish(params);
    case 'fabricStockList': return doFabricStockList(params);
    case 'fpx': return doFpx(params);   // Automation #71: Purchasing section → Fabric Register resource=fp
    case 'setSkuFabric': return doSetSkuFabric(params);
    case 'skuLineSet': case 'skuLineRemove': case 'skuConfirm': return doSkuLineEdit(action, params);   // Release 104
    case 'embExtraFabric': return doEmbExtraFabric(params);
    case 'driverList': return doDriverList(params);
    case 'driverPickup': return doDriverPickup(params);
    case 'driverAssign': return doDriverAssign(params);
    case 'driverAlerts': return doDriverAlerts(params);
    case 'listAllStaff': return doListAllStaff(params);
    case 'shopList': return doShopList(params);
    case 'shopOrder': return doShopOrder(params);
    case 'shopFulfil': return doShopFulfil(params);
    case 'shopComment': return doShopComment(params);
    case 'shopNote': return doShopNote(params);
    case 'shopTags': return doShopTags(params);
    case 'shopEmail': return doShopEmail(params);
    case 'staffReveal': return doStaffReveal(params);
    case 'setNotifyAll': return doSetNotifyAll(params);
    case 'setNotifyOne': return doSetNotifyOne(params);
    case 'pushInfo': return doPushInfo(params);
    case 'pushSubscribe': return doPushSubscribe(params);
    case 'pushUnsubscribe': return doPushUnsubscribe(params);
    case 'pushTest': return doPushTest(params);
    case 'handPartsList': return doHandPartsList(params);
    case 'handSplit': return doHandSplit(params);
    case 'handPartAdd': return doHandPartAdd(params);
    case 'handPartReassign': return doHandPartReassign(params);
    case 'handPartRemove': return doHandPartRemove(params);
    case 'handPartStart': case 'handPartPause': case 'handPartResume': case 'handPartFinish': return doHandPartAct(action, params);
    case 'embReceive': return doEmbReceive(params);
    case 'embStart': return doEmbStart(params);
    case 'embPause': return doEmbPause(params);
    case 'embResume': return doEmbResume(params);
    case 'embFinish': return doEmbFinish(params);
    case 'embReturn': return doEmbReturn(params);
    case 'updateMaster': return r140FulAssign(params, doUpdateMaster);   // Release 140 (Automation #54): Fulfillment only on a ready-made alteration line
    case 'masterStart': return doMasterStart(params);
    case 'masterPause': return doMasterPause(params);
    case 'masterResume': return doMasterResume(params);
    case 'masterFinish': return doMasterFinish(params);
    case 'masterReturn': return r140FulAssign(params, doMasterReturn);   // Release 140: unassigns the master — same rule for Fulfillment
    case 'updateTailor': return r140FulAssign(params, r146UpdateTailor);   // Release 140 · Release 146 (Automation #65): = doUpdateTailor unless Admin confirmed cancelling the blocking job
    case 'tailorReassignCheck': return r146ReassignCheck(params);   // Release 146: read-only, Admin only (in no role's permission list)
    case 'markDone': return doMarkDone(params);
    case 'readyMadeList': return doReadyMadeList();
    case 'readyMadeFindByCode': return doReadyMadeFindByCode(params);
    case 'readyMadeApprove': return doReadyMadeApprove(params);
    case 'readyMadeReject': return doReadyMadeReject(params);
    case 'undoMarkDone': return doUndoMarkDone(params);
    case 'deleteOrder': return doDeleteOrder(params);
    case 'updateUrgent': return doUpdateUrgent(params);
    case 'getSamples': return doGetSamples();
    case 'addSample': return doAddSample(params);
    case 'getSampleRefImage': return doGetSampleRefImage(params);   // Release 129 (Automation #32)
    case 'setSampleRefImage': return doSetSampleRefImage(params);   // Release 129 (Automation #32)
    case 'assignSampleTailor': return doAssignSampleTailor(params);
    case 'assignSampleMaster': return doAssignSampleMaster(params);
    case 'sendSampleEmb': return doSendSampleEmb(params);
    case 'receiveSampleEmb': return doReceiveSampleEmb(params);
    case 'markSampleDone': return doMarkSampleDone(params);
    case 'undoSampleDone': return doUndoSampleDone(params);
    case 'deleteSample': return doDeleteSample(params);
    case 'listStaff': return doListStaff(params);
    case 'addStaff': return doAddStaff(params);
    case 'removeStaff': return doRemoveStaff(params);
    case 'renameStaff': return doRenameStaff(params);
    case 'setStaffPassword': return doSetStaffPassword(params);
    case 'setDisplayName': return doSetDisplayName(params);
    case 'reorderStaff': return doReorderStaff(params);

    // Aeon Workstation — tailor floor
    case 'dataCleanup': return doDataCleanup(params);
    case 'undoCleanup': return doUndoCleanup(params);
    case 'startSamplePattern': return doStartSamplePattern(params);
    case 'samplePmPause': return doSamplePmPause(params);
    case 'samplePmResume': return doSamplePmResume(params);
    case 'samplePmFinish': return doSamplePmFinish(params);
    case 'getSkuImages': return doGetSkuImages(params);
    case 'getSkuImage': return doGetSkuImage(params);
    case 'atelierMyOrders': return doAtelierMyOrders(params);
    case 'atelierStartJob': return doAtelierStartJob(params);
    case 'atelierPauseJob': return doAtelierPauseJob(params);
    case 'atelierResumeJob': return doAtelierResumeJob(params);
    case 'atelierFinishJob': return doAtelierFinishJob(params);
    case 'atelierReturnJob': return doAtelierReturnJob(params);
    case 'atelierMechanicCall': return doAtelierMechanicCall(params);
    case 'atelierMyToday': return doAtelierMyToday(params);
    case 'atelierMyHistory': return doAtelierMyHistory(params);
    case 'atelierMyEarnings': return doAtelierMyEarnings(params);
    case 'atelierGetWorkingTimeConfig': return doAtelierGetWorkingTimeConfig();
    // Aeon Workstation — supervisor / admin
    case 'atelierApprovalsList': return doAtelierApprovalsList();
    case 'atelierApproveJob': return doAtelierApproveJob(params);
    case 'atelierRejectJob': return doAtelierRejectJob(params);
    case 'updateOrderDetails': return doUpdateOrderDetails(params);
    case 'atelierSendToEmbroidery': return doAtelierSendToEmbroidery(params);
    case 'atelierAdminJob': return doAtelierAdminJob(params);
    case 'atelierRevertJob': return doAtelierRevertJob(params);
    case 'atelierTeamToday': return doAtelierTeamToday();
    case 'atelierLiveJobs': return doAtelierLiveJobs();
    case 'atelierRecentApproved': return doAtelierRecentApproved(params);
    case 'atelierTimeReport': return doAtelierTimeReport(params);
    case 'atelierStandardsList': return doAtelierStandardsList();
    case 'atelierMechanicCallsList': return doAtelierMechanicCallsList();
    case 'atelierMechanicResolve': return doAtelierMechanicResolve(params);
    case 'atelierPayrollReport': return doAtelierPayrollReport();
    case 'atelierPiecePay': return doAtelierPiecePay(params);
    case 'atelierFindPendingByCode': return doAtelierFindPendingByCode(params);
    case 'atelierJobsForLine': return doAtelierJobsForLine(params);
    case 'atelierCancelJob': return doAtelierCancelJob(params);
    // Aeon Workstation — admin only (not in any role's permission list above,
    // so only the admin bypass in checkPermission() can reach these)
    case 'atelierSetStandard': return doAtelierSetStandard(params);
    case 'atelierUseFastStandard': return doAtelierUseFastStandard(params);
    case 'atelierSetTypeDefault': return doAtelierSetTypeDefault(params);
    case 'atelierGetSettings': return doAtelierGetSettings();
    case 'atelierSetSettings': return doAtelierSetSettings(params);
    case 'atelierSetPin': return doAtelierSetPin(params);
    case 'atelierListPins': return doAtelierListPins();
    // Release 116: daily QC report (Automation #10) — admin only, same bypass as the settings actions above
    case 'qcReportGetSettings': return doQcReportGetSettings();
    case 'qcReportSetSettings': return doQcReportSetSettings(params);
    case 'qcReportPreview': return doQcReportPreview(params);
    case 'qcReportRunNow': return doQcReportRunNow(params);
    // Release 131 (Automation #35): Factory stock from QC — admin only, same bypass as the settings actions above
    case 'qcStockGetSettings': return doQcStockGetSettings();
    case 'qcStockSetSettings': return doQcStockSetSettings(params);
    case 'qcStockRetry': return doQcStockRetry(params);
    // Release 132 (Automation #37): fabric requests -> inventory app (master + tailor in ROLE_PERMISSIONS; admin bypasses; the requester is always the session)
    case 'fabricRequestSheet': return doFabricRequestSheet(params);
    case 'fabricSearch': return doFabricSearch(params);
    case 'fabricRequestCreate': return doFabricRequestCreate(params);
    case 'fabricRequestMine': return doFabricRequestMine(params);
    case 'fabricRequestCancel': return doFabricRequestCancel(params);
    // Release 136 (Automation #48): sample requests -> inventory app (master + tailor in ROLE_PERMISSIONS; admin bypasses; sampleReqAll is admin only, checked again inside)
    case 'sampleReqLinks': return doSampleReqLinks(params);
    case 'sampleReqCreate': return doSampleReqCreate(params);
    case 'sampleReqMine': return doSampleReqMine(params);
    case 'sampleReqCancel': return doSampleReqCancel(params);
    case 'sampleReqAll': return doSampleReqAll(params);
    default: return { success: false, error: 'Unknown action: ' + action };
  }
}

function parseRow(params) {
  const row = parseInt(params.row, 10);
  return (!isNaN(row) && row >= 2) ? row : null;
}

// ============================================================
// ORDERS — reconstructs the exact same 34-column array shape the
// frontend's parseOrders() already expects.
// ============================================================
function buildOrderRowArray(rec, inQC, workMs, pausedReason, noteCount) {
  const row = new Array(46).fill('');
  if (!rec) return row;

  row[0] = rec.sr_no || '';
  row[1] = rec.order_no || '';
  row[2] = rec.sku || '';
  row[3] = rec.fabric_status || '';
  row[4] = rec.master || '';
  row[5] = rec.master_assigned_at || '';
  row[6] = rec.machine_emb || '';
  row[7] = rec.fabric_name || '';
  row[8] = rec.hand_emb || '';
  row[9] = rec.fabric_made_in || '';

  // Tailor is written directly by name (columns 10/11), the same way
  // `master` is above — NOT by position in the active-tailor roster.
  // The old scheme placed rec.tailor_assigned_at into row[10 + idx],
  // where idx was the tailor's index in the currently-active tailor
  // list. That's unsafe: the frontend decoded it back using its own
  // separately-cached TAILORS array, and the two orderings only stay
  // in sync until someone adds/removes/reorders a tailor in Admin >
  // Staff. The instant they diverge, every order's tailor decodes to
  // whichever name happens to now sit at that same slot — which is
  // exactly the "everything shows the same tailor" bug this replaces.
  row[10] = rec.tailor || '';
  row[11] = rec.tailor_assigned_at || '';
  row[12] = rec.rework_note || '';
  // Whether the tailor has already finished this line and it's sitting
  // in QC awaiting supervisor approval (an atelier_jobs row with status
  // 'pending' for this order_no+sku). Lets the main order dashboard show
  // "QC" as its own stage instead of still lumping it in with "With tailor".
  // inQC is the pending atelier job id (number) when in QC, so the admin
  // Edit Order modal can revert it; any truthy value still means "in QC".
  row[13] = inQC ? String(inQC === true ? 'QC' : inQC) : '';
  row[14] = rec.mach_emb_person || '';
  row[15] = rec.hand_emb_person || '';
  // Total tailor working time on this line, in seconds (all finished attempts).
  row[16] = workMs ? String(Math.round(workMs / 1000)) : '';
  // The tailor has this line open in the Atelier app but the timer is paused.
  // pausedReason is the pause reason text, or true when no reason was stored.
  // Lets Admin/Fulfillment see "Paused" instead of just "With tailor".
  row[17] = pausedReason ? 'Paused' : '';
  row[18] = (pausedReason && pausedReason !== true) ? String(pausedReason) : '';

  row[21] = rec.remarks || '';
  row[22] = rec.is_done ? 'Done' : '';
  row[23] = rec.notes || '';
  row[24] = rec.chest || '';
  row[25] = rec.sleeve || '';
  row[26] = rec.shoulder || '';
  row[27] = rec.armfit || '';
  row[28] = rec.length || '';
  row[29] = rec.size || '';
  row[30] = rec.urgent ? 'Yes' : '';
  row[31] = rec.urgent_due_date || '';
  row[32] = rec.created_at || '';
  row[33] = rec.done_at || '';
  row[34] = rec.garment_type || '';
  row[35] = rec.mach_emb_fabric || '';
  row[36] = (rec.mach_emb_meters_sent != null) ? String(rec.mach_emb_meters_sent) : '';
  row[37] = (rec.mach_emb_meters_received != null) ? String(rec.mach_emb_meters_received) : '';
  row[38] = rec.order_type || '';
  row[39] = rec.fabric_source || '';
  row[40] = rec.fabric_purchase_status || '';
  row[41] = rec.master_work || '';
  row[42] = rec.cleanup_at || '';
  row[43] = rec.cleanup_by || '';
  row[44] = rec.cleanup_note || '';
  // Release 111: how many notes the line has (order_events kind 'note'). '' = not computed on
  // this call (single-order refreshes), so the browser keeps the count it already has.
  row[45] = (noteCount == null) ? '' : String(noteCount);
  return row;
}


// ---- Fabric inventory: reads stock + SKU fabric needs from the Fabric & SKU Register (read-only) ----
// Set FABRIC_REGISTER_URL on Render, e.g. https://yourdomain.com/fab/api.php
let _fabInvCache = { at: 0, data: null };
let _fabRegRaw = null;
// === R142 FABRIC PARTS START
// Release 142 (Automation #56): EVERY fabric-type part of a SKU sheet (main + every secondary fabric, lining, piping, interfacing, pleats), in sheet
// order, INCLUDING parts not linked to a stock item (linked:false, stock:null) and parts FUSS marked "no barcode" (noBarcode:true). The tracker's
// Orders screen uses it to show "Partial" (amber) instead of a green "Available" when any part is short, at 0, not linked or has no barcode.
// skus[] (main + secondary only, linked only) is left exactly as it was for every older caller. Buttons / elastic / embroidery thread are not fabric.
// alts only on a line that is short (stock < need or 0) - the same "ok" rule as the page (fabAltLine) - to keep the payload small.
const R142_PART_COMPONENTS = ['fabric', 'lining', 'piping', 'interfacing', 'pleats'];
const R142_PART_LABEL = { lining: 'Lining', piping: 'Piping', interfacing: 'Interfacing', pleats: 'Pleats' };
function r142Parts(s, stock, altsOf) {
  const missRaw = String(s.fabric_missing || '').split(',').map(x => x.trim()).filter(Boolean);
  let fi = 0;
  return (s.materials || []).filter(m => R142_PART_COMPONENTS.indexOf(m.component) !== -1).map(m => {
    const isFab = m.component === 'fabric', first = isFab && fi++ === 0;
    const key = isFab ? (first ? 'main' : 'secondary') : m.component;
    const f = m.fabric_id ? stock[m.fabric_id] : null;
    const need = Number(m.quantity) || 0, st = f ? (Number(f.stock) || 0) : null;
    return { part: isFab ? (first ? 'Main fabric' : 'Secondary fabric') : R142_PART_LABEL[m.component], key, linked: !!f, noBarcode: missRaw.indexOf(key) !== -1,
      id: f ? Number(f.id) : null, code: f ? (f.code || '') : '', name: f ? (f.name || m.material || '') : (m.material || ''), color: f ? (f.color_name || m.color_name || '') : (m.color_name || ''),
      need, stock: st, unit: (f && f.unit) || m.unit || 'm', alts: f && !(st >= need && st > 0) ? altsOf(f) : [] };
  });
}
// === R142 FABRIC PARTS END
async function doGetFabricInventory() {
  const base = (process.env.FABRIC_REGISTER_URL || 'https://hakayah.com/fab/api.php').trim();
  if (!base) return { success: true, configured: false, skus: {} };
  if (_fabInvCache.data && Date.now() - _fabInvCache.at < 60000) return _fabInvCache.data;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
    const r = await fetch(base + (base.includes('?') ? '&' : '?') + 'resource=all', { signal: ctl.signal, headers: fabRegKeyHeaders() });
    clearTimeout(t);
    const j = await r.json();
    const stock = {};
    (j.fabrics || []).forEach(f => { stock[f.id] = f; });
    // Release 88: alternative fabrics (Fabric & SKU register update 38: fabrics.parent_id). Items the tracker made for
    // extra embroidered fabric are never offered as alternatives.
    const isEmb = f => /^extra embroidered fabric back from abdullah/i.test(String(f.notes || '').trim());
    const altOut = f => ({ id: Number(f.id), code: f.code || '', name: f.name || '', color: f.color_name || '', stock: Number(f.stock) || 0, unit: f.unit || 'm', main: !f.parent_id });
    const altsOf = f => {
      const mainId = f.parent_id && stock[f.parent_id] ? Number(f.parent_id) : Number(f.id);
      return (j.fabrics || []).filter(x => !isEmb(x) && Number(x.id) !== Number(f.id) && (Number(x.id) === mainId || Number(x.parent_id) === mainId)).map(altOut);
    };
    const skus = {}, missing = {}, parts = {};   // Release 142 (Automation #56): parts = every fabric-type line (r142Parts)
    const MISS_LABEL = { main: 'Main fabric', secondary: 'Secondary fabric', lining: 'Lining', piping: 'Piping', pleats: 'Pleats' };
    (j.skus || []).forEach(s => {
      // Release 86: parts marked "no barcode" in FUSS (Fabric & SKU register update 37) - labels must not print
      const miss = String(s.fabric_missing || '').split(',').filter(Boolean).map(k => MISS_LABEL[k] || k);
      if (miss.length) missing[String(s.sku || '').toLowerCase().replace(/\s+/g, '')] = miss;
      // Release 90: a part marked "no barcode" (FUSS Pending) is not decided yet - do not show the old register line's stock for it
      const missRaw = String(s.fabric_missing || '').split(',').filter(Boolean);
      const lines = (s.materials || []).filter(m => m.component === 'fabric').filter((m, i) => !(i === 0 ? missRaw.includes('main') : missRaw.includes('secondary')))
        .filter(m => m.fabric_id && stock[m.fabric_id]).map(m => {
        const f = stock[m.fabric_id];
        return { id: Number(f.id), code: f.code || '', name: f.name || m.material || '', color: f.color_name || m.color_name || '', need: Number(m.quantity) || 0, stock: Number(f.stock) || 0, unit: f.unit || m.unit || 'm', alts: altsOf(f) };
      });
      skus[String(s.sku || '').toLowerCase().replace(/\s+/g, '')] = lines;
      parts[String(s.sku || '').toLowerCase().replace(/\s+/g, '')] = r142Parts(s, stock, altsOf);   // Release 142 (Automation #56)
    });
    const data = { success: true, configured: true, skus, missing, parts, fetchedAt: new Date().toISOString() };   // Release 142 (Automation #56): + parts
    _fabRegRaw = j;   // Release 97: kept for skuFabrics
    _fabInvCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { success: true, configured: true, error: 'Could not read the Fabric register: ' + e.message, skus: {} };
  }
}

// ---- Release 89: ACTIVE Shopify products for FUSS (via the Fabric & SKU register, API key only) ----
// products.json on the shop only lists products published to the Online Store channel; FUSS needs every
// product whose status is ACTIVE (drafts and archived left out). Admin REST, 250 per page, cached 10 min.
let _shopProdCache = { at: 0, data: null };
async function doShopProducts(params) {
  const store = SHOP_STORES.find(s => s.domain && s.token && !isDsh(s));
  if (!store) return { success: false, error: 'No Shopify store set on the tracker (SHOPIFY_STORE_DOMAIN / SHOPIFY_ADMIN_TOKEN or SHOPIFY_STORES).' };
  if (_shopProdCache.data && Date.now() - _shopProdCache.at < 600000 && !params.refresh) return _shopProdCache.data;
  const fields = 'id,handle,title,product_type,tags,body_html,images,variants,options,updated_at,published_at,status';
  let url = `https://${store.domain}/admin/api/${SHOPIFY_API_VERSION}/products.json?status=active&limit=250&fields=${fields}`;
  const out = [];
  for (let page = 0; url && page < 20; page++) {
    let r;
    for (let tries = 0; tries < 4; tries++) {
      r = await fetch(url, { headers: { 'X-Shopify-Access-Token': store.token, Accept: 'application/json' } });
      if (r.status !== 429) break;
      await new Promise(res => setTimeout(res, 2000 * (tries + 1)));
    }
    if (!r.ok) return { success: false, error: 'Shopify answered HTTP ' + r.status + (r.status === 403 ? ' (the admin token needs read_products)' : '') };
    const j = await r.json();
    (j.products || []).forEach(p => out.push({
      handle: p.handle, title: p.title, product_type: p.product_type || '', status: p.status,
      tags: String(p.tags || '').split(',').map(t => t.trim()).filter(Boolean),
      body_html: String(p.body_html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 700),
      updated_at: p.updated_at, published: !!p.published_at,
      images: (p.images || []).slice(0, 8).map(i => ({ src: i.src })),
      variants: (p.variants || []).map(v => ({ sku: v.sku || '', barcode: v.barcode || '', option1: v.option1, option2: v.option2, option3: v.option3, qty: Number(v.inventory_quantity) || 0, inv: v.inventory_item_id || null }))
    }));
    const link = r.headers.get('link') || '';
    const m = link.match(/<([^>]+)>;\s*rel="next"/);
    url = m ? m[1] : null;
  }
  const data = { success: true, store: store.name, count: out.length, products: out, fetchedAt: new Date().toISOString() };
  _shopProdCache = { at: Date.now(), data };
  return data;
}

// Release 102: ACTIVE + DRAFT + ARCHIVED products (with price and status) for FUSS Scan - the camera / typed SKU finds those too.
let _shopProdAllCache = { at: 0, data: null };
async function doShopProductsAll(params) {
  const store = SHOP_STORES.find(s => s.domain && s.token && !isDsh(s));
  if (!store) return { success: false, error: 'No Shopify store set on the tracker.' };
  if (_shopProdAllCache.data && Date.now() - _shopProdAllCache.at < 600000 && !params.refresh) return _shopProdAllCache.data;
  const fields = 'id,handle,title,product_type,tags,images,variants,updated_at,published_at,status';
  const out = [];
  for (const st of ['active', 'draft', 'archived']) {
    let url = `https://${store.domain}/admin/api/${SHOPIFY_API_VERSION}/products.json?status=${st}&limit=250&fields=${fields}`;
    for (let page = 0; url && page < 30; page++) {
      let r;
      for (let tries = 0; tries < 4; tries++) { r = await fetch(url, { headers: { 'X-Shopify-Access-Token': store.token, Accept: 'application/json' } }); if (r.status !== 429) break; await new Promise(res => setTimeout(res, 2000 * (tries + 1))); }
      if (!r.ok) return { success: false, error: 'Shopify answered HTTP ' + r.status };
      const j = await r.json();
      (j.products || []).forEach(p => out.push({
        handle: p.handle, title: p.title, product_type: p.product_type || '', status: p.status,
        tags: String(p.tags || '').split(',').map(t => t.trim()).filter(Boolean),
        updated_at: p.updated_at, published: !!p.published_at,
        images: (p.images || []).slice(0, 8).map(i => ({ src: i.src })),
        variants: (p.variants || []).map(v => ({ sku: v.sku || '', barcode: v.barcode || '', option1: v.option1, option2: v.option2, option3: v.option3, price: v.price, qty: Number(v.inventory_quantity) || 0 }))
      }));
      const m = (r.headers.get('link') || '').match(/<([^>]+)>;\s*rel="next"/); url = m ? m[1] : null;
    }
  }
  const data = { success: true, store: store.name, count: out.length, products: out, fetchedAt: new Date().toISOString() };
  _shopProdAllCache = { at: Date.now(), data };
  return data;
}

// Release 95: ready-made stock (RMD) per base SKU from the Shopify stock (all locations) of the ACTIVE products:
// { base SKU: [{ size, length, qty, sku }] } for variants with stock > 0. Uses the shopProducts list (cached 10 min).
const RMD_SIZE = /^(xxs|xs|s|m|l|xl|xxl|xxxl|s\s*\/?\s*m|l\s*\/?\s*xl|free(\s*size)?|one\s*size)$/i;
async function doRmdStock(params) {
  const d = await doShopProducts({ refresh: params && params.refresh });
  if (!d.success) return d;
  const map = {};
  (d.products || []).forEach(p => (p.variants || []).forEach(v => {
    if (!(v.qty > 0)) return;
    const opts = [v.option1, v.option2, v.option3].map(x => String(x == null ? '' : x).trim()).filter(Boolean);
    const size = opts.find(o => RMD_SIZE.test(o)) || '';
    const lenO = opts.find(o => /^\d{2}(\.\d+)?$/.test(o) && +o >= 40 && +o <= 70);
    const base = (String(v.sku || '').split(/[-_\s\/]+/)[0] || p.handle || '').toLowerCase();
    if (!base) return;
    (map[base] = map[base] || []).push({ size, length: lenO ? +lenO : null, qty: v.qty, sku: v.sku || '' });
  }));
  return { success: true, stock: map, fetchedAt: d.fetchedAt };
}

// Release 96: where the ready-made pieces of one base SKU are - Shopify stock per location (live, on click)
let _shopLocCache = { at: 0, map: null };
async function doRmdWhere(params) {
  const store = SHOP_STORES.find(s => s.domain && s.token && !isDsh(s));
  if (!store) return { success: false, error: 'No Shopify store set on the tracker.' };
  const base = String(params.sku || '').trim().split(/[-_\s\/]+/)[0].toLowerCase(); if (!base) return { success: false, error: 'No SKU.' };
  const d = await doShopProducts({}); if (!d.success) return d;
  const vars = [];
  (d.products || []).forEach(p => (p.variants || []).forEach(v => {
    if ((String(v.sku || '').split(/[-_\s\/]+/)[0] || p.handle || '').toLowerCase() !== base || !v.inv) return;
    const opts = [v.option1, v.option2, v.option3].map(x => String(x == null ? '' : x).trim()).filter(Boolean);
    const lenO = opts.find(o => /^\d{2}(\.\d+)?$/.test(o) && +o >= 40 && +o <= 70);
    vars.push({ inv: v.inv, sku: v.sku || '', size: opts.find(o => RMD_SIZE.test(o)) || '', length: lenO ? +lenO : null, title: p.title });
  }));
  if (!vars.length) return { success: true, sku: base, rows: [], note: 'No active Shopify product with this SKU.' };
  const get = async path => { const r = await fetch(`https://${store.domain}/admin/api/${SHOPIFY_API_VERSION}/${path}`, { headers: { 'X-Shopify-Access-Token': store.token, Accept: 'application/json' } });
    if (!r.ok) throw new Error('Shopify answered HTTP ' + r.status + (r.status === 403 ? ' - the admin token needs read_inventory and read_locations' : '')); return r.json(); };
  try {
    if (!_shopLocCache.map || Date.now() - _shopLocCache.at > 3600000) {
      const j = await get('locations.json'); const map = {}; (j.locations || []).forEach(l => { map[l.id] = { name: l.name, active: l.active !== false, city: l.city || '' }; });
      _shopLocCache = { at: Date.now(), map };
    }
    const byInv = {}; vars.forEach(v => { byInv[v.inv] = v; });
    const ids = Object.keys(byInv), rows = [];
    for (let i = 0; i < ids.length; i += 50) {
      const j = await get('inventory_levels.json?limit=250&inventory_item_ids=' + ids.slice(i, i + 50).join(','));
      (j.inventory_levels || []).forEach(l => { const v = byInv[l.inventory_item_id], loc = _shopLocCache.map[l.location_id] || { name: 'Location ' + l.location_id };
        if (v && Number(l.available) > 0) rows.push({ location: loc.name, city: loc.city || '', sku: v.sku, size: v.size, length: v.length, qty: Number(l.available), title: v.title }); });
    }
    rows.sort((a, b) => a.location.localeCompare(b.location) || String(a.size).localeCompare(String(b.size)) || (a.length || 0) - (b.length || 0));
    return { success: true, sku: base, rows, at: new Date().toISOString() };
  } catch (e) { return { success: false, error: e.message }; }
}

// Release 101: SAMPLES from FUSS Scan. A garment photographed in the shop is uploaded to Shopify as a DRAFT product
// "Sample-<SKU>" (variant SKU sample-<sku>, barcode SAMPLE-<SKU>, price 0, stock tracked). Again for the same SKU = photo added,
// quantity +1. The label's QR code (SAMPLE-<SKU>) opens it in FUSS to change the quantity.
// Needs the admin token scopes write_products, write_inventory (+ read_locations).
function sampleStore() { return SHOP_STORES.find(s => s.domain && s.token && !isDsh(s)); }
async function shopReq(store, method, path, body) {
  for (let tries = 0; tries < 4; tries++) {
    const r = await fetch(`https://${store.domain}/admin/api/${SHOPIFY_API_VERSION}/${path}`, { method, headers: { 'X-Shopify-Access-Token': store.token, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429) { await new Promise(res => setTimeout(res, 1500 * (tries + 1))); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = j && j.errors ? (typeof j.errors === 'string' ? j.errors : JSON.stringify(j.errors)) : 'HTTP ' + r.status;
      throw new Error('Shopify: ' + msg + (r.status === 403 ? ' (the admin token needs write_products and write_inventory)' : ''));
    }
    return j;
  }
  throw new Error('Shopify is busy - try again in a minute.');
}
function sampleCodes(raw) {
  let s = String(raw || '').trim().replace(/^sample[-_\s]*/i, '');
  const base = (s.split(/[-_\s\/]+/)[0] || s).trim();
  if (!base) return null;
  return { base, sku: 'sample-' + base.toLowerCase(), barcode: 'SAMPLE-' + base.toUpperCase(), title: 'Sample-' + base };
}
async function sampleFind(store, c) {
  const q = `{ productVariants(first: 5, query: "sku:'${c.sku}' OR barcode:'${c.barcode}'") { edges { node { id sku barcode inventoryQuantity inventoryItem { id } product { id title handle status featuredImage { url } } } } } }`;
  const j = await shopReq(store, 'POST', 'graphql.json', { query: q });
  if (j.errors) throw new Error('Shopify: ' + JSON.stringify(j.errors).slice(0, 200));
  const n = ((((j.data || {}).productVariants || {}).edges) || []).map(e => e.node).find(v => String(v.sku || '').toLowerCase() === c.sku || String(v.barcode || '').toUpperCase() === c.barcode);
  if (!n) return null;
  const num = gid => Number(String(gid).split('/').pop());
  return { variantId: num(n.id), inventoryItemId: num(n.inventoryItem.id), productId: num(n.product.id), title: n.product.title, status: n.product.status, image: n.product.featuredImage ? n.product.featuredImage.url : '', qty: Number(n.inventoryQuantity) || 0 };
}
let _sampleLoc = null;
async function sampleLocation(store) {
  if (process.env.SAMPLE_LOCATION_ID) return Number(process.env.SAMPLE_LOCATION_ID);
  if (_sampleLoc) return _sampleLoc;
  try { const s = await shopReq(store, 'GET', 'shop.json'); if (s.shop && s.shop.primary_location_id) return (_sampleLoc = Number(s.shop.primary_location_id)); } catch (e) {}
  const j = await shopReq(store, 'GET', 'locations.json'); const l = (j.locations || []).find(x => x.active !== false);
  if (!l) throw new Error('No active Shopify location for the sample stock.');
  return (_sampleLoc = Number(l.id));
}
async function doSampleUpload(params) {
  const store = sampleStore(); if (!store) return { success: false, error: 'No Shopify store set on the tracker.' };
  const c = sampleCodes(params.sku); if (!c) return { success: false, error: 'No SKU.' };
  const img = String(params.image || '').replace(/^data:image\/\w+;base64,/, '');
  if (img.length < 1000) return { success: false, error: 'No photo was sent.' };
  try {
    const loc = await sampleLocation(store), filename = c.sku + '-' + Date.now() + '.jpg';
    let f = await sampleFind(store, c), created = false;
    if (f) {
      await shopReq(store, 'POST', `products/${f.productId}/images.json`, { image: { attachment: img, filename } });
      await shopReq(store, 'POST', 'inventory_levels/adjust.json', { location_id: loc, inventory_item_id: f.inventoryItemId, available_adjustment: 1 }).catch(async () => {
        await shopReq(store, 'POST', 'inventory_levels/connect.json', { location_id: loc, inventory_item_id: f.inventoryItemId });
        await shopReq(store, 'POST', 'inventory_levels/set.json', { location_id: loc, inventory_item_id: f.inventoryItemId, available: 1 });
      });
    } else {
      const title = String(params.title || '').slice(0, 200);
      const p = (await shopReq(store, 'POST', 'products.json', { product: {
        title: c.title, status: 'draft', product_type: String(params.productType || '').slice(0, 100), vendor: 'Aeon Abaya',
        body_html: 'Sample of SKU ' + c.base + (title ? ' – ' + title : '') + '. Photographed in the shop with FUSS' + (params.by ? ' by ' + String(params.by).slice(0, 60) : '') + '.',
        tags: 'sample, sample-' + c.base.toLowerCase(),
        variants: [{ sku: c.sku, barcode: c.barcode, price: '0.00', inventory_management: 'shopify', inventory_policy: 'deny', requires_shipping: true }],
        images: [{ attachment: img, filename }] } })).product;
      created = true;
      f = { productId: p.id, variantId: p.variants[0].id, inventoryItemId: p.variants[0].inventory_item_id, title: p.title, status: p.status };
      await shopReq(store, 'POST', 'inventory_levels/set.json', { location_id: loc, inventory_item_id: f.inventoryItemId, available: 1 });
    }
    const now = await sampleFind(store, c).catch(() => null);
    return { success: true, created, sku: c.sku, barcode: c.barcode, title: (now || f).title, qty: now ? now.qty : (created ? 1 : null), productId: f.productId,
             adminUrl: `https://${store.domain}/admin/products/${f.productId}` };
  } catch (e) { return { success: false, error: e.message }; }
}
async function doSampleGet(params) {
  const store = sampleStore(); if (!store) return { success: false, error: 'No Shopify store set on the tracker.' };
  const c = sampleCodes(params.code || params.sku); if (!c) return { success: false, error: 'No code.' };
  try {
    const f = await sampleFind(store, c);
    if (!f) return { success: true, found: false, sku: c.sku, barcode: c.barcode };
    const loc = await sampleLocation(store);
    const lv = await shopReq(store, 'GET', `inventory_levels.json?inventory_item_ids=${f.inventoryItemId}&location_ids=${loc}`);
    const here = ((lv.inventory_levels || [])[0] || {}).available;
    return { success: true, found: true, sku: c.sku, barcode: c.barcode, title: f.title, status: f.status, image: f.image, qty: f.qty, qtyHere: here == null ? null : Number(here),
             productId: f.productId, adminUrl: `https://${store.domain}/admin/products/${f.productId}` };
  } catch (e) { return { success: false, error: e.message }; }
}
async function doSampleSetQty(params) {
  const store = sampleStore(); if (!store) return { success: false, error: 'No Shopify store set on the tracker.' };
  const c = sampleCodes(params.code || params.sku); if (!c) return { success: false, error: 'No code.' };
  const qty = Math.round(Number(params.qty)); if (!(qty >= 0) || qty > 100000) return { success: false, error: 'Type a quantity of 0 or more.' };
  try {
    const f = await sampleFind(store, c); if (!f) return { success: false, error: 'Sample ' + c.sku + ' is not in Shopify.' };
    const loc = await sampleLocation(store);
    await shopReq(store, 'POST', 'inventory_levels/set.json', { location_id: loc, inventory_item_id: f.inventoryItemId, available: qty }).catch(async (e) => {
      await shopReq(store, 'POST', 'inventory_levels/connect.json', { location_id: loc, inventory_item_id: f.inventoryItemId });
      await shopReq(store, 'POST', 'inventory_levels/set.json', { location_id: loc, inventory_item_id: f.inventoryItemId, available: qty });
    });
    return { success: true, sku: c.sku, qtyHere: qty };
  } catch (e) { return { success: false, error: e.message }; }
}

// Release 103: Reports → Issued. Every fabric issue to a master between two dates:
//  - tracker: orders given to a master (master_assigned_at) with order no., SKU, the fabric typed on the order and its metres
//  - Fabric & SKU register / FUSS: the SKU sheet (main / secondary / lining / piping / pleats, stock code + QR no. + metres per piece)
//  - Fabric & SKU register: the stock actually taken out for that order (fabric history "use", register update 52)
// Release 118 (Automation #13): every row carries the order's fabric status (orders.fabric_status, see issuedStatusOf), and
// Ready Made orders are included by ORDER date (created_at) - they never get a master (doUpdateFabric clears it), so they
// never showed here before. Register "uses" matched to a Ready Made order stay with it instead of becoming a stock-only row.
// Release 120 (Automation #15): the status is the line's FULL current stage (Remake / With tailor / Done …, issuedStatusOf) and is
// never blank; a register movement that names its order only in the note ("(orders 123, 124)", "order 123", "#123") still gets
// its order no. and finds its tracker order (issuedOrderNosOf); a leading # on either side no longer breaks the matching.
async function doIssuedReport(params) {
  const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const from = ok(params.from) ? params.from : new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), to = ok(params.to) ? params.to : new Date().toISOString().slice(0, 10);
  if (to < from) return { success: false, error: 'The "to" date is before the "from" date.' };
  const a = new Date(from + 'T00:00:00+03:00').toISOString(), b = new Date(new Date(to + 'T00:00:00+03:00').getTime() + 864e5).toISOString();   // Kuwait days
  const sel = 'id,order_no,sku,master,master_assigned_at,fabric_name,fabric_made_in,garment_type,size,length,is_done,tailor,fabric_status,fabric_source,created_at,machine_emb,hand_emb,rework_note,remarks,cleanup_at';   // Release 118: + fabric_status, fabric_source, created_at · Release 120: + machine_emb, hand_emb, rework_note, remarks, cleanup_at (full status)
  const orders = (await sbFetch('GET', `orders?master=not.is.null&master_assigned_at=gte.${encodeURIComponent(a)}&master_assigned_at=lt.${encodeURIComponent(b)}&select=${sel}&order=master_assigned_at.asc&limit=10000`)) || [];
  // Release 118: Ready Made orders by order date - same Kuwait-day bounds as master_assigned_at above
  const rmIn = encodeURIComponent('(' + FABRIC_STATUSES.filter(isReadyMadeStatus).map(v => '"' + v + '"').join(',') + ')');
  const rmOrders = (await sbFetch('GET', `orders?fabric_status=in.${rmIn}&created_at=gte.${encodeURIComponent(a)}&created_at=lt.${encodeURIComponent(b)}&select=${sel}&order=created_at.asc&limit=10000`)) || [];
  let reg = null, uses = [], regError = '';
  try { await doGetFabricInventory(); reg = _fabRegRaw; } catch (e) { regError = 'Fabric & SKU register: ' + e.message; }
  try { const j = await fabRegCall('GET', { resource: 'history', action: 'uses', from, to }); uses = j.uses || []; }
  catch (e) { regError = (regError ? regError + ' · ' : '') + 'Stock taken out could not be read (' + e.message + ' – needs register update 52)'; }
  const fab = {}; ((reg && reg.fabrics) || []).forEach(f => { fab[f.id] = f; });
  // Release 110: every QR code a part can be cut from = the main stock item + its linked alternatives (fabrics.parent_id,
  // Release 88). Built once per report (main id -> family members) so each sheet line is a lookup, not a scan of the register.
  const isEmb = f => /^extra embroidered fabric back from abdullah/i.test(String(f.notes || '').trim());
  const mainIdOf = f => (f.parent_id && fab[f.parent_id] ? Number(f.parent_id) : Number(f.id));
  const family = {}; ((reg && reg.fabrics) || []).forEach(f => { if (isEmb(f)) return; const k = mainIdOf(f); (family[k] = family[k] || []).push(f); });
  const qrOut = f => ({ id: Number(f.id), code: f.code || '', name: ((f.name || '') + ' ' + (f.color_name || '')).trim(), stock: f.stock === undefined || f.stock === null ? null : (Number(f.stock) || 0), unit: f.unit || 'm', isMain: !f.parent_id });
  const qrsOf = f => {
    const list = (family[mainIdOf(f)] || []).filter(x => Number(x.id) !== Number(f.id));
    return [f].concat(list).map(qrOut).sort((x, y) => (y.isMain - x.isMain) || (x.id - y.id));   // main first, then by QR no.
  };
  const norm = x => String(x || '').trim().toLowerCase().replace(/\s+/g, '');
  const skuOf = {}; ((reg && reg.skus) || []).forEach(sk => { skuOf[norm(sk.sku)] = sk; });
  const PART = { fabric: 'Main', lining: 'Lining', piping: 'Piping', pleats: 'Pleats', interfacing: 'Interfacing' };
  const sheet = sku => {
    const k = norm(sku), sk = skuOf[k] || skuOf[k.split(/[-_\/]+/)[0]]; if (!sk) return { status: '', lines: [] };
    let nFab = 0;
    const lines = (sk.materials || []).filter(m => PART[m.component]).map(m => {
      const f = m.fabric_id ? fab[m.fabric_id] : null, part = m.component === 'fabric' ? (nFab++ ? 'Secondary' : 'Main') : PART[m.component];
      return { part, name: ((f ? f.name : m.material) + ' ' + (f ? f.color_name || '' : m.color_name || '')).trim(), code: f ? (f.code || '') : '', qr: f ? Number(f.id) : null, metres: Number(m.quantity) || 0, unit: m.unit || 'm',
        qrs: f ? qrsOf(f) : [] };   // Release 110: main + alternatives (the part's own QR is always in the list)
    });
    return { status: sk.fabric_status || '', lines };
  };
  // Release 120: a movement's order numbers = its recorded order no., else the ones named in its note (issuedOrderNosOf). Leading # and
  // spaces are ignored on both sides (register "#1001" = tracker "1001"). A note naming several orders is filed under the first one that
  // is a tracker row in these dates (so one movement is never counted under two rows), else under its first number.
  const rawNo = v => String(v || '').trim().replace(/^#\s*/, ''), cleanNo = v => norm(v).replace(/^#/, '');
  const inRange = new Set(orders.concat(rmOrders).map(o => cleanNo(o.order_no)));
  uses.forEach(u => { const no = rawNo(u.orderNo); u._nos = no ? [no] : issuedOrderNosOf(u.note); });
  const byOrder = {}; uses.forEach(u => { const k = cleanNo(u._nos.find(n => inRange.has(cleanNo(n))) || u._nos[0]); if (k) (byOrder[k] = byOrder[k] || []).push(u); });
  const usedFor = (o) => { const k = cleanNo(o.order_no), list = byOrder[k] || []; const base = norm(o.sku).split(/[-_\/]+/)[0];
    const mine = list.filter(u => !u.sku || norm(u.sku).split(/[-_\/]+/)[0] === base); mine.forEach(u => { u._used = true; }); return mine; };
  const fx = v => { const m = String(v || '').match(/^C:(.*)\|M:(.*)$/); return m ? { colour: m[1], metres: m[2] } : { colour: '', metres: '' }; };
  // Release 120: lines waiting in QC = a pending atelier_jobs row for the order no. + SKU. One small query (order_no, sku of pending jobs
  // only - never the whole atelier history); if it fails the report still succeeds and those lines show their non-QC stage.
  const qcKey = (no, sku) => cleanNo(no) + '|' + norm(sku);
  const inQc = new Set();
  try { ((await sbFetch('GET', 'atelier_jobs?status=eq.pending&select=order_no,sku&limit=5000')) || []).forEach(j => inQc.add(qcKey(j.order_no, j.sku))); } catch (e) { }
  const statusOf = o => issuedStatusOf(o, !!o && inQc.has(qcKey(o.order_no, o.sku)));   // Release 120: full status, never blank
  // === R118 ISSUED ROWS START
  // Release 118: one builder for both kinds of tracker row - "at" is master_assigned_at for a master issue, created_at (order date) for a Ready Made order
  const rowOf = (o, at) => {
    const sh = sheet(o.sku), t = fx(o.fabric_made_in), st = usedFor(o);
    const main = sh.lines.find(l => l.part === 'Main');
    return { at, master: o.master || '', orderNo: o.order_no || '', sku: o.sku || '', garment: o.garment_type || '', size: o.size || '', length: o.length || '',
      status: statusOf(o),   // Release 118 · Release 120: full stage (Remake · With tailor (Ahmed), Done · Ready Made - Stock …)
      trackerFabric: [o.fabric_name, t.colour].filter(Boolean).join(' '), trackerMetres: t.metres ? Number(t.metres) || t.metres : '',
      fussStatus: sh.status, sheet: sh.lines, plannedMain: main ? main.metres : '', plannedTotal: Math.round(sh.lines.filter(l => l.unit === 'm' && l.part !== 'Interfacing').reduce((x, l) => x + l.metres, 0) * 100) / 100,
      stock: st.map(u => ({ at: u.at, code: u.code, qr: u.fabricId, name: (u.name + ' ' + (u.colour || '')).trim(), qty: u.qty, unit: u.unit })),
      stockMetres: Math.round(st.reduce((x, u) => x + (u.unit === 'm' ? u.qty : 0), 0) * 100) / 100, done: !!o.is_done };
  };
  const rows = orders.map(o => rowOf(o, o.master_assigned_at));
  // Release 118: Ready Made orders (by order date) - never twice (an order that somehow also has a master in the range stays a master row), blank orders skipped
  const seenId = new Set(orders.map(o => o.id));
  rmOrders.forEach(o => { if (seenId.has(o.id) || isBlankOrder_(o)) return; seenId.add(o.id); rows.push(rowOf(o, o.created_at)); });
  // === R118 ISSUED ROWS END
  // stock taken out in the period for orders that were given to a master before it (or not in the tracker)
  const rest = uses.filter(u => !u._used);
  if (rest.length) {
    // Release 120: the lookup list also carries the order numbers named only in a movement's note (# stripped, so "#1001" finds "1001")
    const nos = [...new Set(rest.flatMap(u => u._nos.map(rawNo)).filter(Boolean))].slice(0, 300);
    let other = [];
    if (nos.length) try { other = (await sbFetch('GET', `orders?order_no=in.(${nos.map(n => '"' + n.replace(/"/g, '') + '"').join(',')})&select=${sel}&limit=2000`)) || []; } catch (e) { }
    const oBy = {}; other.forEach(o => { const k = cleanNo(o.order_no); (oBy[k] = oBy[k] || []).push(o); });
    rest.forEach(u => {
      // Release 120: the first of the movement's order numbers that is in the tracker wins (recorded order no., else the note's numbers in order);
      // all of them are shown in the row's order no. ("1001, 1002"), and a row is kept even when none resolves - never dropped.
      const base = norm(u.sku).split(/[-_\/]+/)[0];
      let o = null;
      for (const n of u._nos) { const cands = oBy[cleanNo(n)] || []; if (!cands.length) continue; o = cands.find(x => !u.sku || norm(x.sku).split(/[-_\/]+/)[0] === base) || cands[0]; break; }
      const sh = sheet(u.sku || (o && o.sku) || ''), main = sh.lines.find(l => l.part === 'Main');
      rows.push({ at: u.at, master: o ? (o.master || '') : '', orderNo: u._nos.map(rawNo).join(', ') || (o && o.order_no) || '', sku: u.sku || (o && o.sku) || '', garment: o ? o.garment_type || '' : '', size: o ? o.size || '' : '', length: o ? o.length || '' : '',
        status: statusOf(o),   // Release 118 · Release 120: "Stock taken out — no tracker order" when the movement matched no tracker order (never blank)
        trackerFabric: o ? [o.fabric_name, fx(o.fabric_made_in).colour].filter(Boolean).join(' ') : '', trackerMetres: o ? (fx(o.fabric_made_in).metres || '') : '',
        fussStatus: sh.status, sheet: sh.lines, plannedMain: main ? main.metres : '', plannedTotal: Math.round(sh.lines.filter(l => l.unit === 'm' && l.part !== 'Interfacing').reduce((x, l) => x + l.metres, 0) * 100) / 100,
        stock: [{ at: u.at, code: u.code, qr: u.fabricId, name: (u.name + ' ' + (u.colour || '')).trim(), qty: u.qty, unit: u.unit }], stockMetres: u.unit === 'm' ? u.qty : 0, done: o ? !!o.is_done : false,
        stockOnly: true, assignedAt: o ? o.master_assigned_at : null });
    });
  }
  rows.sort((x, y) => String(x.at).localeCompare(String(y.at)));
  return { success: true, from, to, rows, regError };
}

// ---- Release 118 (Automation #13) / Release 120 (Automation #15): the order's status as shown on the Issued report / Excel (pure) ----
// === R118 STATUS START
// Release 118: orders.fabric_status verbatim ("Available", "Not Available", "Ready Made - Stock", "Ready Made - Found in Factory").
// A ready-made piece that went for alteration is "Available" with fabric_source "RM:Factory" / "RM:Stock" (doUpdateFabric) - its
// ready-made origin stays visible: "Available · Ready made (Factory)".
// Release 120: the FULL status, never blank - Zeeshan wants to see where every line is (remake, with a tailor, done …), not only
// its fabric status. Same ladder as ceoStage (CEO connector) and stageOf (frontend), top to bottom:
//   cleanup_at → "Removed (cleanup)" · is_done → "Done" (+ " · Ready Made - Stock" / " · Ready made (Factory)" when the piece was ready made)
//   Ready Made fabric_status → verbatim · pending QC job (inQc) → "In QC" · machine / hand embroidery active (same codes as ceoEmbRed)
//   → "Machine embroidery" / "Hand embroidery" · tailor → "With tailor (Ahmed)" · master → "With master (cutting)"
//   fabric_status "Not Available" / "Available" verbatim (+ the Release 118 origin tag) · no fabric_status → "Fabric not checked".
// A rework_note on a line that is not Done / Removed prefixes the stage: "Remake · …" when the note says Remake, else "Rework · …"
// (the note's own text, names and dates are NOT copied into the status). No tracker order at all (a stock movement the tracker does
// not know) → "Stock taken out — no tracker order". It is the line's state NOW (at export time), not when the fabric was issued.
const ISSUED_NO_ORDER_STATUS = 'Stock taken out — no tracker order';
const ISSUED_EMB_ACTIVE = /^(RED|NEED|RCVD|WORK|PAUSE|SENT|READY|TRANSIT)[|:]/;   // = ceoEmbRed (kept identical; tests/automation15 checks)
function issuedStatusOf(o, inQc) {
  if (!o) return ISSUED_NO_ORDER_STATUS;
  if (o.cleanup_at) return 'Removed (cleanup)';
  const st = String(o.fabric_status || '').trim(), m = String(o.fabric_source || '').trim().match(/^RM:(Factory|Stock)$/i), isRM = /^Ready Made/i.test(st);
  const origin = isRM ? st : (m ? 'Ready made (' + (m[1].toLowerCase() === 'factory' ? 'Factory' : 'Stock') + ')' : '');
  if (o.is_done) return 'Done' + (origin ? ' · ' + origin : '');
  const tailor = String(o.tailor || '').trim();
  let stage;
  if (isRM) stage = st;
  else if (inQc) stage = 'In QC';
  else if (ISSUED_EMB_ACTIVE.test(o.machine_emb || '')) stage = 'Machine embroidery';
  else if (ISSUED_EMB_ACTIVE.test(o.hand_emb || '')) stage = 'Hand embroidery';
  else if (tailor) stage = 'With tailor (' + tailor + ')';
  else if (o.master) stage = 'With master (cutting)';
  else stage = (st || 'Fabric not checked') + (origin ? ' · ' + origin : '');
  const note = String(o.rework_note || '').trim();
  return note ? (/remake/i.test(note) ? 'Remake · ' : 'Rework · ') + stage : stage;
}
// === R118 STATUS END

// ---- Release 120 (Automation #15): order number(s) named in a register stock-movement note (pure, conservative) ----
// === R120 NOTE ORDER START
// Only explicit mentions count, in this order:
//   1. the register's own parenthesised list "(orders 123, 124)" / "(order 123)" (its emb_parse_note format) - when present, that is the answer;
//   2. else "order 12345", "order no. 12345", "orders 12, 13 and 14", "#12345" anywhere in the text (an "-ex" style suffix is kept).
// Bare numbers are NEVER order numbers: dates (12/05/2026), metres (3.5 m), fabric codes (CR-01) and "QR #12" stay what they are.
// A number glued to a letter, a slash, a decimal or a time ("order 1234m", "order 12/05", "order 3.5") is not taken either.
function issuedOrderNosOf(note) {
  const s = String(note || ''), out = [], NUM = '(\\d+(?:-[a-z]+\\d*)?)(?![\\w\\/]|\\.\\d|:\\d)';
  const add = v => { if (v && !out.includes(v)) out.push(v); };
  const one = new RegExp('^#?' + NUM + '$', 'i');
  const list = txt => { for (const w of String(txt).split(/\s*(?:,|;|&|\band\b)\s*/i)) { const m = w.trim().match(one); if (!m) break; add(m[1]); } };   // comma / and separated; stops at the first non-number
  const paren = /\((?:orders?|order\s*nos?\.?)\s*[:#]?\s*([^)]+)\)/gi;
  let m; while ((m = paren.exec(s))) list(m[1]);
  if (out.length) return out;
  const word = new RegExp('\\borders?\\s*(?:nos?\\.?|numbers?|nums?\\.?)?\\s*[:#]?\\s*#?' + NUM, 'gi'), more = new RegExp('^\\s*(?:,|;|&|and)\\s*#?' + NUM, 'i');
  while ((m = word.exec(s))) { add(m[1]); let mm; while ((mm = s.slice(word.lastIndex).match(more))) { add(mm[1]); word.lastIndex += mm[0].length; } }
  const hash = new RegExp('(?<!qr\\s{0,3})(?<![\\w#])#' + NUM, 'gi');   // "#1001" but not "QR #12" / "QR#12"
  while ((m = hash.exec(s))) add(m[1]);
  return out;
}
// === R120 NOTE ORDER END

// Release 97: every material on a SKU's sheet in the Fabric & SKU register, with the stock item's code / QR no. / fabric type
async function doSkuFabrics(params) {
  const inv = await doGetFabricInventory();
  if (!_fabRegRaw || inv.error) return { success: false, error: inv.error || 'Could not read the Fabric & SKU register.' };
  const j = _fabRegRaw, raw = String(params.sku || '').trim().toLowerCase().replace(/\s+/g, '');
  const find = k => (j.skus || []).find(s => String(s.sku || '').trim().toLowerCase().replace(/\s+/g, '') === k);
  const s = find(raw) || find(raw.split(/[-_\/]+/)[0]);
  if (!s) return { success: true, found: false, sku: params.sku };
  const stock = {}; (j.fabrics || []).forEach(f => { stock[f.id] = f; });
  const isEmb = f => /^extra embroidered fabric back from abdullah/i.test(String(f.notes || '').trim());
  const LABEL = { fabric: 'Fabric', lining: 'Lining', piping: 'Piping', interfacing: 'Interfacing', buttons: 'Buttons', elastic: 'Elastic', pleats: 'Pleats', hand: 'Hand embroidery', machine: 'Machine embroidery thread' };
  // Release 104: when FUSS left the SKU pending, show FUSS's pending choice (register update 53: skus/sheet) - that is what Confirm approves
  let mats = s.materials || [], fromDraft = false;
  if (s.fabric_status === 'pending' && s.fabric_draft) {
    try { const sh = await fabRegCall('GET', { resource: 'skus', action: 'sheet', sku: s.sku }); if (sh && sh.found && Array.isArray(sh.materials)) { mats = sh.materials; fromDraft = !!sh.fromDraft; } } catch (e) { /* older register: show the sheet */ }
  }
  const nth = {}; mats = mats.map(m => Object.assign({}, m, { nth: m.nth != null ? Number(m.nth) : (nth[m.component] = nth[m.component] == null ? 0 : nth[m.component] + 1) }));
  let fi = 0;
  const lines = mats.map(m => {
    const f = m.fabric_id ? stock[m.fabric_id] : null;
    const part = m.component === 'fabric' ? (fi++ === 0 ? 'Main fabric' : 'Secondary fabric') : (LABEL[m.component] || m.component);
    const mainId = f ? (f.parent_id && stock[f.parent_id] ? Number(f.parent_id) : Number(f.id)) : null;
    const alts = f ? (j.fabrics || []).filter(x => !isEmb(x) && Number(x.id) !== Number(f.id) && (Number(x.id) === mainId || Number(x.parent_id) === mainId))
      .map(x => ({ id: Number(x.id), code: x.code || '', name: x.name || '', color: x.color_name || '', type: x.fabric_type || '', stock: Number(x.stock) || 0, unit: x.unit || 'm', main: !x.parent_id })) : [];
    return { part, component: m.component, linked: !!f, id: f ? Number(f.id) : null, code: f ? (f.code || '') : '', name: f ? f.name : (m.material || ''),
      type: f ? (f.fabric_type || '') : '', color: f ? (f.color_name || m.color_name || '') : (m.color_name || ''), qty: Number(m.quantity) || 0, unit: m.unit || (f && f.unit) || 'm',
      stock: f ? Number(f.stock) || 0 : null, shelf: f ? (f.storage_location || '') : '', vendor: m.vendor || '', pleat: m.component === 'pleats' ? [m.attr_type, m.attr_size].filter(Boolean).join(' · ') : '', alts,
      lineId: m.id ? Number(m.id) : null, nth: m.nth };
  });
  const ORDER = ['Main fabric', 'Secondary fabric', 'Lining', 'Piping', 'Interfacing', 'Pleats', 'Buttons', 'Elastic', 'Hand embroidery', 'Machine embroidery thread'];
  lines.sort((a, b) => (ORDER.indexOf(a.part) + 1 || 99) - (ORDER.indexOf(b.part) + 1 || 99));
  const MISS = { main: 'Main fabric', secondary: 'Secondary fabric', lining: 'Lining', piping: 'Piping', pleats: 'Pleats' };
  return { success: true, found: true, sku: s.sku, name: s.name || '', status: s.fabric_status || '', fromDraft, missing: String(s.fabric_missing || '').split(',').filter(Boolean).map(k => MISS[k] || k),
    extras: { zip: +s.zip === 1, belt: +s.belt === 1, logo: s.logo === null || s.logo === undefined ? true : +s.logo === 1 }, lines };
}

async function doGetOrders() {
  const records = await sbSelectAll('orders', 'id');
  const byId = {};
  let maxId = 0;
  records.forEach(rec => {
    byId[rec.id] = rec;
    if (rec.id > maxId) maxId = rec.id;
  });

  // Which (order_no, sku) lines are currently sitting in QC — an
  // atelier_jobs row with status 'pending' — so the dashboard can show
  // "QC" as its own stage instead of lumping it in with "With tailor".
  // Same query also totals each line's finished tailor time (see below).
  const lineInfo = await getAtelierLineInfoMap();
  const noteCounts = await getNoteCountMap();   // Release 111: one query, not one per order

  const data = [new Array(41).fill(''), new Array(41).fill('')];
  for (let id = 1; id <= maxId; id++) {
    const rec = byId[id];
    const info = rec ? lineInfo.get((rec.order_no || '') + '|' + (rec.sku || '')) : null;
    data.push(isBlankOrder_(rec) ? null : buildOrderRowArray(rec, (info && info.qc) || false, info ? info.ms : 0, (info && info.paused) || false, noteCounts.get(id) || 0));
  }
  return { success: true, data };
}

// Every finished Atelier attempt (pending QC, approved, or sent back for
// rework) keeps the exact time the tailor's timer showed when they hit
// Finish. Adding those up per order line means the time is visible the
// moment the tailor finishes — not only once QC approves — and a redo after
// a rejection simply adds its extra time on top of the earlier attempt(s).
async function getAtelierLineInfoMap() {
  const map = new Map();
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const page = (await sbFetch('GET',
      `atelier_jobs?status=in.(pending,approved,rework,active)&select=*&order=id.asc&limit=${pageSize}&offset=${offset}`)) || [];
    page.forEach(j => {
      const key = (j.order_no || '') + '|' + (j.sku || '');
      const e = map.get(key) || { ms: 0, qc: false, paused: false };
      if (j.status === 'active') {
        // In progress on the tailor's tablet: paused when its timer isn't running.
        if (!j.run_since) e.paused = j.pause_reason || true;
        map.set(key, e);
        return;
      }
      e.ms += Number(j.duration_ms || 0);
      if (j.status === 'pending') e.qc = j.id;
      map.set(key, e);
    });
    if (page.length < pageSize) break;
    offset += pageSize;
  }
  return map;
}

// Single-order version, used when just one order is refreshed.
async function getOrderLineInfo(orderNo, sku) {
  if (!orderNo) return { qc: false, ms: 0 };
  let q = `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&status=in.(pending,approved,rework,active)&select=id,status,duration_ms,run_since,pause_reason`;
  if (sku) q += `&sku=eq.${encodeURIComponent(sku)}`;
  const rows = (await sbFetch('GET', q)) || [];
  const pend = rows.find(r => r.status === 'pending');
  const act = rows.find(r => r.status === 'active' && !r.run_since);
  return { qc: pend ? pend.id : false, paused: act ? (act.pause_reason || true) : false,
    ms: rows.filter(r => r.status !== 'active').reduce((a, r) => a + Number(r.duration_ms || 0), 0) };
}

// Single-order version of the QC check used in doGetOrders — is there a
// pending (QC) atelier job for this exact order line right now?
async function isOrderInQC(orderNo, sku) {
  if (!orderNo) return false;
  let q = `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&status=eq.pending&select=id&limit=1`;
  if (sku) q = `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&sku=eq.${encodeURIComponent(sku)}&status=eq.pending&select=id&limit=1`;
  const rows = await sbFetch('GET', q);
  return !!(rows && rows[0]);
}

// Fetches just ONE order (instead of the whole table) — used to refresh a
// single scanned/looked-up order without re-pulling every order in the
// system. This is the main thing that keeps Supabase egress low: scanning
// is by far the most frequent action in the app, and it used to trigger a
// full-table reload every single time.
async function doGetOrder(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const recs = await sbFetch('GET', `orders?id=eq.${row - 2}&select=*&limit=1`);
  const rec = recs && recs[0];
  if (!rec || isBlankOrder_(rec)) return { success: false, error: 'Order not found.' };
  if (!driverMayView(params, rec)) return { success: false, error: 'This piece is not assigned to you.' };
  const info = await getOrderLineInfo(rec.order_no, rec.sku);
  return { success: true, row, data: buildOrderRowArray(rec, info.qc, info.ms, info.paused) };
}

// Same idea as doGetOrder, but for when the caller only has the order
// number/SKU (e.g. a fresh QR scan or manual lookup not yet in the local
// cache) and doesn't know the internal row id yet.
async function doGetOrderByOrderNo(params) {
  const orderNo = (params.orderNo || '').toString().trim();
  if (!orderNo) return { success: false, error: 'Order number is required.' };
  const res = await resolveScannedLine(params);
  if (!res.ok) return { success: false, error: res.error, ambiguous: !!res.ambiguous };
  const recs = await sbFetch('GET', `orders?id=eq.${res.rec.id}&select=*&limit=1`);
  const rec = recs && recs[0];
  if (!rec) return { success: false, error: 'Order "' + orderNo + '" not found.' };
  if (!driverMayView(params, rec)) return { success: false, error: 'This piece is not assigned to you.' };
  const info = await getOrderLineInfo(rec.order_no, rec.sku);
  return { success: true, row: rec.id + 2, data: buildOrderRowArray(rec, info.qc, info.ms, info.paused) };
}

// Full timeline for one order line: recorded events, plus (for anything that
// happened before logging existed) milestones rebuilt from the timestamps
// already saved on the order and its tailoring jobs — flagged `legacy`.
async function doGetOrderTimeline(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const id = row - 2;
  const recs = await sbFetch('GET', `orders?id=eq.${id}&select=*&limit=1`);
  const rec = recs && recs[0];
  if (!rec || isBlankOrder_(rec)) return { success: false, error: 'Order not found.' };

  let events = [];
  let loggingReady = true;
  try {
    events = (await sbFetch('GET', `order_events?order_id=eq.${id}&select=at,kind,text,actor&order=at.asc,id.asc&limit=1000`)) || [];
  } catch (e) {
    loggingReady = false;
    console.error('order_events read failed (table missing?):', e.message);
  }
  events = events.map(e => ({ at: e.at, kind: e.kind, text: e.text, actor: e.actor || '', legacy: false }));

  // Rebuild what we can from saved timestamps, only for the period before
  // the first recorded event (so nothing is ever shown twice).
  const firstLogged = events.length ? new Date(events[0].at).getTime() : Infinity;
  const legacy = [];
  const push = (at, kind, text, actor) => {
    if (!at) return;
    const t = new Date(at).getTime();
    if (isNaN(t) || t >= firstLogged) return;
    legacy.push({ at: new Date(t).toISOString(), kind, text, actor: actor || '', legacy: true });
  };
  push(rec.created_at, 'added', 'Order added to production', '');
  if (rec.master) push(rec.master_assigned_at, 'cutting', `In cutting — assigned to Master: ${rec.master}`, '');
  if (rec.tailor) push(rec.tailor_assigned_at, 'tailoring', `Assigned to Tailor: ${rec.tailor}`, '');
  try {
    if (rec.order_no && rec.sku) {
      const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(rec.order_no)}&sku=eq.${encodeURIComponent(rec.sku)}&select=*&order=start_at.asc`)) || [];
      jobs.forEach(j => {
        push(j.start_at, 'tailoring', `Tailoring started by ${j.tailor}`, j.tailor);
        push(j.end_at, 'qc', `Tailoring finished by ${j.tailor} — sent to QC`, j.tailor);
        if (j.approved_at) push(j.approved_at, 'qc', `QC approved by ${j.approved_by || 'supervisor'}`, j.approved_by);
        if (j.rework_at) push(j.rework_at, 'rework', `QC rejected${j.rejected_by ? ' by ' + j.rejected_by : ''} — ${j.reject_reason || 'rework'}`, j.rejected_by);
      });
    }
  } catch (e) { /* jobs are a bonus — never fail the timeline over them */ }
  if (rec.is_done && rec.done_at) push(rec.done_at, 'done', 'Marked Done — production complete', '');

  // Show how long the tailor actually spent stitching. Every finished attempt
  // (a job with a duration) gets its time attached to its "finished" event;
  // events written before this feature (or by the old "worked N min" wording)
  // are matched to their job by tailor + finish time.
  try {
    if (rec.order_no && rec.sku) {
      const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(rec.order_no)}&sku=eq.${encodeURIComponent(rec.sku)}&duration_ms=not.is.null&select=tailor,end_at,duration_ms,status&order=end_at.asc`)) || [];
      const all0 = legacy.concat(events);
      let total = 0;
      jobs.forEach(j => {
        const dur = fmtDurationMs(j.duration_ms);
        total += Number(j.duration_ms || 0);
        const endT = j.end_at ? new Date(j.end_at).getTime() : NaN;
        const ev = all0.find(e => !e._durDone && /^Tailoring finished by/.test(e.text || '') && (e.text || '').indexOf(j.tailor) !== -1 &&
          !isNaN(endT) && Math.abs(new Date(e.at).getTime() - endT) < 120000);
        if (ev) {
          ev._durDone = true;
          ev.text = ev.text.replace(/\s*\(worked \d+ min\)/, '').replace(/\s*— stitching time .*$/, '') + ` — stitching time ${dur}`;
        } else if (!isNaN(endT)) {
          all0.push({ at: new Date(endT).toISOString(), kind: 'tailoring', text: `Stitching time by ${j.tailor}: ${dur}`, actor: j.tailor, legacy: true, _durDone: true });
          events.push(all0[all0.length - 1]);
        }
      });
      if (jobs.length > 1) {
        const last = all0.slice().reverse().find(e => e._durDone);
        if (last) last.text += ` (total across ${jobs.length} attempts: ${fmtDurationMs(total)})`;
      }
    }
  } catch (e) { /* timing is a bonus — never fail the timeline over it */ }

  const all = legacy.concat(events).filter((e, i, arr) => arr.indexOf(e) === i).sort((a, b) => new Date(a.at) - new Date(b.at));
  all.forEach(e => { delete e._durDone; });
  return {
    success: true, loggingReady,
    order: {
      orderNo: rec.order_no, sku: rec.sku, garmentType: rec.garment_type || '', orderType: rec.order_type || '',
      createdAt: rec.created_at || null, isDone: !!rec.is_done, urgent: !!rec.urgent
    },
    events: all
  };
}

// For Dousideh (API key = admin only): every line of one order number and
// every recorded step, so the shop can link its items to the Tracker lines,
// skip pieces already here, and copy the whole timeline.
async function doDousidehOrderEvents(params) {
  const orderNo = (params.orderNo || '').toString().trim().replace(/^#/, '');
  if (!orderNo) return { success: false, error: 'Order number is required.' };
  const q = encodeURIComponent(orderNo);
  const rows = ((await sbFetch('GET', `orders?order_no=eq.${q}&select=id,order_no,sku,is_done&order=id.asc&limit=200`)) || []).filter(r => !isBlankOrder_(r));
  let events = [];
  try {
    events = (await sbFetch('GET', `order_events?order_no=eq.${q}&select=order_id,sku,at,kind,text,actor&order=at.asc,id.asc&limit=2000`)) || [];
  } catch (e) { console.error('order_events read failed:', e.message); }
  return {
    success: true,
    lines: rows.map(r => ({ row: r.id + 2, sku: r.sku || '', isDone: !!r.is_done })),
    events: events.map(e => ({ row: e.order_id != null ? e.order_id + 2 : null, sku: e.sku || '', at: e.at, kind: e.kind, text: e.text, actor: e.actor || '' }))
  };
}

// ============================================================
// Release 111: ORDER NOTES — a free-text note history per order line.
// Stored in `order_events` with kind 'note' (same table and kind the CEO's
// add_order_note tool writes), so every note also shows in the order
// timeline and the CEO's notes show in this list. Written directly, not via
// logOrderEvent, so internal notes are NOT pushed to the shop's timeline.
// The old single `orders.notes` field is returned separately as a pinned
// entry — it is never copied into order_events.
// ============================================================
// === R111 NOTES START
const ORDER_NOTE_MAX = 1000;

function normaliseNoteText(text) {
  return String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
}

// Shape of the pinned entry built from orders.notes (null when blank).
function pinnedOrderNote(rec) {
  const t = String((rec && rec.notes) || '').trim();
  return t ? { label: 'Order details note', text: t } : null;
}

// One query for the whole order list: the order_id of every note event, paged
// 1000 at a time, counted here. Best-effort — on any error the list simply
// shows no badges (never blocks getOrders).
async function getNoteCountMap() {
  const map = new Map();
  try {
    const pageSize = 1000;
    let offset = 0;
    while (true) {
      const page = (await sbFetch('GET', `order_events?kind=eq.note&order_id=not.is.null&select=order_id&order=id.asc&limit=${pageSize}&offset=${offset}`)) || [];
      page.forEach(e => { if (e.order_id != null) map.set(e.order_id, (map.get(e.order_id) || 0) + 1); });
      if (page.length < pageSize) break;
      offset += pageSize;
    }
  } catch (e) { console.error('order note counts failed:', e.message); }
  return map;
}

// Notes for one line (row = orders.id + 2, like every other order action), newest first.
async function doOrderNotesList(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const id = row - 2;
  const recs = await sbFetch('GET', `orders?id=eq.${id}&select=id,order_no,sku,notes&limit=1`);
  const rec = recs && recs[0];
  if (!rec || isBlankOrder_(rec)) return { success: false, error: 'Order not found.' };
  let events = [];
  try {
    events = (await sbFetch('GET', `order_events?order_id=eq.${id}&kind=eq.note&select=id,at,text,actor&order=at.desc,id.desc&limit=500`)) || [];
  } catch (e) {
    console.error('order_events read failed:', e.message);
    return { success: false, error: 'Could not read the notes for this order.' };
  }
  const notes = events.map(e => ({ id: e.id != null ? e.id : null, at: e.at, text: String(e.text || ''), actor: e.actor || '' }));
  return {
    success: true, row,
    order: { orderNo: rec.order_no || '', sku: rec.sku || '' },
    pinned: pinnedOrderNote(rec),
    notes,
    count: notes.length
  };
}

// Add one note. Author = the logged-in person's name (or their role), time = now (UTC ISO; the browser shows Kuwait time).
async function doOrderNoteAdd(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const text = normaliseNoteText(params.text);
  if (!text) return { success: false, error: 'Write the note first.' };
  if (text.length > ORDER_NOTE_MAX) return { success: false, error: 'Keep the note under ' + ORDER_NOTE_MAX + ' characters.' };
  const id = row - 2;
  const recs = await sbFetch('GET', `orders?id=eq.${id}&select=id,order_no,sku&limit=1`);
  const rec = recs && recs[0];
  if (!rec || isBlankOrder_(rec)) return { success: false, error: 'Order not found.' };
  const actor = actorOf(params) || 'staff';
  const at = new Date().toISOString();
  const ins = await sbFetch('POST', 'order_events',
    { order_id: rec.id, order_no: rec.order_no, sku: rec.sku || null, kind: 'note', text, actor, at },
    { Prefer: 'return=representation' });
  const saved = Array.isArray(ins) ? ins[0] : ins;
  return { success: true, row, note: { id: saved && saved.id != null ? saved.id : null, at, text, actor } };
}

// ---- Release 117 (Automation #12): delete one note ----
// === R117 NOTE-ID START
// The note id as the browser sends it (number or digit string) -> positive whole number, or null for anything
// else (0, negatives, floats, junk, missing). Pure - no network - so it is unit-tested on its own.
function parseNoteId(v) {
  if (typeof v === 'number') return (Number.isSafeInteger(v) && v > 0) ? v : null;
  if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) { const n = Number(v); return (Number.isSafeInteger(n) && n > 0) ? n : null; }
  return null;
}
// === R117 NOTE-ID END

// Delete ONE note of ONE order line. The only row that can go is order_events where id = noteId AND order_id =
// this line AND kind = 'note' - never another kind, never another order's note, and never the pinned
// orders.notes field (that is edited via Edit Order). Because the order_events row itself is removed, the note
// also leaves the order timeline and the note count - intended, nothing else to book-keep.
// Prefer: return=representation gives back the deleted rows, so a second tap (or a note somebody else already
// deleted) is answered with a clear "not found" instead of a silent success.
async function doOrderNoteDelete(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const noteId = parseNoteId(params.noteId);
  if (!noteId) return { success: false, error: 'Invalid note.' };
  const id = row - 2;
  const recs = await sbFetch('GET', `orders?id=eq.${id}&select=id,order_no,sku&limit=1`);
  const rec = recs && recs[0];
  if (!rec || isBlankOrder_(rec)) return { success: false, error: 'Order not found.' };
  let gone;
  try {
    gone = await sbFetch('DELETE', `order_events?id=eq.${noteId}&order_id=eq.${rec.id}&kind=eq.note`, undefined, { Prefer: 'return=representation' });
  } catch (e) {
    console.error('order note delete failed:', e.message);
    return { success: false, error: 'Could not delete the note.' };
  }
  if (!Array.isArray(gone) || !gone.length) return { success: false, error: 'That note was not found — it may already be deleted.' };
  return { success: true, row, deletedId: noteId };
}
// ---- end Release 117 ----
// === R111 NOTES END

function isBlankOrder_(rec) {
  return !rec || (!rec.order_no && !rec.sku);
}

async function doAddOrder(params) {
  const orderNo = (params.orderNo || '').toString().trim();
  const sku = (params.sku || '').toString().trim();
  if (!orderNo || !sku) return { success: false, error: 'Order # and SKU are required.' };

  const GARMENT_TYPES = ['Abaya', 'Vest', 'Pant', 'Skirt', 'Dress', 'Bisht', 'Blouse', 'Jumpsuit'];
  const garmentType = (params.garmentType || '').toString().trim();
  if (GARMENT_TYPES.indexOf(garmentType) === -1) {
    return { success: false, error: 'Please select a valid garment type.' };
  }

  const ORDER_TYPES = ['Simple', 'Hand Embroidery', 'Machine Embroidery'];
  const orderType = (params.orderType || '').toString().trim();
  if (ORDER_TYPES.indexOf(orderType) === -1) {
    return { success: false, error: 'Please select a valid order type.' };
  }

  const notes = (params.notes || '').toString();
  const chest = (params.chest || '').toString();
  const sleeve = (params.sleeve || '').toString();
  const shoulder = (params.shoulder || '').toString();
  const armfit = (params.armfit || '').toString();
  const length = (params.length || '').toString();
  const size = (params.size || '').toString();
  const urgent = (params.urgent === 'Yes');
  const urgentDate = urgent ? (params.urgentDate || '').toString() : '';

  if (urgent && !urgentDate) {
    return { success: false, error: 'Urgent orders require a "Produce by" date.' };
  }

  const srNo = (await sbGetMaxId('orders')) + 1;

  const created = await sbInsertOne('orders', {
    sr_no: srNo, order_no: orderNo, sku, garment_type: garmentType, order_type: orderType,
    notes, chest, sleeve, shoulder,
    armfit, length, size,
    urgent, urgent_due_date: urgentDate || null
  });

  pushShopifyUpdate(orderNo, `Order added to production — awaiting fabric check (SKU ${sku})`);

  return { success: true, row: created.id + 2, srNo };
}

// Release 139 (Automation #53): Fulfillment is refused updateMachEmb / updateHandEmb, but Add order is still theirs: the order type chosen there (what the
// customer bought: Simple / Machine / Hand embroidery) is written to the embroidery columns HERE, with the same values the page's applyOrderTypeEmb and
// the MCP add_order write (NEED for the chosen kind, SKIP for the other). Other roles: unchanged (the page writes them, as before).
async function r139AddOrder(params) {
  const result = await doAddOrder(params);
  if (!result || !result.success || (params && params.role) !== 'fulfillment') return result;
  const type = (params.orderType || '').toString().trim(), ts = embStampNow();
  try {
    await doUpdateMachEmb({ row: result.row, value: (type === 'Machine Embroidery' ? 'NEED|' : 'SKIP|') + ts });
    await doUpdateHandEmb({ row: result.row, value: (type === 'Hand Embroidery' ? 'NEED|' : 'SKIP|') + ts });
    result.embFromType = true;
  } catch (e) { console.error('Release 139 addOrder embroidery from order type failed:', e.message); }
  return result;
}

const FABRIC_STATUSES = [
  'Available', 'Not Available',
  'Ready Made - Found in Factory', 'Ready Made - Stock'
];
const FABRIC_SOURCES = ['Kuwait', 'China'];
const FABRIC_PURCHASE_STATUSES = ['In Purchase', 'Not In Purchase'];

// A ready-made piece needs no cutting or sewing at all — it skips the
// master/tailor stage entirely and goes straight to "ready to mark Done."
function isReadyMadeStatus(value) {
  return value === 'Ready Made - Found in Factory' || value === 'Ready Made - Stock';
}

async function doUpdateFabric(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const value = params.value;
  if (FABRIC_STATUSES.indexOf(value) === -1) {
    return { success: false, error: 'Invalid fabric status.' };
  }

  const patch = { fabric_status: value, rework_note: null };

  if (value === 'Not Available') {
    const source = (params.source || '').toString();
    const purchaseStatus = (params.purchaseStatus || '').toString();
    if (FABRIC_SOURCES.indexOf(source) === -1) {
      return { success: false, error: 'Please pick where the fabric is being sourced from (Kuwait or China).' };
    }
    if (FABRIC_PURCHASE_STATUSES.indexOf(purchaseStatus) === -1) {
      return { success: false, error: 'Please pick the purchase status.' };
    }
    patch.fabric_source = source;
    patch.fabric_purchase_status = purchaseStatus;
  } else {
    // Switching away from Not Available clears those two fields — they're
    // meaningless for Available or either Ready Made status.
    patch.fabric_source = null;
    patch.fabric_purchase_status = null;
    // Ready-made piece that needs alteration: it continues as a normal order but keeps its ready-made tag
    // (stored as "RM:Factory" / "RM:Stock" in fabric_source, which is otherwise only used for Not Available).
    const rmTag = (params.rmTag || '').toString();
    if (value === 'Available' && (rmTag === 'Factory' || rmTag === 'Stock')) patch.fabric_source = 'RM:' + rmTag;
  }

  if (isReadyMadeStatus(value)) {
    // No cutting/sewing needed — clear any master/tailor assignment so the
    // order doesn't get stuck waiting on a step that will never happen.
    patch.master = null;
    patch.master_assigned_at = null; patch.master_work = null;
    patch.tailor = null;
    patch.tailor_assigned_at = null;
  }

  await sbUpdate('orders', row - 2, patch);

  const orderNo = await getOrderNo(row);
  let statusLine;
  if (value === 'Not Available') {
    statusLine = `Fabric: Not Available (${patch.fabric_source}, ${patch.fabric_purchase_status})`;
  } else {
    statusLine = `Fabric: ${value}`;
  }
  pushShopifyUpdate(orderNo, statusLine);

  return { success: true };
}

async function doUpdateFabricDetails(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const fabricName = (params.fabricName || '').toString().trim();
  const color = (params.fabricColor || '').toString().trim().replace(/\|/g, '/');
  const metersRaw = (params.meters || '').toString().trim();
  const meters = metersRaw !== '' && !isNaN(parseFloat(metersRaw)) ? String(parseFloat(metersRaw)) : '';
  // Color + meters are packed into the existing fabric_made_in column (no DB change).
  await sbUpdate('orders', row - 2, {
    fabric_name: fabricName || null,
    fabric_made_in: (color || meters) ? 'C:' + color + '|M:' + meters : null
  });
  return { success: true };
}

async function doUpdateMachEmb(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const value = params.value;

  if (value === 'CLEAR') {
    // Undo a "skip" — back to the same blank state a never-touched order
    // starts in, so it can be sent for real from here.
    await sbUpdate('orders', row - 2, {
      mach_emb_person: null,
      machine_emb: null, mach_emb_fabric: null,
      mach_emb_meters_sent: null, mach_emb_meters_received: null
    });
    return { success: true };
  }

  if (!/^(NEED|RED|GREEN|SKIP)\|/.test(value || '')) {
    return { success: false, error: 'Invalid machine embroidery value format.' };
  }

  // Release 114: the legacy "send out" (RED|) was the one route that stored ANY name as the machine-embroidery person.
  // Only Abdullah / Asif (or nobody) can be stored now - same rule and message as setEmbPerson. The tracker's own
  // callers (Edit Order, skip / un-skip, QC) never pass a person, so nothing changes for them.
  const pArg = value.startsWith('RED|') ? embPersonArg(params.person) : { person: null };
  if (pArg.error) return { success: false, error: pArg.error };
  const patch = { machine_emb: value, mach_emb_person: pArg.person };
  let match = null;

  if (value.startsWith('RED|')) {
    // A fresh "send" — record what's going out, and clear any previous
    // received figure so it can't be mistaken for this trip's numbers.
    const fabric = (params.fabric || '').toString().trim();
    const metersSentRaw = params.metersSent;
    const metersSent = (metersSentRaw !== undefined && metersSentRaw !== '' && !isNaN(parseFloat(metersSentRaw)))
      ? parseFloat(metersSentRaw) : null;
    patch.mach_emb_fabric = fabric || null;
    patch.mach_emb_meters_sent = metersSent;
    patch.mach_emb_meters_received = null;
  } else if (value.startsWith('GREEN|')) {
    const metersReceivedRaw = params.metersReceived;
    const metersReceived = (metersReceivedRaw !== undefined && metersReceivedRaw !== '' && !isNaN(parseFloat(metersReceivedRaw)))
      ? parseFloat(metersReceivedRaw) : null;
    patch.mach_emb_meters_received = metersReceived;

    const existing = await sbFetch('GET', `orders?id=eq.${row - 2}&select=mach_emb_meters_sent,machine_emb,mach_emb_person`);
    const sentVal = (existing && existing[0]) ? existing[0].mach_emb_meters_sent : null;
    // Release 108: "Receive" in Edit Order keeps who did it and the desk's working time
    if (existing && existing[0]) { patch.machine_emb = value.split('|').slice(0, 2).join('|') + embDoneTail(existing[0].machine_emb); patch.mach_emb_person = existing[0].mach_emb_person || null; }
    if (sentVal != null && metersReceived != null) {
      match = (Number(sentVal) === Number(metersReceived));
    }
  }

  await sbUpdate('orders', row - 2, patch);
  if (String(value).startsWith('NEED|')) notifyRoles(['admin'], 'Machine embroidery needed', 'Order ' + (await getOrderNo(row)) + ' — choose Abdullah or Asif.');
  return { success: true, match };
}

// Masters and tailors can hand an order to a named embroiderer. The person
// is stored alongside the usual sent ("RED|time") marker so the admin list
// can show exactly who has it — Abdullah/Asif for machine, Akil for hand.
// ── Machine embroidery person (admin choice) ─────────────────────────────
// Fulfillment marks machine embroidery as needed; the ADMIN decides whether
// Abdullah (before cutting) or Asif (after the tailor has stitched) does it.
const MACH_PEOPLE = ['Abdullah', 'Asif'];
async function loadEmbRec(row) {
  const rows = await sbFetch('GET', `orders?id=eq.${row - 2}&select=id,order_no,sku,master,tailor,is_done,machine_emb,hand_emb,mach_emb_person,hand_emb_person,master_work,driver_name&limit=1`);
  return rows && rows[0];
}
async function doSetEmbPerson(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const person = (params.person || '').toString();
  if (person && MACH_PEOPLE.indexOf(person) === -1) return { success: false, error: 'Choose Abdullah or Asif.' };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  const cur = parseEmbValue(rec.machine_emb).code;
  if (['NEED', 'RED'].indexOf(cur) === -1) return { success: false, error: 'Machine embroidery is not waiting to be assigned (it has already started, finished or is not needed).' };
  await sbUpdate('orders', row - 2, { machine_emb: 'NEED|' + embStampNow(), mach_emb_person: person || null });
  return { success: true, kind: 'mach', person };
}

// Tailor (after stitching) scans and hands the piece to Asif.
async function doSendOrderEmb(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const person = (params.person || '').toString();
  if (person === 'Akil') return { success: false, error: 'Hand embroidery is sent by the master once cutting is done.' };
  if (person !== 'Asif') return { success: false, error: person === 'Abdullah' ? 'Abdullah works before cutting — the admin receives it from him.' : 'Unknown embroidery person: ' + person };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  const sendRole = (params.role || '').toString(), sendName = (params.authenticatedName || '').toString();
  const fromMaster = !rec.tailor && !!rec.master && (sendRole === 'master' || sendRole === 'admin' || sendRole === 'fulfillment');
  if (!rec.tailor && !fromMaster) return { success: false, error: 'No tailor is assigned to this order yet.' };
  if (sendRole === 'master' && sendName && rec.master !== sendName) return { error: 'This order is assigned to master ' + rec.master + ', not you.', success: false };
  const cur = parseEmbValue(rec.machine_emb).code;
  if (['NEED', 'RED'].indexOf(cur) === -1) return { success: false, error: 'This order is not waiting for machine embroidery.' };
  if (rec.mach_emb_person && rec.mach_emb_person !== 'Asif') return { success: false, error: 'Admin chose ' + rec.mach_emb_person + ' for this order, not Asif.' };
  const value = 'SENT|' + embStampNow();
  const patch = { machine_emb: value, mach_emb_person: 'Asif' };
  if (fromMaster) {
    // The master's cutting time stops when the piece goes to Asif.
    const mw = parseMasterWork(rec.master_work);
    if (mw.st === 'WORK' || mw.st === 'PAUSE') {
      const acc = (Number(mw.acc) || 0) + (mw.st === 'WORK' ? Math.max(0, Date.now() - Number(mw.run || Date.now())) : 0);
      patch.master_work = JSON.stringify(Object.assign({}, mw, { st: 'DONE', fin: new Date().toISOString(), acc, run: 0, reason: '' }));
    }
  }
  await sbUpdate('orders', row - 2, patch);
  pushShopifyUpdate(rec.order_no, 'Machine embroidery — with Asif');
  notifyStaff('machemb', 'Asif', 'Piece for you', 'Order ' + rec.order_no + ' is handed over to you.');
  return { success: true, kind: 'mach', person, tailor: rec.tailor, master: fromMaster ? rec.master : '', fromMaster, value };
}

// Master scans when cutting is done → ready for hand embroidery (Akil).
async function doEmbReady(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  if (!rec.master) return { success: false, error: 'No master is assigned to this order yet.' };
  const cur = parseEmbValue(rec.hand_emb).code;
  if (cur === 'READY') return { success: true, already: true, kind: 'hand' };
  if (['NEED', 'RED'].indexOf(cur) === -1) return { success: false, error: 'This order is not waiting for hand embroidery.' };
  const value = 'READY|' + embStampNow();
  const patch = { hand_emb: value };
  // Handing over to hand embroidery ends the master's cutting time (timer stops here).
  const mw = parseMasterWork(rec.master_work);
  let totalMs = 0;
  if (mw.st === 'WORK' || mw.st === 'PAUSE') {
    const acc = (Number(mw.acc) || 0) + (mw.st === 'WORK' ? Math.max(0, Date.now() - Number(mw.run || Date.now())) : 0);
    const w = Object.assign({}, mw, { st: 'DONE', fin: new Date().toISOString(), acc, run: 0, reason: '' });
    patch.master_work = JSON.stringify(w);
    totalMs = mwTotal(w);
  }
  await sbUpdate('orders', row - 2, patch);
  pushShopifyUpdate(rec.order_no, 'Hand embroidery — ready for Akil');
  return { success: true, kind: 'hand', value, totalMs };
}

// Akil (hand desk) picks the person who will do the work.
async function doEmbAssignWorker(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const worker = (params.worker || '').toString().trim();
  const names = await getActiveStaffNames('handembworker');
  if (names.indexOf(worker) === -1) return { success: false, error: 'Unknown hand-embroidery person: ' + worker };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  if (parseEmbValue(rec.hand_emb).code !== 'RCVD') return { success: false, error: 'Receive the order first, then assign a person.' };
  if ((await getHandParts(row - 2)).length) return { success: false, error: 'This order is split between several people already.' };
  await sbUpdate('orders', row - 2, { hand_emb_person: worker });
  notifyStaff('handembworker', worker, 'Hand embroidery for you', 'Order ' + rec.order_no + ' is assigned to you.');
  return { success: true, kind: 'hand', person: worker };
}

// Admin receives Abdullah's finished piece; the master can be chosen after this.
async function doEmbAdminReceive(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  const cur = parseEmbValue(rec.machine_emb).code;
  if (cur === 'AREC') return { success: true, already: true, kind: 'mach' };
  if (['DONE', 'GREEN'].indexOf(cur) !== -1 && rec.mach_emb_person === 'Abdullah' && !params.skipDriver) return { success: false, error: 'Waiting for the driver to pick this up from Abdullah first (admin can use “Receive without driver”).', needsDriver: true };
  if (['DONE', 'GREEN', 'BACK'].indexOf(cur) === -1) return { success: false, error: 'Machine embroidery is not finished yet.' };
  if (rec.mach_emb_person === 'Abdullah' && !params.extraFabric) return { success: false, error: 'Record the extra fabric that came back from Abdullah first (or choose “No extra fabric”).' };
  const value = 'AREC|' + embStampNow() + embDoneTail(rec.machine_emb);
  await sbUpdate('orders', row - 2, { machine_emb: value });
  pushShopifyUpdate(rec.order_no, 'Machine embroidery — received by admin');
  return { success: true, kind: 'mach', person: rec.mach_emb_person, value };
}

// ---- Abdullah works several orders of one SKU at once: one Start / Pause / Resume / Finish for all ----
const EMB_BATCH_OPS = { receive: 'embReceive', start: 'embStart', pause: 'embPause', resume: 'embResume', finish: 'embFinish' };
async function doEmbBatch(params) {
  const op = (params.op || '').toString();
  if (!EMB_BATCH_OPS[op]) return { success: false, error: 'Unknown action.' };
  const rowsIn = (Array.isArray(params.rows) ? params.rows : []).map(x => parseInt(x, 10)).filter(x => x > 1);
  if (!rowsIn.length) return { success: false, error: 'Nothing selected.' };
  const recs = (await sbFetch('GET', `orders?id=in.(${rowsIn.map(r => r - 2).join(',')})&select=id,machine_emb`)) || [];
  const codeOf = {}; recs.forEach(r => { codeOf[r.id + 2] = parseEmbValue(r.machine_emb).code; });
  // Which steps each piece needs so the whole SKU ends up in the same state at the same moment.
  const plan = row => {
    const c = codeOf[row];
    if (op === 'start') return ['TRANSIT', 'NEED', 'RED'].indexOf(c) !== -1 ? ['embReceive', 'embStart'] : c === 'RCVD' ? ['embStart'] : c === 'PAUSE' ? ['embResume'] : [];
    if (op === 'resume') return c === 'PAUSE' ? ['embResume'] : [];
    if (op === 'pause') return c === 'WORK' ? ['embPause'] : [];
    if (op === 'finish') return c === 'WORK' || c === 'PAUSE' ? ['embFinish'] : [];
    if (op === 'receive') return ['TRANSIT', 'NEED', 'RED'].indexOf(c) !== -1 ? ['embReceive'] : [];
    return [];
  };
  const ok = [], failed = [];
  await Promise.all(rowsIn.map(async row => {
    const steps = plan(row); if (!steps.length) return;
    let last = null;
    for (const action of steps) {
      const p = Object.assign({}, params, { row, kind: 'mach' }); delete p.rows; delete p.op;
      try { last = await routeAction(action, p); } catch (e) { last = { success: false, error: e.message }; }
      if (!last || !last.success) { failed.push({ row, error: (last && last.error) || 'Failed' }); return; }
    }
    ok.push({ row, value: last.value || null });
  }));
  // pieces started together form one batch (Abdullah's page shows each batch as its own card)
  if (op === 'start' && ok.length) {
    try {
      const b = (await cfgGet('abd_batches')) || {}, id = String(Date.now()), old = Date.now() - 60 * 86400000;
      Object.keys(b).forEach(k => { if (Number(b[k]) < old) delete b[k]; });
      ok.forEach(x => { if (!b[x.row] || ['TRANSIT', 'NEED', 'RED', 'RCVD'].indexOf(codeOf[x.row]) !== -1) b[x.row] = id; });
      await cfgSet('abd_batches', b);
    } catch (e) { console.error('abd batches:', e.message); }
  }
  return { success: true, ok, failed };
}
// Admin: a piece was finished by mistake → back to "received, not started" (its batch link is cleared).
async function doEmbUndoFinish(params) {
  if (['admin', 'fulfillment'].indexOf((params.role || '').toString()) === -1) return { success: false, error: 'Only the admin can undo a finish.' };
  const row = parseRow(params); if (!row) return { success: false, error: 'Invalid row.' };
  const rec = await loadEmbRec(row); if (!rec) return { success: false, error: 'Order not found.' };
  if (['DONE', 'GREEN'].indexOf(parseEmbValue(rec.machine_emb).code) === -1) return { success: false, error: 'This piece is not marked finished.' };
  const value = 'RCVD|' + embStampNow();
  await sbUpdate('orders', rec.id, { machine_emb: value });
  try { const b = (await cfgGet('abd_batches')) || {}; if (b[row]) { delete b[row]; await cfgSet('abd_batches', b); } } catch (e) {}
  logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'embroidery', 'Finish undone by admin — back to received, not started', (params.authenticatedName || 'Admin').toString());
  return { success: true, value };
}

// ---- Extra embroidered fabric that comes back from Abdullah → stock in the Fabric & SKU register ----
function fabRegBase() { return (process.env.FABRIC_REGISTER_URL || 'https://hakayah.com/fab/api.php').trim(); }
// Automation #68: the Register's server key (Render env FAB_API_KEY) on every Register call; no header while it is not set, so nothing changes before the key is deployed
function fabRegKeyHeaders(h) { const k = String(process.env.FAB_API_KEY || '').trim(); return k ? Object.assign({}, h || {}, { 'X-Fab-Key': k }) : (h || {}); }
// ---- Automation #71: Purchasing in the tracker (Akil = hand-embroidery desk asks for materials by the kilo; the admin = the
// production decider: Can wait / Suggest / Send back when Alex asks to reduce). The browser never talks to the Register: this
// server calls resource=fp with the server key (FAB_API_KEY, Render env) and X-Fab-User = the person + purchasing roles taken
// from the SESSION (never from the browser). The Register checks every permission again and strips money from anyone without
// the prices permission; this server strips it a second time. A call is never sent without a person (a key alone = full access).
const FPX_OPS = {   // op -> [method, purchasing roles that may ask for it here]
  me: ['GET', ['kilo', 'production']], todo: ['GET', ['kilo', 'production']], notice_seen: ['POST', ['kilo', 'production']],
  kilo_list: ['GET', ['kilo', 'production']], kilo_get: ['GET', ['kilo', 'production']], kilo_create: ['POST', ['kilo', 'production']], kilo_cancel: ['POST', ['kilo', 'production']],
  po_list: ['GET', ['production']], po_get: ['GET', ['production']], po_log: ['GET', ['production']], reduce: ['GET', ['production']], suggest: ['GET', ['production']],
  reduce_set: ['POST', ['production']], send_back: ['POST', ['production']]
};
const FPX_MONEY = /price|amount|cost|total|paid|credit|money|billed|payment|^reserve(Pct)?$/i;
function fpxStrip(d) {
  if (Array.isArray(d)) return d.map(fpxStrip);
  if (!d || typeof d !== 'object') return d;
  const o = {}; for (const k of Object.keys(d)) { if (FPX_MONEY.test(k) && k !== 'billCount' && k !== 'pricesHidden') continue; o[k] = fpxStrip(d[k]); } return o;
}
async function fpxRolesOf(params) {
  const role = (params.role || '').toString(), name = (params.authenticatedName || '').toString().trim();
  if (role === 'admin') return { name: name || 'Tracker admin', roles: ['production', 'kilo'] };   // the decider = tracker admin (+ may ask for kilo materials)
  if (role === 'handemb' && name) {
    const desk = await getActiveStaffNames('handemb').catch(() => []);   // staff.role = 'handemb' exactly (the desk); workers log in as handemb too but are 'handembworker'
    if (desk.indexOf(name) !== -1) return { name, roles: ['kilo'] };
  }
  return null;
}
async function doFpx(params) {
  const op = (params.op || '').toString();
  const spec = Object.prototype.hasOwnProperty.call(FPX_OPS, op) ? FPX_OPS[op] : null;
  if (!spec) return { success: false, error: 'Unknown purchasing action.' };
  const who = await fpxRolesOf(params);
  if (!who) return { success: false, error: 'Purchasing is for the hand-embroidery desk and the admin.' };
  if (!spec[1].some(r => who.roles.indexOf(r) !== -1)) return { success: false, error: 'You do not have access to this.' };
  const key = String(process.env.FAB_API_KEY || '').trim();
  if (!key) return { success: false, error: 'Purchasing is not connected to the Fabric Register yet (FAB_API_KEY is not set on the tracker server).' };
  const q = { resource: 'fp', action: op };
  const inQ = params.q && typeof params.q === 'object' ? params.q : {};
  for (const k of ['po', 'kilo', 'status', 'id']) if (inQ[k] !== undefined && inQ[k] !== null && inQ[k] !== '') q[k] = String(inQ[k]).slice(0, 60);
  const base = fabRegBase();
  const user = Buffer.from(JSON.stringify({ id: 0, name: who.name.slice(0, 80), roles: who.roles })).toString('base64');
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 25000);
  let r, j = null;
  try {
    r = await fetch(base + (base.includes('?') ? '&' : '?') + new URLSearchParams(q), { method: spec[0], signal: ctl.signal, headers: fabRegKeyHeaders({ 'Content-Type': 'application/json', Accept: 'application/json', 'X-Fab-User': user }), body: spec[0] === 'POST' ? JSON.stringify(params.body && typeof params.body === 'object' ? params.body : {}) : undefined });
    j = await r.json().catch(() => null);
  } catch (e) { return { success: false, error: 'The Fabric Register did not answer. Nothing was changed — try again.' }; }
  finally { clearTimeout(t); }
  if (!j) return { success: false, error: 'The Fabric Register answered with something unreadable (HTTP ' + (r && r.status) + ').' };
  if (!r.ok || j.error) return { success: false, error: (j.error || ('Fabric Register error ' + r.status)).toString(), status: r.status };
  return { success: true, data: who.roles.indexOf('production') !== -1 ? j : fpxStrip(j) };   // the decider sees cost on Reduce (Register 'prices'); Akil (kilo) never sees money
}
async function fabRegCall(method, query, body) {
  const base = fabRegBase();
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(base + (base.includes('?') ? '&' : '?') + new URLSearchParams(query), { method, signal: ctl.signal, headers: fabRegKeyHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.error) throw new Error((j && j.error) || ('HTTP ' + r.status));
    return j;
  } finally { clearTimeout(t); }
}
// Release 91: put a register stock item (by code / QR no.) on a part of the order's SKU sheet in the Fabric & SKU register.
// FUSS reads the register, so the item shows the fabric there too (register update 40: skus/set_part).
async function doSetSkuFabric(params) {
  const raw = String(params.sku || '').trim(); if (!raw) return { success: false, error: 'This order has no SKU.' };
  const p0 = raw.split(/[-_\s\/]+/)[0]; const sku = /^\d+[a-z]?$/i.test(p0) ? p0 : raw;          // 981-M-55 -> 981 (base SKU sheet)
  const part = ['main', 'secondary', 'lining', 'piping', 'pleats'].includes(params.part) ? params.part : 'main';   // Release 99: + pleats (register update 44)
  const code = String(params.code || '').trim(); if (!code) return { success: false, error: 'Type the register code or QR no. of the fabric.' };
  const who = (params.authenticatedName || params.role || '').toString();
  try {
    const j = await fabRegCall('POST', { resource: 'skus', action: 'set_part' }, { sku, part, code, metres: Number(params.metres) || undefined, by: who });
    _fabInvCache = { at: 0, data: null };                                       // show it in Fabric Inventory at once
    if (params.row) { const rec = (await sbFetch('GET', `orders?id=eq.${parseInt(params.row, 10) - 2}&select=id,order_no,sku`) || [])[0];
      if (rec) logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'fabric', `Register fabric for SKU ${sku} (${part}): ${j.fabric.code || 'QR #' + j.fabric.id} ${j.fabric.name} ${j.fabric.color || ''} · ${j.metres} m`, who); }
    return { success: true, sku, part, fabric: j.fabric, metres: j.metres };
  } catch (e) { return { success: false, error: 'Fabric & SKU register: ' + e.message }; }
}
// Release 104: "Fabrics · SKU" popup - Confirm / Change a line / Add a line / Remove a line in the Fabric & SKU register.
// Register update 53 approves the SKU in FUSS at once (staff correct FUSS mistakes here, by register code / QR no.).
async function doSkuLineEdit(action, params) {
  const sku = String(params.sku || '').trim(); if (!sku) return { success: false, error: 'No SKU.' };
  const by = (params.authenticatedName || params.role || '').toString();
  const regAction = action === 'skuConfirm' ? 'tracker_confirm' : action === 'skuLineRemove' ? 'remove_line' : 'set_line';
  const body = { sku, by };
  if (action !== 'skuConfirm') {
    if (params.lineId) body.lineId = Number(params.lineId);
    if (params.component) body.component = String(params.component);
    if (params.nth !== undefined && params.nth !== null && params.nth !== '') body.nth = Number(params.nth);
  }
  if (action === 'skuLineSet') {
    body.code = String(params.code || '').trim(); if (!body.code) return { success: false, error: 'Type the register code or QR no.' };
    if (Number(params.metres) > 0) body.metres = Number(params.metres);
    if (params.part) body.part = String(params.part);
  }
  try {
    const j = await fabRegCall('POST', { resource: 'skus', action: regAction }, body);
    _fabInvCache = { at: 0, data: null };
    return Object.assign({ success: true }, j);
  } catch (e) {
    const old = /unknown|not found|HTTP 404/i.test(e.message) ? ' (upload register update 53 to /fab first)' : '';
    return { success: false, error: 'Fabric & SKU register: ' + e.message + old };
  }
}
async function doFabricStockList() {
  try {
    const j = await fabRegCall('GET', { resource: 'all' });
    const items = (j.fabrics || []).map(f => ({ id: f.id, name: f.name || '', code: f.code || '', colorName: f.color_name || '', category: f.category || 'fabric', unit: f.unit || 'm', stock: Number(f.stock) || 0 }))
      .sort((a, b) => (a.name + a.colorName).localeCompare(b.name + b.colorName));
    return { success: true, items };
  } catch (e) { return { success: false, error: 'Could not read the Fabric & SKU register: ' + e.message }; }
}
// === R132 FABRIC REQUEST START (Automation #37)
// Masters / tailors ask for fabric here instead of calling the inventory. The request is stored in the INVENTORY APP (hakayah.com/inventory,
// tables fabric_requests + fabric_request_lines); the inventory person approves / marks Given there, and Given takes the metres out of the
// Fabric & SKU register server-side. This backend only: reads the register (sheet / search / live stock + shelf, already-taken-out list) and
// creates / lists / cancels requests in the inventory app server-to-server with the SAME shared key as Automation #31 (env INVENTORY_IMAGE_KEY,
// header x-inventory-key). Nothing about a request is stored in the tracker, so an inventory failure never leaves anything half-saved.
// Who asks is ALWAYS the signed-in session (role + name from the token, set by app.all('/api')), never a request parameter.
// Order rule: master -> the line's master is you; tailor -> the line's tailor is you (the same rule as atelierMyOrders / embConfirmReceivedBack);
// admin -> any line. Lines removed by a data cleanup are refused; Done lines are refused for master / tailor (admin may still ask).
// Env: INVENTORY_APP_URL (default https://hakayah.com/inventory) + INVENTORY_IMAGE_KEY. Key unset -> these actions answer a clear message, nothing else changes.
const FR_REASONS = ['extra', 'remake', 'damage', 'sample', 'order', 'other'];
const FR_PART_ORDER = { fabric: 0, lining: 1, piping: 2, interfacing: 3, pleats: 4 };   // metre-type parts ticked by default on the request sheet
// Release 133 (Automation #38): masters / tailors ask ONLY from an open order of theirs (no free request); admin keeps the free request.
// A request may carry ONE voice note { mime, seconds, data = base64 without "data:" prefix } recorded on the phone; checked here, then forwarded
// to the inventory app (voice_mime / voice_seconds / voice_b64), which stores it with the request. Raw audio 1 KB .. 1.5 MB, seconds 1..75.
const FR_NO_ORDER_MSG = 'Request fabric from your open order — tap 🧵 on the order.';   // Release 133 (Automation #38)
const FR_VOICE_MIMES = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/wav'];   // Release 133 (Automation #38)
const FR_VOICE_MIN = 1024, FR_VOICE_MAX = 1536 * 1024, FR_VOICE_SECONDS_MAX = 75;   // Release 133 (Automation #38): bytes of RAW audio; seconds = client-reported, sanity only
// Release 134 (Automation #39): masters / tailors do NOT pick the fabric any more — they SAY it on the voice note (or type it); the inventory person
// listens, picks the fabric + metres in the inventory app and approves. So a master / tailor request carries NO lines: any lines the phone sends
// are ignored (never trusted), and a voice note OR a typed note (2+ characters) is required — an empty request tells the inventory nothing.
// Admin's free request is unchanged (admin picks the fabric lines). Statuses in_purchase / not_in_purchase come from the inventory and pass through.
const FR_SAY_IT_MSG = 'Record a voice note saying what fabric you need — or type it in the note.';   // Release 134 (Automation #39)
const FR_OPEN_STATUSES = ['pending', 'in_purchase', 'not_in_purchase', 'approved'];   // Release 134 (Automation #39): still open at the inventory
// Release 133 (Automation #38): { voice: null } (none) | { voice: { mime, seconds, b64 } } | { error } — an invalid voice note sends NOTHING.
function frVoice(v) {
  if (v == null || v === '' || v === false) return { voice: null };
  if (typeof v !== 'object' || Array.isArray(v)) return { error: 'Voice note is not valid – delete it and record again. Nothing was sent.' };
  const mime = String(v.mime || '').split(';')[0].trim().toLowerCase();
  if (!FR_VOICE_MIMES.includes(mime)) return { error: 'Voice note: this phone recorded a sound format the inventory cannot take (' + (mime.slice(0, 40) || 'unknown') + '). Delete it and type the note instead. Nothing was sent.' };
  const data = typeof v.data === 'string' ? v.data : '';
  if (data.length > Math.ceil(FR_VOICE_MAX / 3) * 4) return { error: 'Voice note is too big (max 1.5 MB, about 60 seconds) – record a shorter one. Nothing was sent.' };
  if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { error: 'Voice note did not arrive complete – delete it and record again. Nothing was sent.' };
  const bytes = Buffer.from(data, 'base64').length;
  if (bytes < FR_VOICE_MIN) return { error: 'Voice note is empty or too short – record again. Nothing was sent.' };
  if (bytes > FR_VOICE_MAX) return { error: 'Voice note is too big (max 1.5 MB, about 60 seconds) – record a shorter one. Nothing was sent.' };
  const seconds = Math.round(Number(v.seconds));
  if (!(seconds >= 1 && seconds <= FR_VOICE_SECONDS_MAX)) return { error: 'Voice note length is not valid (1–' + FR_VOICE_SECONDS_MAX + ' seconds) – record again. Nothing was sent.' };
  return { voice: { mime, seconds, b64: data } };
}
function frInvBase() { return (process.env.INVENTORY_APP_URL || 'https://hakayah.com/inventory').trim().replace(/\/+$/, '').replace(/\/api(\/index\.php)?$/i, ''); }
function frWho(params) {
  const role = (params.role || '').toString(), name = (params.authenticatedName || '').toString().trim();
  if (role === 'admin') return { role: 'admin', name: name || 'Admin' };
  if (role !== 'master' && role !== 'tailor') return { error: 'Only masters and tailors can request fabric here.' };
  if (!name) return { error: 'Sign in with your own name to request fabric.' };
  return { role, name: name.slice(0, 80) };
}
async function frInvCall(action, body) {
  const key = process.env.INVENTORY_IMAGE_KEY || '';
  if (!key) return { ok: false, notSetUp: true, error: 'Fabric requests are not switched on yet (the inventory link is not set up on the tracker). Please call the inventory for now.' };
  if (!/^https:\/\/[^/\s]+/i.test(frInvBase())) return { ok: false, notSetUp: true, error: 'Fabric requests: INVENTORY_APP_URL must start with https:// (the link key is never sent over plain http).' };
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(frInvBase() + '/api/index.php?action=' + encodeURIComponent(action), { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-inventory-key': key }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => null);
    if (!j) return { ok: false, error: 'The inventory app did not answer properly (HTTP ' + r.status + '). Nothing was sent – try again.' };
    if (!r.ok || j.error) return { ok: false, status: r.status, error: r.status === 401 ? 'The inventory app refused the tracker (link key does not match). Nothing was sent – tell the admin.' : (j.error || ('HTTP ' + r.status)) };
    return { ok: true, data: j };
  } catch (e) {
    return { ok: false, down: true, error: 'The inventory app is not reachable right now' + (e && e.name === 'AbortError' ? ' (no answer in 15 s)' : '') + '. Nothing was sent – try again in a minute.' };
  } finally { clearTimeout(t); }
}
const frSkuEq = (a, b) => slipNorm(a) === slipNorm(b);
// The order line a request is about, with the ownership rule above. { rec } | { error } | { choose: [skus] }
async function frResolveLine(params, who) {
  const SEL = 'id,order_no,sku,master,tailor,is_done,cleanup_at,notes';
  const on = String(params.orderNo || '').replace(/^#/, '').trim(), sku = String(params.sku || '').trim();
  let rows = [];
  const row = parseInt(params.row, 10);
  if (row >= 2) {
    rows = (await sbFetch('GET', `orders?id=eq.${row - 2}&select=${SEL}&limit=1`)) || [];
    if (rows[0] && ((on && slipNorm(rows[0].order_no) !== slipNorm(on)) || (sku && !frSkuEq(rows[0].sku, sku)))) rows = [];
  } else if (on) {
    rows = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(on)}&select=${SEL}&limit=100`)) || [];
    if (!rows.length) rows = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent('#' + on)}&select=${SEL}&limit=100`)) || [];
    rows = rows.filter(r => !isBlankOrder_(r) && !r.cleanup_at);
    if (sku) { const exact = rows.filter(r => frSkuEq(r.sku, sku)); rows = exact.length ? exact : rows.filter(r => slipSkuMatch(r.sku, sku)); }
  } else return { error: 'No order given.' };
  if (!rows.length) return { error: 'Order ' + (on || '') + (sku ? ' · SKU ' + sku : '') + ' is not in the Production Tracker.' };
  const mine = who.role === 'admin' ? rows : rows.filter(r => (who.role === 'master' ? r.master : r.tailor) && String(who.role === 'master' ? r.master : r.tailor).trim() === who.name);
  if (!mine.length) { const r = rows[0], holder = who.role === 'master' ? r.master : r.tailor;
    return { error: 'Order ' + r.order_no + ' · SKU ' + (r.sku || '?') + ' is not assigned to you' + (holder ? ' (' + who.role + ' ' + holder + ')' : '') + '. Ask for fabric only for your own orders.' }; }   // Release 133 (Automation #38): no "request without an order" for master / tailor any more
  let live = mine.filter(r => !r.cleanup_at && (who.role === 'admin' || !r.is_done));
  if (!live.length) return { error: 'Order ' + mine[0].order_no + ' · SKU ' + (mine[0].sku || '?') + (mine[0].cleanup_at ? ' was removed from the tracker' : ' is already Done') + ' – no fabric request for it.' };
  if (live.length > 1 && !(row >= 2)) { const notDone = live.filter(r => !r.is_done); if (notDone.length) live = notDone; }
  if (live.length > 1) return { choose: [...new Set(live.map(r => r.sku))], error: 'Order ' + on + ' has several lines (' + live.map(r => r.sku || '?').join(', ') + ') – use 🧵 Request fabric on the order line itself.' };
  return { rec: live[0] };
}
// What was already taken out of the register for this order (+ same SKU): soft warning only. { uses, error }
async function frPriorUses(orderNo, sku) {
  try {
    const j = await fabRegCall('GET', { resource: 'history', action: 'order_uses', orders: String(orderNo).replace(/^#/, '') });
    return { uses: (j.uses || []).filter(u => !u.sku || !sku || slipSkuMatch(u.sku, sku)).map(u => ({ at: u.at || null, code: u.code || '', name: u.name || '', qty: Number(u.qty) || 0, unit: u.unit || 'm', sku: u.sku || '', note: u.note || '' })), error: '' };
  } catch (e) { return { uses: [], error: 'Could not check what was already taken out: ' + e.message }; }
}
function frPriorText(uses) {
  if (!uses || !uses.length) return '';
  const tot = {}; uses.forEach(u => { tot[u.unit] = Math.round(((tot[u.unit] || 0) + u.qty) * 1000) / 1000; });
  return Object.entries(tot).map(([u, q]) => q + ' ' + u).join(' + ') + ' already taken out for this order: ' +
    uses.slice(-6).map(u => ((u.code ? u.code + ' ' : '') + u.name).trim() + ' ' + u.qty + ' ' + u.unit + (u.at ? ' (' + String(u.at).slice(0, 10) + ')' : '')).join('; ');
}
// register stock item -> what a request line / search hit shows
function frItem(f) {
  return { fabricId: Number(f.id), code: f.code || '', name: f.name || '', colour: f.color_name || '', unit: f.unit || 'm', category: f.category || 'fabric',
    stock: f.stock == null ? null : Math.round((Number(f.stock) || 0) * 1000) / 1000, shelf: (f.storage_location || '').toString().trim() };
}
async function frRegFabrics() {
  const inv = await doGetFabricInventory();
  const fabs = (_fabRegRaw && _fabRegRaw.fabrics) || null;
  return fabs && !inv.error ? { fabs } : { error: inv.error || 'Could not read the Fabric & SKU register.' };
}
// fabricRequestSheet: the SKU's fabric lines for ONE order line (same register sheet + live stock as the Telegram slip / Fabrics · SKU popup)
async function doFabricRequestSheet(params) {
  const who = frWho(params); if (who.error) return { success: false, error: who.error };
  const ln = await frResolveLine(params, who); if (ln.error) return { success: false, error: ln.error, choose: ln.choose };
  const rec = ln.rec;
  const [f, prior, mine] = await Promise.all([doSkuFabrics({ sku: rec.sku }), frPriorUses(rec.order_no, rec.sku),
    frInvCall('fabric_req_mine', { requester_name: who.name, requester_role: who.role }).catch(() => ({ ok: false }))]);
  const pieces = Math.max(1, Number(typeof atelierQtyFromNotes === 'function' ? atelierQtyFromNotes(rec.notes) : 1) || 1);
  const lines = (f.lines || []).map(l => ({ part: l.part, component: l.component, linked: !!l.linked, fabricId: l.linked ? Number(l.id) : null, code: l.code || '', name: l.name || '',
    colour: l.color || '', perPiece: Number(l.qty) || 0, metres: Math.round((Number(l.qty) || 0) * pieces * 1000) / 1000, unit: l.unit || 'm', stock: l.stock == null ? null : Number(l.stock), shelf: l.shelf || '',
    tick: !!l.linked && FR_PART_ORDER[l.component] !== undefined && (Number(l.qty) || 0) > 0 }));
  const open = mine.ok ? (mine.data.requests || []).filter(r => FR_OPEN_STATUSES.includes(r.status) && slipNorm(r.orderNo) === slipNorm(rec.order_no) && frSkuEq(r.sku, rec.sku))
    .map(r => ({ code: r.code, status: r.status, created: r.created })) : [];   // Release 134 (Automation #39): in purchase / not in purchase count as open too
  return { success: true, row: rec.id + 2, orderNo: rec.order_no, sku: rec.sku, pieces, sheetFound: !!(f.success && f.found), regError: f.success ? '' : (f.error || 'Could not read the Fabric & SKU register.'),
    lines, alreadyTakenOut: prior.uses, alreadyText: frPriorText(prior.uses), alreadyError: prior.error, openRequests: open, inventoryReady: !!(process.env.INVENTORY_IMAGE_KEY || '') };
}
// fabricSearch: register stock items by code / QR no. / name (read-only, max 20) for a request without an order sheet
async function doFabricSearch(params) {
  const who = frWho(params); if (who.error) return { success: false, error: who.error };
  const raw = String(params.q || '').trim().slice(0, 60);
  if (!raw) return { success: true, items: [] };
  const R = await frRegFabrics(); if (R.error) return { success: false, error: 'Could not read the Fabric & SKU register: ' + R.error };
  const s = raw.toLowerCase(), qr = /^(?:qr\s*)?#?\s*(\d+)$/i.exec(raw);
  const isEmb = f => /^extra embroidered fabric back from abdullah/i.test(String(f.notes || '').trim());
  const score = f => {
    const code = String(f.code || '').trim().toLowerCase(), hay = [f.code, f.name, f.color_name, f.fabric_type, f.storage_location].map(x => String(x || '').toLowerCase()).join(' ');
    if (code && code === s) return 0; if (qr && Number(f.id) === Number(qr[1])) return 0; if (code.startsWith(s)) return 1;
    return s.split(/\s+/).every(w => hay.includes(w)) ? 2 : 9;
  };
  const hits = R.fabs.filter(f => !isEmb(f)).map(f => [score(f), f]).filter(([sc]) => sc < 9)
    .sort((a, b) => a[0] - b[0] || String(a[1].name + a[1].color_name).localeCompare(String(b[1].name + b[1].color_name)));
  return { success: true, items: hits.slice(0, 20).map(([, f]) => frItem(f)), more: hits.length > 20 };
}
// fabricRequestCreate: { row | orderNo [+ sku] (optional for admin ONLY), reason, note, requestKey, lines: [{ fabricId, metres, component? }] (ADMIN only), voice? }   (Release 133 (Automation #38): order-only for master / tailor + voice)
// Release 134 (Automation #39): master / tailor -> voice-only: params.lines are IGNORED (never read, never forwarded, no register read), voice note or
// typed note required; the inventory picks the fabric. Admin -> unchanged (lines required, each snapshotted from the register).
async function doFabricRequestCreate(params) {
  const who = frWho(params); if (who.error) return { success: false, error: who.error };
  const hasOrder = parseInt(params.row, 10) >= 2 || !!String(params.orderNo || '').replace(/^#/, '').trim();   // Release 133 (Automation #38)
  if (!hasOrder && who.role !== 'admin') return { success: false, error: FR_NO_ORDER_MSG };   // Release 133 (Automation #38): master / tailor need an open order of theirs
  const vc = frVoice(params.voice); if (vc.error) return { success: false, error: vc.error };   // Release 133 (Automation #38): checked before anything is read or sent
  const sayOnly = who.role !== 'admin';   // Release 134 (Automation #39): master / tailor say what they need; the inventory picks the fabric
  const note = String(params.note || '').trim().slice(0, 500);   // Release 134 (Automation #39)
  if (sayOnly && !vc.voice && note.length < 2) return { success: false, error: FR_SAY_IT_MSG };   // Release 134 (Automation #39): an empty request tells the inventory nothing
  if (!(process.env.INVENTORY_IMAGE_KEY || '')) return { success: false, error: (await frInvCall('fabric_req_create', {})).error };
  const reason = String(params.reason || '').trim();
  if (!FR_REASONS.includes(reason)) return { success: false, error: 'Pick a reason.' };
  const inLines = sayOnly ? [] : (Array.isArray(params.lines) ? params.lines : []);   // Release 134 (Automation #39): master / tailor lines ignored
  if (!sayOnly && !inLines.length) return { success: false, error: 'Tick at least one fabric line.' };   // Release 134 (Automation #39): admin only
  if (inLines.length > 20) return { success: false, error: 'Too many lines (max 20).' };
  // the order line (optional), with the ownership rule
  let rec = null;
  if (hasOrder) {   // Release 133 (Automation #38): same test as before, computed once above
    const ln = await frResolveLine(params, who); if (ln.error) return { success: false, error: ln.error, choose: ln.choose };
    rec = ln.rec;
  }
  // each line is snapshotted from the REGISTER (never from what the phone sent): code / name / colour / unit / shelf at request time
  const lines = [];
  if (inLines.length) {   // Release 134 (Automation #39): only admin lines need the register here
    const R = await frRegFabrics(); if (R.error) return { success: false, error: 'Could not read the Fabric & SKU register (' + R.error + '). Nothing was sent – try again.' };
    const byId = {}; R.fabs.forEach(f => { byId[Number(f.id)] = f; });
    for (let i = 0; i < inLines.length; i++) {
      const l = inLines[i] || {}, fid = parseInt(l.fabricId, 10), m = Math.round((parseFloat(l.metres) || 0) * 1000) / 1000;
      if (!(fid > 0) || !byId[fid]) return { success: false, error: 'Line ' + (i + 1) + ': that fabric is not in the Fabric & SKU register (QR ' + (l.fabricId || '?') + ').' };
      if (!(m > 0)) return { success: false, error: 'Line ' + (i + 1) + ': enter the metres (above 0).' };
      if (m > 1000) return { success: false, error: 'Line ' + (i + 1) + ': too many metres.' };
      const it = frItem(byId[fid]);
      lines.push({ fabric_id: fid, qty: m, code: it.code, name: it.name, colour: it.colour, unit: it.unit, shelf: it.shelf, component: String(l.component || '').slice(0, 30) || null });
    }
  }
  let warning = '';
  if (rec) { const p = await frPriorUses(rec.order_no, rec.sku); warning = frPriorText(p.uses).slice(0, 500); }
  // request_key: one per sheet open on the phone (double tap / retry = same key = same request), namespaced by who is asking
  const ck = String(params.requestKey || '');
  const requestKey = 'trk-' + crypto.createHash('sha256').update(who.role + '|' + who.name + '|' + (/^[A-Za-z0-9_-]{8,64}$/.test(ck) ? ck : crypto.randomBytes(16).toString('hex'))).digest('hex').slice(0, 40);
  const body = { request_key: requestKey, requester_name: who.name, requester_role: who.role, order_no: rec ? String(rec.order_no).replace(/^#/, '') : null, sku: rec ? rec.sku : null,
    reason, note, warning, lines };   // Release 134 (Automation #39): note trimmed once above; lines = [] for master / tailor
  if (vc.voice) Object.assign(body, { voice_mime: vc.voice.mime, voice_seconds: vc.voice.seconds, voice_b64: vc.voice.b64 });   // Release 133 (Automation #38)
  const r = await frInvCall('fabric_req_create', body);
  if (!r.ok) return { success: false, error: r.error };
  const req = r.data.request || {};
  const what = lines.length ? lines.map(l => ((l.code ? l.code + ' ' : '') + l.name + ' ' + l.colour).trim() + ' ' + l.qty + ' ' + l.unit).join(', ') + (vc.voice ? ' with voice note' : '')   // Release 133 (Automation #38): "with voice note"
    : (vc.voice ? 'by voice note' + (note ? ' + note "' + note.slice(0, 120) + '"' : '') : 'note "' + note.slice(0, 120) + '"') + ' – the inventory picks the fabric';   // Release 134 (Automation #39): voice-only wording, no empty line list
  if (rec && !r.data.duplicate) logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'fabric',
    'Fabric requested from inventory: ' + (req.code || 'request') + ' — ' + what + ' (reason: ' + reason + ')', who.name);   // Release 134 (Automation #39)
  return { success: true, request: req, duplicate: !!r.data.duplicate };
}
async function doFabricRequestMine(params) {
  const who = frWho(params); if (who.error) return { success: false, error: who.error };
  const r = await frInvCall('fabric_req_mine', { requester_name: who.name, requester_role: who.role });
  if (!r.ok) return { success: false, error: r.error, notSetUp: !!r.notSetUp };
  return { success: true, requests: r.data.requests || [] };
}
async function doFabricRequestCancel(params) {
  const who = frWho(params); if (who.error) return { success: false, error: who.error };
  const id = String(params.id || '').trim(); if (!id) return { success: false, error: 'Which request?' };
  const r = await frInvCall('fabric_req_cancel', { id, requester_name: who.name, requester_role: who.role });   // inventory: only your own, only while pending / in purchase / not in purchase (Release 134 (Automation #39))
  if (!r.ok) return { success: false, error: r.error };
  const req = r.data.request || {};
  if (req.orderNo && !r.data.already) logOrderEvent({ orderNo: req.orderNo, sku: req.sku || null }, 'fabric', 'Fabric request ' + (req.code || '') + ' cancelled by ' + who.name, who.name);
  return { success: true, request: req, already: !!r.data.already };
}
// === R132 FABRIC REQUEST END
// === R136 SAMPLE REQUEST START (Automation #48)
// Release 136 (Automation #48): sample tracking. A master / tailor / admin asks the INVENTORY for a sample (voice note, or a typed note when the
// phone cannot record; an empty request is refused), optionally linked to one of their OPEN order lines or design samples. Like the fabric requests
// (R132 above) NOTHING is stored in the tracker: the request lives in the inventory app (table sample_requests), which allots the piece by barcode
// scan (stock -1 + Shopify, exactly like a manual sample), sets due = allotted + 3 h, and takes it back by scan (stock +1 + Shopify).
// Same shared key + call as the fabric requests (frInvCall: env INVENTORY_IMAGE_KEY -> header x-inventory-key, https only); who asks is ALWAYS the
// signed-in session (role + name from the token), never a request parameter — the inventory lists / cancels by that name + role only.
// Completion trigger: the linked order line is Done (orders.is_done — QC approve / Mark Done / Shopify fulfilment) or removed by a data cleanup
// (orders.cleanup_at), or the linked design sample is Done (design_samples.is_done — Mark sample done), or the linked row no longer exists.
// The tracker checks that whenever the requester's phone (or the admin's Samples-out list) asks, and stamps it ONCE in the inventory
// (sample_req_itemdone); the return is then due at min(allotted + 3 h, that stamp). srReturnState() is the one rule for "buzz now".
const SR_SAY_IT_MSG = 'Record a voice note saying which sample you need — or type it in the note.';
const SR_SNOOZE_MAX_MIN = 15;   // the phone may snooze the Return-sample alert for at most 15 minutes, never for good while it is overdue
function srWho(params) {
  const role = (params.role || '').toString(), name = (params.authenticatedName || '').toString().trim();
  if (role === 'admin') return { role: 'admin', name: (name || 'Admin').slice(0, 80) };
  if (role !== 'master' && role !== 'tailor') return { error: 'Only masters, tailors and admin can request a sample here.' };
  if (!name) return { error: 'Sign in with your own name to request a sample.' };
  return { role, name: name.slice(0, 80) };
}
async function srInvCall(action, body) {
  const r = await frInvCall(action, body);
  if (!r.ok && r.notSetUp) return Object.assign({}, r, { error: String(r.error || '').replace(/^Fabric requests/, 'Sample requests') });
  return r;
}
const srMs = v => { const t = v ? Date.parse(v) : NaN; return isNaN(t) ? null : t; };
// The ONE buzz rule (pure): only an allotted sample buzzes, from min(due, itemDone) on. { buzz, phase: closed | out | overdue, reason: time | done, returnAt, overdueMs, msLeft }
function srReturnState(req, nowMs) {
  if (!req || req.status !== 'allotted') return { buzz: false, phase: 'closed', reason: null, returnAt: null, overdueMs: 0, msLeft: null };
  const due = srMs(req.due), done = srMs(req.itemDone);
  const at = due == null ? done : done == null ? due : Math.min(due, done);
  if (at == null) return { buzz: false, phase: 'out', reason: null, returnAt: null, overdueMs: 0, msLeft: null };
  const reason = done != null && (due == null || done <= due) ? 'done' : 'time';
  if (nowMs >= at) return { buzz: true, phase: 'overdue', reason, returnAt: new Date(at).toISOString(), overdueMs: nowMs - at, msLeft: 0 };
  return { buzz: false, phase: 'out', reason, returnAt: new Date(at).toISOString(), overdueMs: 0, msLeft: at - nowMs };
}
// Completion check for allotted, linked, not yet stamped requests: read is_done in the tracker, stamp the finished ones once. -> number stamped
async function srStampDone(reqs) {
  const open = (reqs || []).filter(r => r && r.status === 'allotted' && r.link && !r.itemDone);
  const oIds = [...new Set(open.filter(r => r.link.kind === 'order' && r.link.orderId != null).map(r => parseInt(r.link.orderId, 10)).filter(x => x >= 0))];
  const dIds = [...new Set(open.filter(r => r.link.kind === 'design' && r.link.designId != null).map(r => parseInt(r.link.designId, 10)).filter(x => x >= 0))];
  if (!oIds.length && !dIds.length) return 0;
  try {
    const [os, ds] = await Promise.all([oIds.length ? sbFetch('GET', `orders?id=in.(${oIds.join(',')})&select=id,is_done,cleanup_at`) : [], dIds.length ? sbFetch('GET', `design_samples?id=in.(${dIds.join(',')})&select=id,is_done`) : []]);
    if (!Array.isArray(os) || !Array.isArray(ds)) return 0;   // a failed read never counts as "Done"
    const oBy = {}, dBy = {}; os.forEach(o => { oBy[o.id] = o; }); ds.forEach(d => { dBy[d.id] = d; });
    const finished = open.filter(r => { if (r.link.kind === 'order') { const o = oBy[parseInt(r.link.orderId, 10)]; return !o || o.is_done === true || !!o.cleanup_at; }
      const d = dBy[parseInt(r.link.designId, 10)]; return !d || d.is_done === true; });
    if (!finished.length) return 0;
    const s = await srInvCall('sample_req_itemdone', { ids: finished.map(r => r.id) });
    return s.ok ? (Number(s.data.stamped) || 0) : 0;
  } catch (e) { console.error('sample requests: completion check failed:', e.message); return 0; }
}
// The link a request is about, with the ownership rule of the fabric requests: master -> master is you; tailor -> tailor is you; admin -> any.
// { kind: 'order', row } (orders: row = id + 2) | { kind: 'design', row } (design_samples: row = id + 1). Done / removed lines are refused.
async function srResolveLink(link, who) {
  const kind = link && link.kind, row = parseInt(link && link.row, 10);
  const mine = r => who.role === 'admin' || String((who.role === 'master' ? r.master : r.tailor) || '').trim() === who.name;
  if (kind === 'order') {
    if (!(row >= 2)) return { error: 'That order line is not valid.' };
    const r = ((await sbFetch('GET', `orders?id=eq.${row - 2}&select=id,order_no,sku,master,tailor,is_done,cleanup_at&limit=1`)) || [])[0];
    if (!r || r.cleanup_at) return { error: 'That order line is not in the Production Tracker any more.' };
    if (!mine(r)) return { error: 'Order ' + r.order_no + ' · SKU ' + (r.sku || '?') + ' is not assigned to you. Link only your own open orders.' };
    if (r.is_done) return { error: 'Order ' + r.order_no + ' · SKU ' + (r.sku || '?') + ' is already Done – no sample for it.' };
    const on = String(r.order_no || '').replace(/^#/, '');
    return { body: { link_kind: 'order', order_id: r.id, order_no: on, sku: r.sku || '', link_label: 'Order ' + on + (r.sku ? ' · ' + r.sku : '') }, line: { orderId: r.id, orderNo: r.order_no, sku: r.sku } };
  }
  if (kind === 'design') {
    if (!(row >= 1)) return { error: 'That design sample is not valid.' };
    const d = ((await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=id,code,name,master,tailor,is_done&limit=1`)) || [])[0];
    if (!d) return { error: 'That design sample is not in the Production Tracker any more.' };
    if (!mine(d)) return { error: 'Design sample ' + (d.code || d.name || '') + ' is not assigned to you. Link only your own open samples.' };
    if (d.is_done) return { error: 'Design sample ' + (d.code || d.name || '') + ' is already Done – no sample for it.' };
    return { body: { link_kind: 'design', design_id: d.id, design_code: d.code || '', link_label: 'Design sample ' + [d.code, d.name].filter(Boolean).join(' · ') } };
  }
  return { error: 'Link an order or a design sample — or none.' };
}
// sampleReqLinks: my OPEN order lines + design samples to link a request to (master: master column; tailor: tailor column; admin: none — free request,
// or the 📦 button on any order card)
async function doSampleReqLinks(params) {
  const who = srWho(params); if (who.error) return { success: false, error: who.error };
  if (who.role === 'admin') return { success: true, orders: [], designs: [] };
  const col = who.role === 'master' ? 'master' : 'tailor', nm = encodeURIComponent(who.name);
  const [os, ds] = await Promise.all([sbFetch('GET', `orders?${col}=eq.${nm}&is_done=eq.false&select=id,order_no,sku,cleanup_at&order=id.desc&limit=200`), sbFetch('GET', `design_samples?${col}=eq.${nm}&is_done=eq.false&select=id,code,name&order=id.desc&limit=100`)]);
  return { success: true, orders: (os || []).filter(o => !o.cleanup_at && !isBlankOrder_(o)).map(o => ({ row: o.id + 2, orderNo: String(o.order_no || '').replace(/^#/, ''), sku: o.sku || '' })),
    designs: (ds || []).map(d => ({ row: d.id + 1, code: d.code || '', name: d.name || '' })) };
}
// sampleReqCreate: { note, voice?, requestKey, link?: { kind: 'order' | 'design', row } }
async function doSampleReqCreate(params) {
  const who = srWho(params); if (who.error) return { success: false, error: who.error };
  const vc = frVoice(params.voice); if (vc.error) return { success: false, error: vc.error };
  const note = String(params.note || '').trim().slice(0, 500);
  if (!vc.voice && note.length < 2) return { success: false, error: SR_SAY_IT_MSG };
  if (!(process.env.INVENTORY_IMAGE_KEY || '')) return { success: false, error: (await srInvCall('sample_req_create', {})).error };
  let link = { body: {}, line: null };
  if (params.link && params.link.kind) { link = await srResolveLink(params.link, who); if (link.error) return { success: false, error: link.error }; }
  const ck = String(params.requestKey || '');
  const requestKey = 'trs-' + crypto.createHash('sha256').update(who.role + '|' + who.name + '|' + (/^[A-Za-z0-9_-]{8,64}$/.test(ck) ? ck : crypto.randomBytes(16).toString('hex'))).digest('hex').slice(0, 40);
  const body = Object.assign({ request_key: requestKey, requester_name: who.name, requester_role: who.role, note }, link.body);
  if (vc.voice) Object.assign(body, { voice_mime: vc.voice.mime, voice_seconds: vc.voice.seconds, voice_b64: vc.voice.b64 });
  const r = await srInvCall('sample_req_create', body);
  if (!r.ok) return { success: false, error: r.error };
  const req = r.data.request || {};
  if (link.line && !r.data.duplicate) logOrderEvent(link.line, 'sample', 'Sample requested from inventory: ' + (req.code || 'request') + ' — ' + (vc.voice ? 'by voice note' + (note ? ' + note "' + note.slice(0, 120) + '"' : '') : 'note "' + note.slice(0, 120) + '"'), who.name);
  return { success: true, request: req, duplicate: !!r.data.duplicate };
}
// sampleReqMine: my requests (the inventory filters by the session's name + role) + which of MY samples must come back now (buzz)
async function doSampleReqMine(params) {
  const who = srWho(params); if (who.error) return { success: false, error: who.error };
  let r = await srInvCall('sample_req_mine', { requester_name: who.name, requester_role: who.role });
  if (!r.ok) return { success: false, error: r.error, notSetUp: !!r.notSetUp };
  if (await srStampDone(r.data.requests)) { const again = await srInvCall('sample_req_mine', { requester_name: who.name, requester_role: who.role }); if (again.ok) r = again; }
  const nowMs = Date.now(), requests = r.data.requests || [];
  const buzz = requests.map(q => Object.assign({ id: q.id, code: q.code, item: q.item || null, sample: q.sample || null, link: q.link || null, allotted: q.allotted || null, locName: q.locName || null }, srReturnState(q, nowMs))).filter(x => x.buzz);
  return { success: true, requests, buzz, now: nowMs, snoozeMaxMin: SR_SNOOZE_MAX_MIN };
}
async function doSampleReqCancel(params) {
  const who = srWho(params); if (who.error) return { success: false, error: who.error };
  const id = String(params.id || '').trim(); if (!id) return { success: false, error: 'Which request?' };
  const r = await srInvCall('sample_req_cancel', { id, requester_name: who.name, requester_role: who.role });   // inventory: only your own, only while waiting
  if (!r.ok) return { success: false, error: r.error };
  return { success: true, request: r.data.request || {}, already: !!r.data.already };
}
// sampleReqAll: ADMIN only — every open request + 30 days of closed ones, overdue flagged (the tracker admin's Samples-out list)
async function doSampleReqAll(params) {
  if ((params.role || '').toString() !== 'admin') return { success: false, error: 'Only admin sees every sample.' };
  let r = await srInvCall('sample_req_all', {});
  if (!r.ok) return { success: false, error: r.error, notSetUp: !!r.notSetUp };
  if (await srStampDone(r.data.requests)) { const again = await srInvCall('sample_req_all', {}); if (again.ok) r = again; }
  const nowMs = Date.now();
  return { success: true, requests: (r.data.requests || []).map(q => Object.assign({}, q, { state: srReturnState(q, nowMs) })), now: nowMs };
}
// === R136 SAMPLE REQUEST END

async function doEmbExtraFabric(params) {
  const rowsIn = (Array.isArray(params.rows) ? params.rows : []).map(x => parseInt(x, 10)).filter(x => x > 1);
  const who = (params.authenticatedName || params.role || 'Admin').toString();
  const recs = rowsIn.length ? ((await sbFetch('GET', `orders?id=in.(${rowsIn.map(r => r - 2).join(',')})&select=id,order_no,sku`)) || []) : [];
  const orderList = [...new Set(recs.map(r => r.order_no).filter(Boolean))].join(', ');
  const log = text => recs.forEach(r => logOrderEvent({ orderId: r.id, orderNo: r.order_no, sku: r.sku }, 'embroidery', text, who));
  if (params.none === true || params.none === 'true') { log('Back from Abdullah — no extra fabric'); return { success: true, none: true }; }
  const entries = (Array.isArray(params.entries) ? params.entries : []).map(e => ({ fabricId: parseInt(e.fabricId, 10) || 0, newName: (e.newName || '').toString().trim(), newColor: (e.newColor || '').toString().trim(), metres: Math.round((parseFloat(e.metres) || 0) * 1000) / 1000 }))
    .filter(e => e.metres > 0 && (e.fabricId || e.newName));
  if (!entries.length) return { success: false, error: 'Enter the fabric and how many metres came back, or choose “No extra fabric”.' };
  const note = 'Extra embroidered fabric back from Abdullah' + (orderList ? ' (orders ' + orderList + ')' : '') + ' — by ' + who;
  const done = [];
  for (const e of entries) {
    try {
      if (e.fabricId) await fabRegCall('POST', { resource: 'fabrics', action: 'adjust_stock' }, { id: e.fabricId, amount: e.metres, direction: 'add', note });
      else { const r = await fabRegCall('POST', { resource: 'fabrics', action: 'add' }, { name: e.newName, colorName: e.newColor, stock: e.metres, unit: 'm', category: 'fabric', notes: note }); e.fabricId = r.id; }
      done.push(e);
    } catch (err) {
      return { success: false, error: 'The Fabric & SKU register refused it: ' + err.message + (done.length ? ' (' + done.length + ' line(s) were already added)' : ''), added: done };
    }
  }
  _fabInvCache = { at: 0, data: null };
  log('Extra fabric back from Abdullah added to Fabric & SKU: ' + done.map(e => e.metres + 'm ' + (e.newName ? e.newName + (e.newColor ? ' ' + e.newColor : '') + ' (new)' : '#' + e.fabricId)).join(', '));
  return { success: true, added: done };
}

// Master receives the piece back from hand embroidery; then assigns the tailor.
async function doEmbMasterReceive(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  if ((params.kind || '') === 'mach') {
    const mcur = parseEmbValue(rec.machine_emb).code;
    if (mcur === 'MREC') return { success: true, already: true, kind: 'mach' };
    if (['DONE', 'GREEN'].indexOf(mcur) === -1) return { success: false, error: 'Machine embroidery is not finished yet.' };
    const mvalue = 'MREC|' + embStampNow() + embDoneTail(rec.machine_emb);
    await sbUpdate('orders', row - 2, { machine_emb: mvalue });
    pushShopifyUpdate(rec.order_no, 'Machine embroidery — received by master');
    return { success: true, kind: 'mach', person: rec.mach_emb_person, value: mvalue };
  }
  const cur = parseEmbValue(rec.hand_emb).code;
  if (cur === 'MREC') return { success: true, already: true, kind: 'hand' };
  if (['DONE', 'GREEN'].indexOf(cur) === -1) return { success: false, error: 'Hand embroidery is not finished yet.' };
  const value = 'MREC|' + embStampNow() + embDoneTail(rec.hand_emb);
  await sbUpdate('orders', row - 2, { hand_emb: value });
  pushShopifyUpdate(rec.order_no, 'Hand embroidery — received by master');
  return { success: true, kind: 'hand', person: rec.hand_emb_person, value };
}

// ============================================================
// Release 121 (Automation #19): "Already received back — embroidery done".
// Zeeshan (2026-12-22): machine / hand embroidery used to be done without the tracker, so pieces the master or tailor already has
// back are still "with embroidery" in the data and every gate (master resume / finish, assign tailor, sample finish / mark done)
// blocks them. The person HOLDING the piece can now confirm physical receipt. It writes the SAME value the normal receive would:
//   machine, person Abdullah  -> AREC|stamp(|doneStamp|totalMs)   (what the admin's receive writes; unblocks master start / assign)
//   machine, Asif / anyone    -> MREC|stamp(|doneStamp|totalMs)   (what the master's "Receive from Asif" writes)
//   hand                      -> MREC|stamp(|doneStamp|totalMs)   (what the master's "Receive item" writes)
//   sample (either kind)      -> GREEN|stamp                      (what receiveSampleEmb writes)
// The embroidery person and any stored working time are kept; the other kind, the master / tailor assignment and the cutting /
// stitching timers are never touched. Idempotent: already received back = success, no second timeline entry. The embroidery desks'
// own receive / start / finish flows are unchanged - this is only the receiver's confirmation, and it is written to the timeline
// with the confirming person's name so the admin can see who confirmed and when.
// === R121 RECEIVED BACK START
const EMB_RB_PENDING = ['NEED', 'RED', 'READY', 'SENT', 'TRANSIT', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN', 'BACK'];   // not yet received back
const EMB_RB_RECEIVED = ['AREC', 'MREC'];                                                                            // already received back
function embReceivedBackText(kind, by) {
  return (kind === 'hand' ? 'Hand' : 'Machine') + ' embroidery — confirmed received back by ' + (by || 'unknown') + ' (embroidery was not updated in the tracker)';
}
// Pure: the order's new value for one kind -> { already:true, code } | { error } | { code, col, value }
function embReceivedBackPlan(kind, rec, stamp) {
  const col = kind === 'mach' ? 'machine_emb' : 'hand_emb';
  const cur = parseEmbValue(rec && rec[col]);
  if (EMB_RB_RECEIVED.indexOf(cur.code) !== -1) return { already: true, code: cur.code, col };
  if (EMB_RB_PENDING.indexOf(cur.code) === -1) return { error: 'No ' + (kind === 'hand' ? 'hand' : 'machine') + ' embroidery is recorded on this order — nothing to confirm.' };
  const code = (kind === 'mach' && rec.mach_emb_person === 'Abdullah') ? 'AREC' : 'MREC';
  return { code, col, value: code + '|' + (stamp || embStampNow()) + embDoneTail(rec[col]) };
}
// Pure: the sample's new value -> { already:true } | { error } | { value }
function sampleReceivedBackPlan(kind, rec, stamp) {
  const person = rec && rec[kind === 'mach' ? 'mach_emb_person' : 'hand_emb_person'];
  if (!person) return { error: 'This sample has no ' + (kind === 'hand' ? 'hand' : 'machine') + ' embroidery person assigned — nothing to confirm.' };
  const st = String((rec && rec[kind === 'mach' ? 'mach_emb_status' : 'hand_emb_status']) || '');
  if (st.startsWith('GREEN')) return { already: true, person };
  return { person, value: 'GREEN|' + (stamp || embStampNow()) };
}
// Pure: who may confirm -> '' (allowed) or the refusal text. Orders: admin / fulfillment, the assigned master, the assigned tailor.
// Samples: admin / fulfillment, the assigned tailor, the pattern master on the sample. Nobody else (embroidery staff keep their own flows).
function embReceivedBackWho(rec, role, name, isSample) {
  const r = (role || '').toString(), n = (name || '').toString().trim();
  if (r === 'admin' || r === 'fulfillment') return '';
  if (!rec) return 'Not found.';
  if (r === 'tailor') return n && (rec.tailor || '').toString().trim() === n ? '' : 'This ' + (isSample ? 'sample' : 'order') + ' is not assigned to you' + (rec.tailor ? ' (tailor ' + rec.tailor + ')' : '') + '.';
  if (!isSample && r === 'master') return n && (rec.master || '').toString().trim() === n ? '' : 'This order is not assigned to you' + (rec.master ? ' (master ' + rec.master + ')' : '') + '.';
  if (isSample && r === 'patternmaster') return n && (rec.master || '').toString().trim() === n ? '' : 'This sample is not yours' + (rec.master ? ' (pattern master ' + rec.master + ')' : '') + '.';
  return 'Only the master or tailor holding the piece (or the admin) can confirm this.';
}
// === R121 RECEIVED BACK END
async function doEmbConfirmReceivedBack(params) {
  const kind = (params.kind || '').toString();
  if (kind !== 'mach' && kind !== 'hand') return { success: false, error: 'Invalid embroidery kind.' };
  const role = (params.role || '').toString(), by = actorOf(params);
  const isSample = params.sample === true || params.sample === 'true' || params.sample === 1 || params.sample === '1';
  if (isSample) {
    // samples: row = design_samples id + 1 (same as every other sample action); the Workstation only knows the code
    const row = parseRow(params), code = (params.code || '').toString().trim();
    const q = row ? `design_samples?id=eq.${row - 1}` : code ? `design_samples?code=eq.${encodeURIComponent(code)}&is_done=eq.false` : '';
    if (!q) return { success: false, error: 'Invalid row.' };
    const rows = await sbFetch('GET', q + '&select=id,code,tailor,master,is_done,mach_emb_person,mach_emb_status,hand_emb_person,hand_emb_status&limit=1');
    const rec = rows && rows[0];
    if (!rec) return { success: false, error: 'Sample not found.' };
    const who = embReceivedBackWho(rec, role, params.authenticatedName, true);
    if (who) return { success: false, error: who };
    const plan = sampleReceivedBackPlan(kind, rec);
    if (plan.error) return { success: false, error: plan.error };
    if (plan.already) return { success: true, already: true, sample: true, kind, person: plan.person, row: rec.id + 1 };
    await sbUpdate('design_samples', rec.id, { [kind === 'mach' ? 'mach_emb_status' : 'hand_emb_status']: plan.value });
    // there is no sample timeline screen; the record still goes to order_events under SAMPLE-<code> (same key the Workstation uses for sample jobs)
    try { logOrderEvent({ orderNo: SAMPLE_PREFIX + (rec.code || ''), sku: rec.code || '' }, 'embroidery', embReceivedBackText(kind, by) + ' — sample', by); } catch (e) {}
    return { success: true, sample: true, kind, person: plan.person, value: plan.value, by, row: rec.id + 1 };
  }
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const rec = await loadEmbRec(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  const who = embReceivedBackWho(rec, role, params.authenticatedName, false);
  if (who) return { success: false, error: who };
  const plan = embReceivedBackPlan(kind, rec);
  if (plan.error) return { success: false, error: plan.error };
  const person = kind === 'mach' ? rec.mach_emb_person : rec.hand_emb_person;
  if (plan.already) return { success: true, already: true, kind, code: plan.code, person };
  await sbUpdate('orders', row - 2, { [plan.col]: plan.value });   // only this kind's status column; person / timers / the other kind untouched
  pushShopifyUpdate(rec.order_no, (kind === 'hand' ? 'Hand' : 'Machine') + ' embroidery — confirmed received back by ' + by);
  return { success: true, kind, code: plan.code, value: plan.value, person, by };
}

// ============================================================
// EMBROIDERY WORKFLOW (hand + machine desks)
// Stored as text in orders.hand_emb / orders.machine_emb — no new columns:
//   NEED|<stamp>                         needs embroidery (set when the order is added)
//   RED|<stamp>                          legacy "sent out" — treated exactly like NEED
//   RCVD|<stamp>                         desk scanned it and received it
//   WORK|<startStamp>|<accumMs>|<runSinceEpochMs>   timer running
//   PAUSE|<stamp>|<accumMs>|<reason>     timer paused with a reason
//   DONE|<stamp>|<totalMs>               finished
//   GREEN|<stamp>                        legacy "returned" — treated like DONE
//   SKIP|<stamp>                         not needed
// ============================================================
const EMB_PAUSE_REASONS = {
  hand: ['No Material', 'Break', 'Need Fabric', 'Doing other urgent order'],
  mach: ['Break', 'Fabric quantity less', 'Threads not available', 'Maintenance']
};
function embStampNow() {
  return new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function parseEmbValue(val) {
  const p = (val || '').toString().split('|');
  const code = p[0] || '';
  if (code === 'WORK')  return { code, stamp: p[1] || '', accumMs: Number(p[2]) || 0, runSince: Number(p[3]) || 0 };
  if (code === 'PAUSE') return { code, stamp: p[1] || '', accumMs: Number(p[2]) || 0, reason: p[3] || '' };
  if (code === 'DONE')  return { code, stamp: p[1] || '', totalMs: Number(p[2]) || 0 };
  if (code === 'TRANSIT') return { code, stamp: p[1] || '', driver: p[2] || '' };
  // Release 107: after Done the finish time + working time travel along (BACK|stamp|driver|doneStamp|totalMs, AREC/MREC|stamp|doneStamp|totalMs)
  if (code === 'BACK') return { code, stamp: p[1] || '', driver: p[2] || '', doneStamp: p[3] || '', totalMs: Number(p[4]) || 0 };
  if (code === 'AREC' || code === 'MREC' || code === 'GREEN') return { code, stamp: p[1] || '', doneStamp: p[2] || '', totalMs: Number(p[3]) || 0 };
  return { code, stamp: p[1] || '' };
}
// Release 107: "|doneStamp|totalMs" of the finished embroidery, kept when the piece moves on (driver / admin / master receive)
function embDoneTail(val) {
  const p = parseEmbValue(val);
  if (p.code === 'DONE') return '|' + p.stamp + '|' + (p.totalMs || 0);
  if ((p.code === 'BACK' || p.code === 'AREC' || p.code === 'MREC' || p.code === 'GREEN') && (p.doneStamp || p.totalMs)) return '|' + (p.doneStamp || '') + '|' + (p.totalMs || 0);
  return '';
}
// Server-side guard: an embroidery desk may only touch its own kind.
function embKindFor(params) {
  const kind = (params.kind || '').toString();
  if (kind !== 'mach' && kind !== 'hand') return { error: 'Invalid embroidery kind.' };
  const role = (params.role || '').toString();
  if (role === 'handemb' && kind !== 'hand') return { error: 'Hand embroidery desk can only work on hand embroidery.' };
  if (role === 'machemb' && kind !== 'mach') return { error: 'Machine embroidery desk can only work on machine embroidery.' };
  return { kind };
}
// ---- Release 114: machine embroidery person correction (pure decisions) ----
// Zeeshan (2026-12-16): a piece Abdullah had received and was working on showed "Wasim · working". Every screen shows the
// stored orders.mach_emb_person, so a wrong / blank / legacy name stored there stayed on the piece - and the desk could not
// even touch it ("assigned to Wasim, not you"). Rule now: the machine-embroidery desk that receives / starts / pauses /
// resumes / finishes / returns a piece is the person on it. Abdullah or Asif correct a wrong, blank or legacy name to
// themselves (same update as the state change); they are still blocked on each other's pieces. Admin / fulfillment acting
// for the desk only fill in a wrong / blank name with Abdullah when the piece is in Abdullah's flow (TRANSIT / NEED / RED,
// no tailor) and never override a stored Abdullah / Asif. Hand embroidery is untouched.
// The caller's name is matched like the frontend's isAbdullah(): trimmed, case-insensitive.
function embMachPersonOf(name) {
  const n = (name || '').toString().trim().toLowerCase();
  for (let i = 0; i < MACH_PEOPLE.length; i++) if (MACH_PEOPLE[i].toLowerCase() === n) return MACH_PEOPLE[i];
  return '';
}
// -> { person, blocked, corrected, was }: the person the piece must show after this action, the refusal text ('' = allowed),
//    whether the stored name changes, and what it was (for the timeline).
function embPersonFix(kind, storedPerson, callerRole, callerName, curCode, hasTailor) {
  const stored = (storedPerson == null ? '' : storedPerson).toString().trim();
  const out = { person: stored, blocked: '', corrected: false, was: stored };
  if (kind !== 'mach') return out;
  const role = (callerRole || '').toString(), nm = (callerName || '').toString();
  const storedOk = MACH_PEOPLE.indexOf(stored) !== -1;   // a real machine-embroidery person is stored (exact spelling)
  if (role === 'machemb') {
    const me = embMachPersonOf(nm);
    if (!me) {
      // a machine-desk login that is not Abdullah / Asif: the old rule, unchanged
      if (nm && stored !== nm) out.blocked = stored ? 'This order is assigned to ' + stored + ', not you.' : 'This order has not been assigned to anyone yet.';
      return out;
    }
    if (storedOk) { if (stored !== me) out.blocked = 'This order is assigned to ' + stored + ', not you.'; return out; }
    out.person = me; out.corrected = true;   // wrong / blank / legacy / mis-cased name -> the desk that is actually doing it
    return out;
  }
  if ((role === 'admin' || role === 'fulfillment') && !storedOk && ['TRANSIT', 'NEED', 'RED'].indexOf((curCode || '').toString()) !== -1 && !hasTailor) {
    out.person = 'Abdullah'; out.corrected = true;   // admin receives for Abdullah (driver flow / piece already at his desk)
  }
  return out;
}
// The person given to updateMachEmb's legacy "send out" (RED|) - the only route left that stored any name at all.
// '' / null stay allowed (= not chosen yet); anything else must be Abdullah or Asif, same rule as setEmbPerson.
function embPersonArg(person) {
  const p = (person == null ? '' : person).toString().trim();
  if (!p) return { person: null };
  if (MACH_PEOPLE.indexOf(p) === -1) return { error: 'Choose Abdullah or Asif.' };
  return { person: p };
}
// Timeline wording when a name was corrected (nothing is added when nothing changed).
function embFixText(result) {
  if (!result || !result.corrected) return '';
  return result.was ? ` · name corrected from ${result.was} to ${result.person}` : ` · nobody was chosen, now ${result.person}`;
}
// Every desk action returns the (corrected) person + what changed, so the timeline and the screen show it.
function embFixResult(ctx, out) {
  out.person = ctx.person;
  if (ctx.fix && ctx.fix.corrected) { out.corrected = true; out.was = ctx.fix.was; }
  return out;
}
// ---- end Release 114 pure decisions ----

async function loadEmbOrder(params) {
  const row = parseRow(params);
  if (!row) return { error: 'Invalid row.' };
  const k = embKindFor(params);
  if (k.error) return { error: k.error };
  const col = k.kind === 'mach' ? 'machine_emb' : 'hand_emb';
  const rows = await sbFetch('GET', `orders?id=eq.${row - 2}&select=id,order_no,sku,master,tailor,is_done,mach_emb_person,hand_emb_person,${col}&limit=1`);
  const rec = rows && rows[0];
  if (!rec) return { error: 'Order not found.' };
  let person = k.kind === 'mach' ? rec.mach_emb_person : rec.hand_emb_person;
  // Each embroidery person only touches the orders assigned to them.
  const role = (params.role || '').toString(), nm = (params.authenticatedName || '').toString();
  // Release 114: machine desk - Abdullah / Asif may take a piece stored under a wrong / blank name (it becomes theirs when
  // the action is saved, see saveEmb); each is still blocked on the other's pieces. Replaces the plain name check.
  const fix = embPersonFix(k.kind, person, role, nm, parseEmbValue(rec[col]).code, !!rec.tailor);
  if (fix.blocked) return { error: fix.blocked };
  if (k.kind === 'mach') person = fix.person;
  if (nm && role === 'handemb') {
    const workers = await getActiveStaffNames('handembworker');
    if (workers.indexOf(nm) !== -1 && person !== nm) return { error: person ? 'This order is assigned to ' + person + ', not you.' : 'This order has not been assigned to a person yet.' };
  }
  if (k.kind === 'hand' && !params._allowSplit && (await getHandParts(row - 2)).length) {
    // Release 100: parts left over from an earlier round (the order was reset to "needs hand embroidery", or the row was
    // deleted and reused for a new order) blocked "Receive this order" with the split message. Parts only count while the
    // hand embroidery is actually in progress (RCVD / WORK / PAUSE / DONE) - otherwise they are old and are removed.
    const hc = parseEmbValue(rec[col]).code;
    if (['RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(hc) !== -1) return { error: 'This order is split between several people — use the parts list (each person starts and finishes their own part).' };
    await deleteHandParts(row - 2);
  }
  return { rec, col, kind: k.kind, id: row - 2, person: person || '', cur: parseEmbValue(rec[col]), fix };
}
async function saveEmb(ctx, value) {
  const patch = { [ctx.col]: value };
  // Release 114: a corrected machine-embroidery person is written in the SAME update as the state change
  if (ctx.kind === 'mach' && ctx.fix && ctx.fix.corrected) patch.mach_emb_person = ctx.person;
  await sbUpdate('orders', ctx.id, patch);
}
const embKindWord = kind => (kind === 'mach' ? 'machine' : 'hand');

// New value codes (same text columns, no DB change):
//   SENT|<stamp>   machine: tailor handed the piece to Asif
//   READY|<stamp>  hand: master finished cutting, ready for Akil
//   AREC|<stamp>   machine: admin received Abdullah's finished piece
//   MREC|<stamp>   hand: master received the finished piece

// ============================================================
// DRIVER — takes pieces to Abdullah (machine embroidery, before cutting) and brings them back.
// States in orders.machine_emb:  NEED (admin chose Abdullah = ready for the driver) → TRANSIT|stamp|driver
// (on the way) → RCVD (Abdullah received) → WORK/PAUSE → DONE → BACK|stamp|driver (on the way back) → AREC (admin received).
// Pieces can be handled one by one (scan the label) or in a batch (rows in the list QR).
// ============================================================
// A driver sees Abdullah pieces assigned to him, or not assigned to anyone yet (he claims them on pickup).
function driverMayView(params, rec) { return (params.role || '').toString() !== 'driver' || (rec.mach_emb_person === 'Abdullah' && (!rec.driver_name || rec.driver_name === (params.authenticatedName || '').toString())); }
function driverCallerOk(params) { return ['driver', 'admin', 'fulfillment'].indexOf((params.role || '').toString()) !== -1; }
async function doDriverList(params) {
  if (!driverCallerOk(params)) return { success: false, error: 'Not allowed.' };
  const rows = (await sbFetch('GET', `orders?mach_emb_person=eq.Abdullah&is_done=eq.false&select=id,order_no,sku,garment_type,machine_emb,urgent,urgent_due_date,master,driver_name&order=id.asc`)) || [];
  await drvAutoAssign(rows);
  const isDrv = (params.role || '').toString() === 'driver', me = (params.authenticatedName || '').toString();
  const out = { soleDriver: await soleDriver(), ready: [], toAbdullah: [], atAbdullah: [], waitingPickup: [], backToFactory: [] };
  rows.forEach(r => {
    if (isDrv && r.driver_name && r.driver_name !== me) return; // a driver sees his own pieces + unassigned ones, never another driver's
    const p = parseEmbValue(r.machine_emb);
    const it = { assigned: r.driver_name || '', row: r.id + 2, orderNo: r.order_no, sku: r.sku, garmentType: r.garment_type || '', urgent: !!r.urgent, stamp: p.stamp, driver: p.driver || '', code: p.code };
    if (['NEED', 'RED'].indexOf(p.code) !== -1 && !r.master) out.ready.push(it);
    else if (p.code === 'TRANSIT') out.toAbdullah.push(it);
    else if (['RCVD', 'WORK', 'PAUSE'].indexOf(p.code) !== -1) { it.working = p.code; out.atAbdullah.push(it); }
    else if (['DONE', 'GREEN'].indexOf(p.code) !== -1 && !r.master) out.waitingPickup.push(it);
    else if (p.code === 'BACK') out.backToFactory.push(it);
  });
  const sole = out.soleDriver; delete out.soleDriver;
  return { success: true, lists: out, soleDriver: sole };
}
// ---- One driver = he is the default for every Abdullah piece. Reminders every 10 min until he
// collects; after 5 reminders the admin gets a red banner (stays until the pieces are delivered).
const DRV_REMIND_MS = 10 * 60 * 1000, DRV_ALERT_AFTER = 5;
async function soleDriver() { try { const n = await getActiveStaffNames('driver'); return n.length === 1 ? n[0] : ''; } catch (e) { return ''; } }
async function drvAutoAssign(rows) {
  const sole = await soleDriver(); if (!sole) return;
  for (const r of rows) {
    if (r.driver_name) continue;
    const c = parseEmbValue(r.machine_emb).code;
    if (['NEED', 'RED', 'TRANSIT', 'DONE', 'GREEN', 'BACK'].indexOf(c) === -1) continue;
    try { await sbUpdate('orders', r.id, { driver_name: sole }); r.driver_name = sole;
      logOrderEvent({ orderId: r.id, orderNo: r.order_no, sku: r.sku }, 'embroidery', `Driver ${sole} (default driver)`, 'system'); } catch (e) {}
  }
}
function drvGroups(rows) {
  const g = {};
  rows.forEach(r => {
    const c = parseEmbValue(r.machine_emb).code, d = r.driver_name || '';
    if (!d) return;
    const x = g[d] = g[d] || { collect: [], toAbdullah: [], pickup: [], back: [] };
    if (['NEED', 'RED'].indexOf(c) !== -1 && !r.master) x.collect.push(r.order_no);
    else if (c === 'TRANSIT') x.toAbdullah.push(r.order_no);
    else if (['DONE', 'GREEN'].indexOf(c) !== -1 && !r.master) x.pickup.push(r.order_no);
    else if (c === 'BACK') x.back.push(r.order_no);
  });
  return g;
}
let drvTickAt = 0, drvTickBusy = false;
async function driverReminderTick(force) {
  if (drvTickBusy || (!force && Date.now() - drvTickAt < 50000)) return null;
  drvTickBusy = true; drvTickAt = Date.now();
  try {
    const rows = (await sbFetch('GET', `orders?mach_emb_person=eq.Abdullah&is_done=eq.false&select=id,order_no,sku,machine_emb,master,driver_name&limit=2000`)) || [];
    await drvAutoAssign(rows);
    const g = drvGroups(rows), now = Date.now();
    let st = (await cfgGet('drv_remind')) || {}; const before = JSON.stringify(st);
    const names = new Set(Object.keys(g).concat(Object.keys(st)));
    for (const d of names) {
      const x = g[d] || { collect: [], toAbdullah: [], pickup: [], back: [] }; st[d] = st[d] || {};
      [['to', x.collect, x.toAbdullah, 'Pieces waiting for you', 'to take to Abdullah'], ['back', x.pickup, x.back, 'Pieces ready at Abdullah', 'to collect from Abdullah']].forEach(([ph, waiting, onRoad, title, what]) => {
        const s0 = st[d][ph];
        if (!waiting.length && !onRoad.length) { delete st[d][ph]; return; }
        if (!waiting.length) { if (s0 && s0.sent < DRV_ALERT_AFTER) delete st[d][ph]; return; } // on the road — no reminders, banner (if any) stays until delivered
        if (!s0) { st[d][ph] = { since: now, last: now, sent: 0 }; return; }
        if (now - s0.last >= DRV_REMIND_MS) {
          s0.sent++; s0.last = now;
          notifyStaff('driver', d, title + ' (reminder ' + s0.sent + ')', waiting.length + ' piece' + (waiting.length === 1 ? '' : 's') + ' ' + what + '. Please collect.');
          if (s0.sent === DRV_ALERT_AFTER) notifyRoles(['admin'], 'Driver ' + d + ' has not collected', waiting.length + ' piece' + (waiting.length === 1 ? '' : 's') + ' ' + what + ' — ' + s0.sent + ' reminders sent.');
        }
      });
      if (!Object.keys(st[d]).length) delete st[d];
    }
    if (JSON.stringify(st) !== before) await cfgSet('drv_remind', st);
    return { g, st };
  } catch (e) { console.error('driver reminders:', e.message); return null; }
  finally { drvTickBusy = false; }
}
setInterval(() => { driverReminderTick(); }, 60 * 1000);
async function doDriverAlerts(params) {
  if ((params.role || '').toString() !== 'admin') return { success: true, alerts: [] };
  const r = await driverReminderTick(true); if (!r) return { success: true, alerts: [] };
  const alerts = [];
  Object.keys(r.st).forEach(d => {
    const x = r.g[d] || { collect: [], toAbdullah: [], pickup: [], back: [] };
    const a = r.st[d].to, b = r.st[d].back;
    if (a && a.sent >= DRV_ALERT_AFTER) alerts.push({ driver: d, phase: 'to', sent: a.sent, since: a.since, collect: x.collect.length, onRoad: x.toAbdullah.length });
    if (b && b.sent >= DRV_ALERT_AFTER) alerts.push({ driver: d, phase: 'back', sent: b.sent, since: b.since, collect: x.pickup.length, onRoad: x.back.length });
  });
  return { success: true, alerts };
}
// Admin picks which driver takes (and later brings back) these pieces. '' = unassign.
async function doDriverAssign(params) {
  if (['admin', 'fulfillment'].indexOf((params.role || '').toString()) === -1) return { success: false, error: 'Only the admin can assign a driver.' };
  const rowsIn = (Array.isArray(params.rows) ? params.rows : [params.row]).map(x => parseInt(x, 10)).filter(x => x > 1);
  const driver = (params.driver || '').toString().trim();
  if (!rowsIn.length) return { success: false, error: 'Nothing selected.' };
  if (driver && (await getActiveStaffNames('driver')).indexOf(driver) === -1) return { success: false, error: 'Unknown driver.' };
  let n = 0;
  for (const row of rowsIn) {
    const rec = await loadEmbRec(row);
    if (!rec || rec.mach_emb_person !== 'Abdullah') continue;
    await sbUpdate('orders', rec.id, { driver_name: driver || null });
    n++;
    logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'embroidery', driver ? `Assigned to driver ${driver} (machine embroidery)` : 'Driver assignment removed', 'admin');
  }
  if (driver && n) notifyStaff('driver', driver, 'Pieces to take to Abdullah', n + ' piece' + (n === 1 ? '' : 's') + ' assigned to you.');
  return { success: true };
}
async function doDriverPickup(params) {
  if (!driverCallerOk(params)) return { success: false, error: 'Not allowed.' };
  const rowsIn = (Array.isArray(params.rows) ? params.rows : [params.row]).map(x => parseInt(x, 10)).filter(x => x > 1);
  if (!rowsIn.length) return { success: false, error: 'Nothing to pick up.' };
  const isDrvCaller = (params.role || '').toString() === 'driver';
  // Driver: his own name. Admin/Fulfillment collecting it themselves: their role name shows in the timeline.
  const driver = isDrvCaller ? (params.authenticatedName || 'Driver').toString() : ((params.role || '').toString() === 'fulfillment' ? 'Fulfillment' : 'Admin');
  const who = isDrvCaller ? 'Driver ' + driver : driver;
  const ok = [], skipped = [];
  for (const row of rowsIn) {
    const rec = await loadEmbRec(row);
    if (!rec) { skipped.push({ row, error: 'Order not found.' }); continue; }
    const p = parseEmbValue(rec.machine_emb);
    const base = { row, orderNo: rec.order_no, sku: rec.sku };
    if (rec.mach_emb_person !== 'Abdullah') { skipped.push(Object.assign(base, { error: 'This piece is not for Abdullah.' })); continue; }
    if (isDrvCaller && rec.driver_name && rec.driver_name !== driver) { skipped.push(Object.assign(base, { error: 'Assigned to ' + rec.driver_name + ', not you.' })); continue; }
    let value = null, dir = '';
    if (['NEED', 'RED'].indexOf(p.code) !== -1) { value = `TRANSIT|${embStampNow()}|${driver}`; dir = 'to'; }
    else if (['DONE', 'GREEN'].indexOf(p.code) !== -1) { value = `BACK|${embStampNow()}|${driver}` + embDoneTail(rec.machine_emb); dir = 'back'; }
    else if (p.code === 'TRANSIT' || p.code === 'BACK') { skipped.push(Object.assign(base, { error: 'Already on the road' + (p.driver ? ' with ' + p.driver : '') + '.' })); continue; }
    else { skipped.push(Object.assign(base, { error: ['RCVD', 'WORK', 'PAUSE'].indexOf(p.code) !== -1 ? 'Abdullah is still working on this one.' : 'Not ready for the driver.' })); continue; }
    await sbUpdate('orders', rec.id, Object.assign({ machine_emb: value }, isDrvCaller && !rec.driver_name ? { driver_name: driver } : {}));
    logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'embroidery', dir === 'to' ? `${who} took it to Abdullah (machine embroidery)` : `${who} picked it up from Abdullah`, driver);
    pushShopifyUpdate(rec.order_no, dir === 'to' ? 'Machine embroidery — on the way to Abdullah' : 'Machine embroidery — on the way back from Abdullah');
    ok.push(Object.assign(base, { dir, value }));
  }
  if (ok.length) {
    if (ok[0].dir === 'to') notifyStaff('machemb', 'Abdullah', 'Pieces on the way', ok.length + ' piece' + (ok.length === 1 ? ' is' : 's are') + ' coming to you with ' + who + '.');
    else notifyRoles(['admin'], 'Pieces coming back', ok.length + ' piece' + (ok.length === 1 ? '' : 's') + ' from Abdullah — ' + who + ' is bringing ' + (ok.length === 1 ? 'it' : 'them') + ' back.');
  }
  return { success: true, ok, skipped };
}
// Abdullah (or admin) receives several pieces at once from the driver's list.
async function doEmbReceiveBatch(params) {
  const rowsIn = (Array.isArray(params.rows) ? params.rows : []).map(x => parseInt(x, 10)).filter(x => x > 1);
  if (!rowsIn.length) return { success: false, error: 'Nothing to receive.' };
  const ok = [], failed = [];
  for (const row of rowsIn) {
    const r = await routeAction('embReceive', Object.assign({}, params, { row, kind: 'mach' }));
    if (r && r.success) ok.push({ row, value: r.value }); else failed.push({ row, error: (r && r.error) || 'Failed' });
  }
  return { success: true, ok, failed };
}

async function doEmbReceive(params) {
  const ctx = await loadEmbOrder(params);
  if (ctx.error) return { success: false, error: ctx.error };
  if (ctx.cur.code === 'RCVD') return { success: true, already: true };
  if (ctx.kind === 'mach') {
    if (!ctx.person) return { success: false, error: 'The admin has not chosen Abdullah or Asif for this order yet.' };
    const isAdminCaller = ['admin', 'fulfillment'].indexOf((params.role || '').toString()) !== -1;
    // Abdullah receives what the driver brought (TRANSIT). Admin may receive on his behalf (pieces already at his desk before the driver flow).
    // Abdullah may also receive pieces the driver forgot to scan (still NEED) — the timeline notes it.
    const okFrom = ctx.person === 'Abdullah' ? ['TRANSIT', 'NEED', 'RED'] : ['SENT'];
    if (okFrom.indexOf(ctx.cur.code) === -1) {
      return { success: false, error: ctx.person === 'Asif' && ['NEED', 'RED'].indexOf(ctx.cur.code) !== -1 ? 'Waiting for the master or tailor to hand this to Asif first.' : ctx.person === 'Abdullah' && ['NEED', 'RED'].indexOf(ctx.cur.code) !== -1 ? 'The driver has not brought this to you yet — the driver scans it first.' : 'This order is not waiting to be received.' };
    }
    const mv = 'RCVD|' + embStampNow();
    await saveEmb(ctx, mv);   // Release 114: also stores the corrected person (ctx.fix)
    if (ctx.person === 'Abdullah' && ctx.cur.code !== 'TRANSIT' && !isAdminCaller) { try { logOrderEvent({ orderId: ctx.rec.id, orderNo: ctx.rec.order_no, sku: ctx.rec.sku }, 'embroidery', 'Abdullah received it directly — the driver did not scan the pickup', 'Abdullah'); } catch (e) {} }
    pushShopifyUpdate(ctx.rec.order_no, 'machine embroidery — received by ' + ctx.person);
    return embFixResult(ctx, { success: true, value: mv });
  }
  // Hand embroidery: Akil can receive as soon as the admin marked it needed (no waiting for the master to press a button).
  if (['NEED', 'RED', 'READY'].indexOf(ctx.cur.code) === -1) return { success: false, error: 'This order is not waiting to be received for hand embroidery.' };
  const value = 'RCVD|' + embStampNow();
  await saveEmb(ctx, value);
  if (ctx.cur.code !== 'READY') {
    // Handing over ends the master's cutting time, same as the master's own Ready button.
    try {
      const full = await loadEmbRec(parseRow(params));
      const mw = parseMasterWork(full && full.master_work);
      if (mw && (mw.st === 'WORK' || mw.st === 'PAUSE')) {
        const acc = (Number(mw.acc) || 0) + (mw.st === 'WORK' ? Math.max(0, Date.now() - Number(mw.run || Date.now())) : 0);
        await sbUpdate('orders', parseRow(params) - 2, { master_work: JSON.stringify(Object.assign({}, mw, { st: 'DONE', fin: new Date().toISOString(), acc, run: 0, reason: '' })) });
      }
    } catch (e) {}
  }
  pushShopifyUpdate(ctx.rec.order_no, 'hand embroidery — received');
  return { success: true, value };
}

async function doEmbStart(params) {
  const ctx = await loadEmbOrder(params);
  if (ctx.error) return { success: false, error: ctx.error };
  if (ctx.cur.code === 'WORK') return { success: true, already: true, person: ctx.person };
  const code = ctx.cur.code;
  if (ctx.kind === 'mach') {
    if (!ctx.person) return { success: false, error: 'The admin has not chosen Abdullah or Asif for this order yet.' };
    if (code !== 'RCVD') {
      return { success: false, error: ['NEED', 'RED', 'SENT'].indexOf(code) !== -1 ? 'Press Receive first, then Start.' : 'This order cannot be started right now.' };
    }
  } else {
    if (code !== 'RCVD') return { success: false, error: ['NEED', 'RED', 'READY'].indexOf(code) !== -1 ? 'Receive this order first (the master must have marked it ready).' : 'This order cannot be started right now.' };
    if (!ctx.person) return { success: false, error: 'Assign a person to this order before starting.' };
  }
  const value = `WORK|${embStampNow()}|0|${Date.now()}`;
  await saveEmb(ctx, value);   // Release 114: also stores the corrected person (ctx.fix)
  pushShopifyUpdate(ctx.rec.order_no, `${embKindWord(ctx.kind)} embroidery — working${ctx.person ? ' (' + ctx.person + ')' : ''}`);
  return embFixResult(ctx, { success: true, value });
}

async function doEmbPause(params) {
  const ctx = await loadEmbOrder(params);
  if (ctx.error) return { success: false, error: ctx.error };
  const reason = (params.reason || '').toString().trim();
  if (EMB_PAUSE_REASONS[ctx.kind].indexOf(reason) === -1) {
    return { success: false, error: 'Please choose a reason to pause.' };
  }
  if (ctx.cur.code !== 'WORK') return { success: false, error: 'Nothing is running to pause.' };
  const accum = ctx.cur.accumMs + (ctx.cur.runSince ? Date.now() - ctx.cur.runSince : 0);
  const value = `PAUSE|${embStampNow()}|${Math.round(accum)}|${reason}`;
  await saveEmb(ctx, value);   // Release 114: also stores the corrected person (ctx.fix)
  return embFixResult(ctx, { success: true, value });
}

async function doEmbResume(params) {
  const ctx = await loadEmbOrder(params);
  if (ctx.error) return { success: false, error: ctx.error };
  if (ctx.cur.code === 'WORK') return { success: true, already: true, person: ctx.person };
  if (ctx.cur.code !== 'PAUSE') return { success: false, error: 'This order is not paused.' };
  const value = `WORK|${embStampNow()}|${ctx.cur.accumMs}|${Date.now()}`;
  await saveEmb(ctx, value);   // Release 114: also stores the corrected person (ctx.fix)
  return embFixResult(ctx, { success: true, value });
}

async function doEmbFinish(params) {
  const ctx = await loadEmbOrder(params);
  if (ctx.error) return { success: false, error: ctx.error };
  if (ctx.cur.code !== 'WORK' && ctx.cur.code !== 'PAUSE') {
    return { success: false, error: 'Start this order before finishing it.' };
  }
  const total = ctx.cur.accumMs + (ctx.cur.code === 'WORK' && ctx.cur.runSince ? Date.now() - ctx.cur.runSince : 0);
  const value = `DONE|${embStampNow()}|${Math.round(total)}`;
  await saveEmb(ctx, value);   // Release 114: also stores the corrected person (ctx.fix)
  pushShopifyUpdate(ctx.rec.order_no, `${embKindWord(ctx.kind)} embroidery — done ✅`);
  const out = embFixResult(ctx, { success: true, value });
  if (ctx.kind === 'mach' && ctx.person === 'Asif') out.backTo = ctx.rec.tailor ? 'tailor ' + ctx.rec.tailor : 'master' + (ctx.rec.master ? ' ' + ctx.rec.master : '');
  else if (ctx.kind === 'mach') out.readyFor = 'admin to receive';
  else out.readyFor = 'master' + (ctx.rec.master ? ' ' + ctx.rec.master : '');
  return out;
}

// Gives the order back to the start of this desk's step. The timer for that
// attempt is dropped.
async function doEmbReturn(params) {
  const ctx = await loadEmbOrder(Object.assign({}, params, { _allowSplit: true }));
  if (ctx.error) return { success: false, error: ctx.error };
  if (['RCVD', 'WORK', 'PAUSE'].indexOf(ctx.cur.code) === -1 && !(ctx.kind === 'mach' && ctx.cur.code === 'SENT') && !(ctx.kind === 'hand' && ctx.cur.code === 'READY')) {
    return { success: false, error: 'Nothing to return — this order is not with you.' };
  }
  let value;
  if (ctx.kind === 'mach') value = (ctx.person === 'Asif' ? 'SENT|' : 'NEED|') + embStampNow();
  else value = 'READY|' + embStampNow();
  if (ctx.kind === 'hand') { await deleteHandParts(ctx.id); await sbUpdate('orders', ctx.id, { hand_emb: value, hand_emb_person: null }); }
  else await saveEmb(ctx, value);   // Release 114: the piece goes back under the desk that returned it, never under the wrong name again
  return embFixResult(ctx, { success: true, value });
}


// ============================================================
// HAND EMBROIDERY — SPLIT BETWEEN SEVERAL PEOPLE (table hand_emb_parts, see hand_emb_parts.sql)
// The desk (Akil) receives a piece and can either assign ONE person (old flow) or SPLIT it into parts, each
// with its own person, label (e.g. "Sleeves"), status and timer. The order's hand_emb text still drives every
// other screen: hand_emb_person = "Ali + Sara", state WORK while any part has started, DONE when all parts are done.
// ============================================================
const HAND_SEP = ' + ';
async function getHandParts(orderId) {
  try { return (await sbFetch('GET', `hand_emb_parts?order_id=eq.${orderId}&select=*&order=id.asc`)) || []; }
  catch (e) { return []; }
}
async function deleteHandParts(orderId) {
  try { await sbFetch('DELETE', `hand_emb_parts?order_id=eq.${orderId}`, undefined, { Prefer: 'return=minimal' }); } catch (e) {}
}
const handPartMs = p => Number(p.accum_ms || 0) + (p.status === 'working' && p.run_since ? Math.max(0, Date.now() - Number(p.run_since)) : 0);
function fmtHandPart(p) {
  return { id: p.id, row: Number(p.order_id) + 2, orderNo: p.order_no, sku: p.sku, person: p.person, label: p.label || '', status: p.status,
    accumMs: Number(p.accum_ms || 0), runSince: p.run_since ? Number(p.run_since) : 0, pauseReason: p.pause_reason || '',
    startedAt: p.started_at, finishedAt: p.finished_at, assignedBy: p.assigned_by || '' };
}
// Is the caller the hand desk (or admin)? Workers may only touch their own parts.
async function handCallerIsWorker(params) {
  const role = (params.role || '').toString(), nm = (params.authenticatedName || '').toString();
  if (role !== 'handemb' || !nm) return false;
  const workers = await getActiveStaffNames('handembworker');
  return workers.indexOf(nm) !== -1;
}
// Recomputes the order's hand_emb text + person string from its parts.
async function syncHandOrder(orderId, parts, actor) {
  parts = parts || await getHandParts(orderId);
  const names = []; parts.forEach(p => { if (names.indexOf(p.person) === -1) names.push(p.person); });
  const patch = { hand_emb_person: names.length ? names.join(HAND_SEP) : null };
  const started = parts.filter(p => p.started_at);
  const allDone = parts.length > 0 && parts.every(p => p.status === 'done');
  const first = started.length ? Math.min(...started.map(p => Date.parse(p.started_at))) : 0;
  const stamp = embStampNow();
  let done = false;
  if (allDone) {
    const last = Math.max(...parts.map(p => Date.parse(p.finished_at || p.started_at) || Date.now()));
    patch.hand_emb = `DONE|${stamp}|${Math.max(0, Math.round(last - first))}`; done = true;
  } else if (parts.some(p => p.status === 'working')) {
    patch.hand_emb = `WORK|${stamp}|0|${first || Date.now()}`;
  } else if (started.length) {
    patch.hand_emb = `PAUSE|${stamp}|${Math.max(0, Math.round(Date.now() - first))}|Parts paused`;
  }
  await sbUpdate('orders', orderId, patch);
  return { done, names };
}
async function handLoadOrder(row) {
  const rows = await sbFetch('GET', `orders?id=eq.${row - 2}&select=id,order_no,sku,hand_emb,hand_emb_person,is_done&limit=1`);
  return rows && rows[0];
}
async function doHandPartsList(params) {
  let parts = [];
  try {
    if (params.row) {
      parts = await getHandParts(parseRow(params) - 2);
    } else {
      const open = (await sbFetch('GET', `hand_emb_parts?status=neq.done&select=*&order=id.asc`)) || [];
      const ids = Array.from(new Set(open.map(p => p.order_id)));
      parts = open;
      if (ids.length) parts = parts.concat((await sbFetch('GET', `hand_emb_parts?status=eq.done&order_id=in.(${ids.join(',')})&select=*&order=id.asc`)) || []);
    }
  } catch (e) { return { success: true, parts: [], setupNeeded: true }; }
  return { success: true, parts: parts.map(fmtHandPart), now: Date.now() };
}
async function doHandSplit(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  if (await handCallerIsWorker(params)) return { success: false, error: 'Only the hand-embroidery desk can split an order.' };
  const rec = await handLoadOrder(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  const cur = parseEmbValue(rec.hand_emb), code = cur.code;
  if (['RCVD', 'WORK', 'PAUSE'].indexOf(code) === -1) return { success: false, error: 'Receive the order first.' };
  if ((await getHandParts(rec.id)).length) return { success: false, error: 'This order is already split — use "+ Add person".' };
  // Splitting work that already started: the person on it keeps their own running time, to the millisecond.
  const inProgress = code === 'WORK' || code === 'PAUSE';
  const curPerson = (rec.hand_emb_person || '').toString().trim();
  const workers = await getActiveStaffNames('handembworker');
  const list = Array.isArray(params.parts) ? params.parts : [];
  const seen = {};
  for (const p of list) {
    const person = (p.person || '').toString().trim();
    if (workers.indexOf(person) === -1) return { success: false, error: 'Unknown hand-embroidery person: ' + person };
    if (seen[person]) return { success: false, error: person + ' is listed twice.' };
    seen[person] = true;
  }
  if (list.length < 2) return { success: false, error: 'Pick at least two people to split between.' };
  if (inProgress && curPerson && !seen[curPerson]) return { success: false, error: curPerson + ' is already working on this piece — keep ' + curPerson + ' in the split (tap the parts they keep), then add the others.' };
  const by = (params.authenticatedName || params.role || '').toString();
  let carry = null;
  if (inProgress && curPerson) {
    const now = Date.now(), workedMs = cur.accumMs + (code === 'WORK' && cur.runSince ? Math.max(0, now - cur.runSince) : 0);
    // When did this person start? The order timeline has the "work started" moment; otherwise count back from now.
    let startedAt = null;
    try {
      const ev = await sbFetch('GET', `order_events?order_id=eq.${rec.id}&kind=eq.embroidery&text=like.${encodeURIComponent('Hand embroidery*work started*')}&select=at&order=at.desc&limit=1`);
      if (ev && ev[0] && ev[0].at) startedAt = ev[0].at;
    } catch (e) {}
    if (!startedAt || Date.parse(startedAt) > now - workedMs) startedAt = new Date(now - workedMs).toISOString();
    carry = code === 'WORK'
      ? { status: 'working', accum_ms: cur.accumMs, run_since: cur.runSince || now, started_at: startedAt, pause_reason: null }
      : { status: 'paused', accum_ms: cur.accumMs, run_since: null, started_at: startedAt, pause_reason: cur.reason || null };
  }
  try {
    await sbInsertMany('hand_emb_parts', list.map((p, i) => Object.assign({ order_id: rec.id, order_no: rec.order_no, sku: rec.sku, person: p.person.toString().trim(),
      label: (p.label || '').toString().trim().slice(0, 60) || ('Part ' + (i + 1)), status: 'assigned', assigned_by: by,
      accum_ms: 0, run_since: null, started_at: null, pause_reason: null },   // same keys on every row (bulk insert needs that)
      carry && p.person.toString().trim() === curPerson ? carry : {})));
  } catch (e) { return { success: false, error: 'Split needs the hand_emb_parts table — run hand_emb_parts.sql in Supabase first.' }; }
  await syncHandOrder(rec.id);
  logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'embroidery', `Hand embroidery split between ${list.map(p => p.person + ' (' + ((p.label || '').toString().trim() || 'part') + ')').join(', ')}`, by);
  pushShopifyUpdate(rec.order_no, `Hand embroidery — split between ${list.map(p => p.person).join(', ')}`);
  list.forEach(p => { if (!(carry && p.person.toString().trim() === curPerson)) notifyStaff('handembworker', p.person, 'Hand embroidery for you', 'Order ' + rec.order_no + ' — your part: ' + ((p.label || '').toString().trim() || 'part') + '.'); });
  if (carry) logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'embroidery', `Split while in progress — ${curPerson} keeps their time (${fmtWorkedMs(carry.accum_ms + (carry.run_since ? Date.now() - carry.run_since : 0))} so far)`, by);
  return { success: true, carried: !!carry };
}
async function doHandPartAdd(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  if (await handCallerIsWorker(params)) return { success: false, error: 'Only the hand-embroidery desk can add people.' };
  const rec = await handLoadOrder(row);
  if (!rec) return { success: false, error: 'Order not found.' };
  if (['RCVD', 'WORK', 'PAUSE'].indexOf(parseEmbValue(rec.hand_emb).code) === -1) return { success: false, error: 'This order is not in hand embroidery right now.' };
  const parts = await getHandParts(rec.id);
  if (!parts.length) return { success: false, error: 'This order is not split.' };
  const person = (params.person || '').toString().trim();
  if ((await getActiveStaffNames('handembworker')).indexOf(person) === -1) return { success: false, error: 'Unknown hand-embroidery person: ' + person };
  if (parts.some(p => p.person === person && p.status !== 'done')) return { success: false, error: person + ' already has an open part on this order.' };
  const by = (params.authenticatedName || params.role || '').toString();
  const label = (params.label || '').toString().trim().slice(0, 60) || ('Part ' + (parts.length + 1));
  await sbInsertOne('hand_emb_parts', { order_id: rec.id, order_no: rec.order_no, sku: rec.sku, person, label, status: 'assigned', assigned_by: by });
  await syncHandOrder(rec.id);
  logOrderEvent({ orderId: rec.id, orderNo: rec.order_no, sku: rec.sku }, 'embroidery', `Hand embroidery — ${person} added (${label})`, by);
  notifyStaff('handembworker', person, 'Hand embroidery for you', 'Order ' + rec.order_no + ' — your part: ' + label + '.');
  return { success: true };
}
async function handLoadPart(params) {
  const id = parseInt(params.partId, 10);
  if (!id) return { error: 'Invalid part.' };
  const rows = await sbFetch('GET', `hand_emb_parts?id=eq.${id}&select=*&limit=1`);
  const part = rows && rows[0];
  if (!part) return { error: 'Part not found.' };
  return { part };
}
async function doHandPartReassign(params) {
  if (await handCallerIsWorker(params)) return { success: false, error: 'Only the hand-embroidery desk can reassign.' };
  const r = await handLoadPart(params); if (r.error) return { success: false, error: r.error };
  const part = r.part;
  if (part.status === 'done') return { success: false, error: 'This part is already finished.' };
  const person = (params.person || '').toString().trim();
  if ((await getActiveStaffNames('handembworker')).indexOf(person) === -1) return { success: false, error: 'Unknown hand-embroidery person: ' + person };
  if (person === part.person) return { success: true };
  const parts = await getHandParts(part.order_id);
  if (parts.some(p => p.id !== part.id && p.person === person && p.status !== 'done')) return { success: false, error: person + ' already has an open part on this order.' };
  const by = (params.authenticatedName || params.role || '').toString();
  // a running timer is paused so the new person starts clean; time already worked stays with the part
  const patch = { person };
  if (part.status === 'working') { patch.accum_ms = handPartMs(part); patch.run_since = null; patch.status = 'paused'; patch.pause_reason = 'Reassigned'; }
  await sbUpdate('hand_emb_parts', part.id, patch);
  await syncHandOrder(part.order_id);
  logOrderEvent({ orderId: part.order_id, orderNo: part.order_no, sku: part.sku }, 'embroidery', `Hand embroidery part "${part.label}" moved from ${part.person} to ${person}`, by);
  return { success: true };
}
async function doHandPartRemove(params) {
  if (await handCallerIsWorker(params)) return { success: false, error: 'Only the hand-embroidery desk can remove a part.' };
  const r = await handLoadPart(params); if (r.error) return { success: false, error: r.error };
  const part = r.part;
  if (part.status !== 'assigned') return { success: false, error: 'Only a part that has not started can be removed.' };
  await sbFetch('DELETE', `hand_emb_parts?id=eq.${part.id}`, undefined, { Prefer: 'return=minimal' });
  const left = await getHandParts(part.order_id);
  if (!left.length) await sbUpdate('orders', part.order_id, { hand_emb_person: null });
  else await syncHandOrder(part.order_id, left);
  logOrderEvent({ orderId: part.order_id, orderNo: part.order_no, sku: part.sku }, 'embroidery', `Hand embroidery part "${part.label}" (${part.person}) removed`, (params.authenticatedName || params.role || '').toString());
  return { success: true };
}
async function doHandPartAct(action, params) {
  const r = await handLoadPart(params); if (r.error) return { success: false, error: r.error };
  const part = r.part;
  if (await handCallerIsWorker(params)) {
    if (part.person !== (params.authenticatedName || '').toString()) return { success: false, error: 'This part is assigned to ' + part.person + ', not you.' };
  }
  const order = await handLoadOrder(Number(part.order_id) + 2);
  if (!order || order.is_done) return { success: false, error: 'This order is not in hand embroidery any more.' };
  if (['RCVD', 'WORK', 'PAUSE'].indexOf(parseEmbValue(order.hand_emb).code) === -1) return { success: false, error: 'This order is not in hand embroidery right now.' };
  const nowIso = new Date().toISOString(), now = Date.now();
  let patch;
  if (action === 'handPartStart') {
    if (part.status !== 'assigned') return { success: false, error: 'This part has already started.' };
    patch = { status: 'working', started_at: nowIso, run_since: now, accum_ms: 0, pause_reason: null };
  } else if (action === 'handPartPause') {
    const reason = (params.reason || '').toString().trim();
    if (EMB_PAUSE_REASONS.hand.indexOf(reason) === -1) return { success: false, error: 'Please choose a reason to pause.' };
    if (part.status !== 'working') return { success: false, error: 'Nothing is running to pause.' };
    patch = { status: 'paused', accum_ms: handPartMs(part), run_since: null, pause_reason: reason };
  } else if (action === 'handPartResume') {
    if (part.status !== 'paused') return { success: false, error: 'This part is not paused.' };
    patch = { status: 'working', run_since: now, pause_reason: null };
  } else {
    if (part.status !== 'working' && part.status !== 'paused') return { success: false, error: 'Start this part before finishing it.' };
    patch = { status: 'done', accum_ms: handPartMs(part), run_since: null, finished_at: nowIso, pause_reason: null };
  }
  await sbUpdate('hand_emb_parts', part.id, patch);
  const sync = await syncHandOrder(part.order_id);
  const who = (params.authenticatedName || params.role || '').toString();
  if (action === 'handPartFinish') {
    logOrderEvent({ orderId: part.order_id, orderNo: part.order_no, sku: part.sku }, 'embroidery', `Hand embroidery part "${part.label}" finished by ${part.person} (${fmtWorkedMs(patch.accum_ms)})${sync.done ? ' — all parts done' : ''}`, who);
    if (sync.done) pushShopifyUpdate(part.order_no, 'hand embroidery — done ✅');
  }
  return { success: true, orderDone: sync.done };
}
function fmtWorkedMs(ms) { const m = Math.round(ms / 60000); return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm'; }

async function doUpdateHandEmb(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const value = params.value;

  if (value === 'CLEAR') {
    await sbUpdate('orders', row - 2, { hand_emb: null, hand_emb_person: null });
    await deleteHandParts(row - 2);   // Release 100
    return { success: true };
  }

  if (!/^(NEED|RED|GREEN|SKIP)\|/.test(value || '')) {
    return { success: false, error: 'Invalid hand embroidery value format.' };
  }
  const hpatch = { hand_emb: value, hand_emb_person: value.startsWith('RED|') ? ((params.person || '').toString() || null) : null };
  if (value.startsWith('GREEN|')) {   // Release 108: keep who did it and the working time
    const ex = ((await sbFetch('GET', `orders?id=eq.${row - 2}&select=hand_emb,hand_emb_person`)) || [])[0];
    if (ex) { hpatch.hand_emb = value.split('|').slice(0, 2).join('|') + embDoneTail(ex.hand_emb); hpatch.hand_emb_person = ex.hand_emb_person || null; }
  }
  await sbUpdate('orders', row - 2, hpatch);
  if (/^(NEED|RED|SKIP)\|/.test(value)) await deleteHandParts(row - 2);   // Release 100: a new round starts without old parts
  if (value.startsWith('NEED|')) notifyHandDesk('Hand embroidery needed', 'Order ' + (await getOrderNo(row)) + ' needs hand embroidery.');
  return { success: true };
}

// === R140 FULFILLMENT ASSIGN GUARD START
// Release 140 (Automation #54), Zeeshan 2026-12-31: "The option of choosing a master and tailor for the fulfillment should only come once the admin has
// selected an item is ready-made from factory or stock. If it is not, they should not get the option to edit."
// Fulfillment may change the master / tailor (updateMaster, updateTailor, masterReturn = unassign) ONLY on a line Admin marked Ready Made (Factory / Stock)
// WITH alteration. Exact marker (doUpdateFabric value 'Available' + rmTag): fabric_status === 'Available' AND fabric_source === 'RM:Stock' | 'RM:Factory'.
// Read from the database at the moment of the call, so a line Admin un-marked after Fulfillment opened the picker is refused. Other roles: no change.
const R140_FUL_ASSIGN_MSG = 'This line is not marked Ready Made (Factory / Stock) with alteration by Admin, so Fulfillment cannot change its master or tailor. Only Admin can. Reload to see the line as it is now.';
function r140IsRmAlt(rec) {
  return !!rec && rec.fabric_status === 'Available' && (rec.fabric_source === 'RM:Stock' || rec.fabric_source === 'RM:Factory');
}
async function r140FulAssignGuard(params) {
  if (!params || params.role !== 'fulfillment') return null;
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const rec = ((await sbFetch('GET', `orders?id=eq.${row - 2}&select=id,fabric_status,fabric_source&limit=1`)) || [])[0];
  if (!rec) return { success: false, error: 'Order not found.' };
  if (r140IsRmAlt(rec)) return null;
  return { success: false, adminOnly: true, notReadyMadeAlt: true, error: R140_FUL_ASSIGN_MSG };
}
async function r140FulAssign(params, handler) {
  const refused = await r140FulAssignGuard(params);
  return refused || handler(params);
}
// === R140 FULFILLMENT ASSIGN GUARD END

async function doUpdateMaster(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const master = (params.master || '').toString();
  const id = row - 2;

  if (master === '') {
    await sbUpdate('orders', id, { master: null, master_assigned_at: null, master_work: null, master_work: null });
    pushShopifyUpdate(await getOrderNo(row), 'Master unassigned');
    return { success: true };
  }
  const masters = await getActiveStaffNames('master');
  if (masters.indexOf(master) === -1) {
    return { success: false, error: 'Unknown master: ' + master };
  }
  const rec = (await loadEmbRec(row)) || { id, order_no: await getOrderNo(row) };
  return assignMasterToLine(rec, master, null, masters);
}
// Release 112: one place that gives a line to a master - the tracker's Master column (doUpdateMaster) and the Telegram
// order-slip bot share it. Same rules and side effects as before: the master must be on the active roster; a piece
// Abdullah still has for machine embroidery cannot get a master; master_assigned_at is set and master_work cleared;
// shop log line + push to the master. `extraPatch` lets the slip bot set the fabric status in the same update.
function masterBlockReason(rec) {
  if (rec && !rec.master && rec.mach_emb_person === 'Abdullah' && ['NEED', 'RED', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(parseEmbValue(rec.machine_emb).code) !== -1) {
    return 'Abdullah must finish the machine embroidery and the admin must receive it before a master is chosen.';
  }
  return '';
}
async function assignMasterToLine(rec, master, extraPatch, mastersKnown) {
  const masters = mastersKnown || await getActiveStaffNames('master');
  if (masters.indexOf(master) === -1) return { success: false, error: 'Unknown master: ' + master };
  const blocked = masterBlockReason(rec);
  if (blocked) return { success: false, error: blocked, embBlocked: { kind: 'mach' } };   // Release 121: the screen offers "Already received back"
  await sbUpdate('orders', rec.id, Object.assign({}, extraPatch || {}, { master, master_assigned_at: new Date().toISOString(), master_work: null }));
  pushShopifyUpdate(rec.order_no, `In cutting — assigned to Master: ${master}`);
  notifyStaff('master', master, 'New order to cut', 'Order ' + rec.order_no + ' is assigned to you.');
  return { success: true };
}

// ── MASTER CUTTING TIMER (scan to start / finish) ────────────────────────
// Stored as JSON in orders.master_work (needs: ALTER TABLE orders ADD COLUMN master_work text).
// {st:'WORK'|'PAUSE'|'DONE', start:iso, fin:iso, acc:ms, run:epochMs, reason, prev:ms (earlier attempts)}
function parseMasterWork(v) {
  try { const o = JSON.parse(v || '{}'); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
}
function mwTotal(w) {
  if (!w) return 0;
  return (Number(w.prev) || 0) + (Number(w.acc) || 0) + (w.st === 'WORK' && w.run ? Math.max(0, Date.now() - Number(w.run)) : 0);
}
const MASTER_RETURN_REASONS = ['Fabric damage', 'Fabric not available'];
const MW_HAND_REASON = 'With hand embroidery';
const MW_MACH_REASON = 'With machine embroidery';
const MACH_WITH = ['SENT', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'];
const MASTER_PAUSE_REASONS = ['Break', 'No Material', 'Need Fabric', 'Other'];
async function loadMasterCtx(params) {
  const row = parseRow(params);
  if (!row) return { error: 'Invalid row.' };
  const rec = await loadEmbRec(row);
  if (!rec) return { error: 'Order not found.' };
  if (!rec.master) return { error: 'No cutting master is assigned to this order yet.' };
  const role = (params.role || '').toString(), name = (params.authenticatedName || '').toString();
  if (role === 'master' && name && rec.master !== name) return { error: 'This order is assigned to master ' + rec.master + ', not you.' };
  return { rec, row, id: row - 2, w: parseMasterWork(rec.master_work) };
}
async function saveMw(ctx, w) {
  await sbUpdate('orders', ctx.id, { master_work: JSON.stringify(w) });
  return w;
}
async function doMasterStart(params) {
  const c = await loadMasterCtx(params); if (c.error) return { success: false, error: c.error };
  if (c.w.st === 'WORK') return { success: true, already: true, work: c.w };
  if (c.w.st === 'PAUSE') return doMasterResume(params);
  if (c.w.st === 'DONE') return { success: false, error: 'Cutting is already finished for this order.' };
  if (c.rec.mach_emb_person === 'Abdullah' && ['NEED', 'RED', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(parseEmbValue(c.rec.machine_emb).code) !== -1) {
    return { success: false, error: 'Abdullah must finish the machine embroidery and the admin must receive it first.', embBlocked: { kind: 'mach' } };   // Release 121
  }
  const w = await saveMw(c, { st: 'WORK', start: new Date().toISOString(), acc: 0, run: Date.now(), prev: Number(c.w.prev) || 0 });
  pushShopifyUpdate(c.rec.order_no, `Cutting started — Master ${c.rec.master}`);
  return { success: true, work: w, master: c.rec.master };
}
async function doMasterPause(params) {
  const c = await loadMasterCtx(params); if (c.error) return { success: false, error: c.error };
  const reason = (params.reason || '').toString().trim();
  if (!reason) return { success: false, error: 'Please choose a reason to pause.' };
  if (c.w.st !== 'WORK') return { success: false, error: 'The timer is not running.' };
  if (reason === MW_HAND_REASON) {
    // Master sends the piece to hand embroidery mid-cutting: the timer pauses until it comes back.
    const hc = parseEmbValue(c.rec.hand_emb).code;
    if (['NEED', 'RED'].indexOf(hc) === -1) return { success: false, error: 'This order does not need hand embroidery (or it is already with the hand desk).' };
    const w2 = Object.assign({}, c.w, { st: 'PAUSE', acc: (Number(c.w.acc) || 0) + Math.max(0, Date.now() - Number(c.w.run || Date.now())), run: 0, reason });
    await sbUpdate('orders', c.id, { master_work: JSON.stringify(w2), hand_emb: 'READY|' + embStampNow() });
    pushShopifyUpdate(c.rec.order_no, 'Hand embroidery — ready for Akil (master timer paused)');
    return { success: true, work: w2, master: c.rec.master, reason, sentToHand: true };
  }
  if (reason === MW_MACH_REASON) {
    if (c.rec.tailor) return { success: false, error: 'A tailor is already assigned — the tailor sends it to Asif after stitching.' };
    if (['NEED', 'RED'].indexOf(parseEmbValue(c.rec.machine_emb).code) === -1) return { success: false, error: 'This order does not need machine embroidery (or it is already with the machine desk).' };
    if (c.rec.mach_emb_person && c.rec.mach_emb_person !== 'Asif') return { success: false, error: 'Admin chose ' + c.rec.mach_emb_person + ', not Asif.' };
    const w3 = Object.assign({}, c.w, { st: 'PAUSE', acc: (Number(c.w.acc) || 0) + Math.max(0, Date.now() - Number(c.w.run || Date.now())), run: 0, reason });
    await sbUpdate('orders', c.id, { master_work: JSON.stringify(w3), machine_emb: 'SENT|' + embStampNow(), mach_emb_person: 'Asif' });
    pushShopifyUpdate(c.rec.order_no, 'Machine embroidery — with Asif (master timer paused)');
    return { success: true, work: w3, master: c.rec.master, reason, sentToMach: true };
  }
  const w = await saveMw(c, Object.assign({}, c.w, { st: 'PAUSE', acc: (Number(c.w.acc) || 0) + Math.max(0, Date.now() - Number(c.w.run || Date.now())), run: 0, reason }));
  return { success: true, work: w, master: c.rec.master, reason };
}
async function doMasterResume(params) {
  const c = await loadMasterCtx(params); if (c.error) return { success: false, error: c.error };
  if (c.w.st === 'WORK') return { success: true, already: true, work: c.w };
  if (c.w.st !== 'PAUSE') return { success: false, error: 'Nothing to resume.' };
  if (c.w.reason === ADMIN_STOP_REASON && (params.role || '') === 'master') return { success: false, error: 'The admin stopped this cutting — ask the admin to resume it.' };
  if (c.w.reason === MW_HAND_REASON && ['READY', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(parseEmbValue(c.rec.hand_emb).code) !== -1) {
    return { success: false, error: 'The piece is with hand embroidery — receive it back first, then resume.', embBlocked: { kind: 'hand' } };   // Release 121
  }
  if (c.w.reason === MW_MACH_REASON && MACH_WITH.indexOf(parseEmbValue(c.rec.machine_emb).code) !== -1) {
    return { success: false, error: 'The piece is with Asif — receive it back first, then resume.', embBlocked: { kind: 'mach' } };   // Release 121
  }
  const w = await saveMw(c, Object.assign({}, c.w, { st: 'WORK', run: Date.now(), reason: '' }));
  return { success: true, work: w, master: c.rec.master };
}
async function doMasterFinish(params) {
  const c = await loadMasterCtx(params); if (c.error) return { success: false, error: c.error };
  if (c.w.st === 'DONE') return { success: true, already: true, work: c.w };
  if (c.w.st !== 'WORK' && c.w.st !== 'PAUSE') return { success: false, error: 'Start cutting before finishing.' };
  if (c.w.reason === ADMIN_STOP_REASON && (params.role || '') === 'master') return { success: false, error: 'The admin stopped this cutting — ask the admin to resume it.' };
  if (['READY', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(parseEmbValue(c.rec.hand_emb).code) !== -1 && c.w.reason === MW_HAND_REASON) {
    return { success: false, error: 'The piece is with hand embroidery — receive it back first.', embBlocked: { kind: 'hand' } };   // Release 121
  }
  if (c.w.reason === MW_MACH_REASON && MACH_WITH.indexOf(parseEmbValue(c.rec.machine_emb).code) !== -1) {
    return { success: false, error: 'The piece is with Asif — receive it back first.', embBlocked: { kind: 'mach' } };   // Release 121
  }
  const acc = (Number(c.w.acc) || 0) + (c.w.st === 'WORK' ? Math.max(0, Date.now() - Number(c.w.run || Date.now())) : 0);
  const w = await saveMw(c, Object.assign({}, c.w, { st: 'DONE', fin: new Date().toISOString(), acc, run: 0, reason: '' }));
  pushShopifyUpdate(c.rec.order_no, `Cutting finished — Master ${c.rec.master}`);
  return { success: true, work: w, master: c.rec.master, totalMs: mwTotal(w) };
}
// Master cannot cut (fabric damaged / not available): order goes back to unassigned.
async function doMasterReturn(params) {
  const c = await loadMasterCtx(params); if (c.error) return { success: false, error: c.error };
  const reason = (params.reason || '').toString().trim();
  if (MASTER_RETURN_REASONS.indexOf(reason) === -1) return { success: false, error: 'Choose Fabric damage or Fabric not available.' };
  if (c.w.st === 'DONE') return { success: false, error: 'Cutting is already finished — it cannot be returned.' };
  const patch = { master: null, master_assigned_at: null, master_work: null, master_work: null,
    rework_note: `↩ Returned by master ${c.rec.master} — ${reason}. ${new Date().toLocaleString()}` };
  patch.fabric_status = reason === 'Fabric not available' ? 'Not Available' : null;
  await sbUpdate('orders', c.id, patch);
  pushShopifyUpdate(c.rec.order_no, `Returned by master — ${reason}`);
  return { success: true, master: c.rec.master, reason };
}

async function doUpdateTailor(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const tailor = (params.tailor || '').toString();
  const id = row - 2;
  { const g = await tailorReassignGuard(id, tailor); if (g) return g; }   // Release 126 (Automation #29)

  if (tailor === '') {
    await sbUpdate('orders', id, { tailor: null, tailor_assigned_at: null });
    pushShopifyUpdate(await getOrderNo(row), 'Tailor unassigned');
    return { success: true };
  }
  const tailors = await getActiveStaffNames('tailor');
  if (tailors.indexOf(tailor) === -1) {
    return { success: false, error: 'Unknown tailor: ' + tailor };
  }
  if ((params.role || '') === 'master') {
    const rec = await loadEmbRec(row);
    const mw = parseMasterWork(rec && rec.master_work);
    if (mw.st !== 'DONE') {
      return { success: false, error: mw.st === 'WORK' || mw.st === 'PAUSE' ? 'Finish your cutting first (scan the label again or tap Finish), then assign the tailor.' : 'Scan the label to start cutting first, then finish it before assigning the tailor.' };
    }
    const mc = rec ? parseEmbValue(rec.machine_emb).code : '';
    if (rec && rec.mach_emb_person === 'Abdullah' && ['NEED', 'RED', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(mc) !== -1) {
      return { success: false, error: 'Machine embroidery (Abdullah) must be finished and received by the admin first.', embBlocked: { kind: 'mach' } };   // Release 121
    }
    if (rec && rec.mach_emb_person === 'Asif' && !rec.tailor && ['SENT', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(mc) !== -1) {
      return { success: false, error: mc === 'DONE' || mc === 'GREEN' ? 'Receive the piece back from Asif first, then assign the tailor.' : 'Asif has this piece — wait until he finishes, then receive it.', embBlocked: { kind: 'mach' } };   // Release 121
    }
    const hc = rec ? parseEmbValue(rec.hand_emb).code : '';
    if (['NEED', 'RED', 'READY', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN'].indexOf(hc) !== -1) {
      return { success: false, error: hc === 'DONE' || hc === 'GREEN' ? 'Receive the item from hand embroidery first, then assign the tailor.' : 'This order needs hand embroidery first — scan it as ready, then receive it back before assigning a tailor.', embBlocked: { kind: 'hand' } };   // Release 121
    }
  }
  await sbUpdate('orders', id, { tailor, tailor_assigned_at: new Date().toISOString(), rework_note: null });
  pushShopifyUpdate(await getOrderNo(row), `With Tailor: ${tailor}`);
  notifyStaff('tailor', tailor, 'New job', 'Order ' + (await getOrderNo(row)) + ' is assigned to you.');
  return { success: true };
}

// === R126 REASSIGN GUARD START
// Release 126 (Automation #29, 17719 / 913): the tailor of a line cannot be changed or unassigned while ANOTHER tailor has an active or pending
// (waiting for QC) job on it - otherwise the order says one tailor while a different tailor's job gets approved and paid. Re-assigning the same
// tailor is always allowed. Returns null (allowed) or the error response. Callers: Orders edit modal, bulk edit (per row), master scan assign,
// MCP assign_tailor - each already shows / returns a per-row error without breaking the rest.
async function tailorReassignGuard(id, tailor) {
  const rec = ((await sbFetch('GET', `orders?id=eq.${id}&select=order_no,sku,tailor&limit=1`)) || [])[0];
  if (!rec || !rec.order_no || !rec.sku || (rec.tailor || '') === tailor) return null;
  const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(rec.order_no)}&sku=eq.${encodeURIComponent(rec.sku)}&status=in.(active,pending)&select=id,tailor,status`)) || [];
  const others = jobs.filter(j => j.tailor !== tailor), other = others[0];   // Release 146 (Automation #65): every blocking job is listed (blockedJobs)
  if (!other) return null;
  const st = other.status === 'pending' ? 'waiting for QC' : 'in progress';
  return { success: false, jobBlocked: { tailor: other.tailor, status: other.status }, blockedJobs: others.map(j => ({ id: j.id, tailor: j.tailor, status: j.status })),
    error: `Tailor ${other.tailor} has this order line ${st} — it cannot be ${tailor ? 'reassigned' : 'unassigned'} now. ` +
      (other.status === 'pending' ? 'Let QC approve / reject it first' : `Let ${other.tailor} finish it (then QC)`) + `, or ask the admin to cancel ${other.tailor}'s job (Workstation → Find job → Cancel).` };
}
// === R126 REASSIGN GUARD END

// === R146 ADMIN CANCEL-AND-REASSIGN START
// Release 146 (Automation #65), Zeeshan 2027-01-02 (live, as Admin): "Tailor Abid has this order line in progress — it cannot be unassigned now ..."
// Admin may unassign / reassign a tailor whose job on the line is active or waiting for QC: the app asks first (naming the tailor + status), and on
// "yes" sends cancelJob:true + cancelJobIds ("id:status" of EVERY job it showed). Here, in ONE action:
//   1. role must be admin (from the session, never from the browser); without the flag, or for any other role, doUpdateTailor runs exactly as
//      before (Release 126 guard -> jobBlocked + the old message), so an old frontend / Fulfillment / master / MCP assign_tailor stay blocked;
//   2. the blocking jobs are read again: if they are not exactly the ones Admin confirmed (a job finished, went to QC, a new one started) nothing is
//      changed and jobBlocked comes back with changed:true so the app asks again with the new status; if no job blocks any more (QC approved it
//      meanwhile) the assignment runs normally and nothing is cancelled;
//   3. the new tailor is checked BEFORE anything is cancelled (unknown tailor -> nothing changes);
//   4. each job is cancelled with the Workstation "Find job → Cancel" code (atelierCancelJobCore): cancelled, timer stopped, pay 0. If a cancel fails
//      the tailor is NOT changed (and the response says which job, if any, was already cancelled);
//   5. then the normal doUpdateTailor runs (timeline "Tailor unassigned — Abid's job (in progress) cancelled, no piece pay" with the actor via
//      describeAction). If that fails after the cancel, the response says so clearly (partial:true, cancelledJobs) — the job stays cancelled.
function r146Wants(params) { const v = params && params.cancelJob; return v === true || v === 'true' || v === 1 || v === '1'; }
function r146Keys(v) {
  const a = Array.isArray(v) ? v : (v == null ? '' : String(v)).split(',');
  return a.map(x => String(x).trim()).filter(Boolean).sort();
}
const r146Word = st => st === 'pending' ? 'waiting for QC' : 'in progress';
async function r146ReassignCheck(params) {
  if (params.role !== 'admin') return { success: false, error: 'Only the admin can do this.' };
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const g = await tailorReassignGuard(row - 2, (params.tailor || '').toString());
  return { success: true, jobBlocked: g && g.jobBlocked ? g.jobBlocked : null, blockedJobs: (g && g.blockedJobs) || [], message: g ? g.error : '' };
}
async function r146UpdateTailor(params) {
  if (!r146Wants(params)) return doUpdateTailor(params);
  const plain = Object.assign({}, params); delete plain.cancelJob; delete plain.cancelJobIds;
  if (params.role !== 'admin') return doUpdateTailor(plain);   // only Admin may cancel a tailor's job this way — others: exactly as before
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const tailor = (params.tailor || '').toString(), verb = tailor ? 'reassigned to ' + tailor : 'unassigned';
  const g = await tailorReassignGuard(row - 2, tailor);
  if (!g) return Object.assign(await doUpdateTailor(plain), { cancelledJobs: [] });   // nothing blocks any more (e.g. QC approved it meanwhile)
  if (!g.jobBlocked) return g;
  const jobs = g.blockedJobs || [];
  const want = r146Keys(params.cancelJobIds), have = jobs.map(j => j.id + ':' + j.status).sort();
  if (want.join(',') !== have.join(',')) {
    return Object.assign({}, g, { changed: true, error: 'The job on this line changed since you confirmed (now: ' +
      jobs.map(j => j.tailor + ' — ' + r146Word(j.status)).join(', ') + '). Nothing was changed — confirm again.' });
  }
  if (tailor && (await getActiveStaffNames('tailor')).indexOf(tailor) === -1) return { success: false, error: 'Unknown tailor: ' + tailor };
  const cancelled = [];
  for (const j of jobs) {
    let c;
    try { c = await atelierCancelJobCore({ jobId: j.id, role: params.role, authenticatedName: params.authenticatedName }, ` by the admin to ${tailor ? 'reassign the line to ' + tailor : 'unassign the tailor'} (was ${r146Word(j.status)}; no piece pay)`); }
    catch (e) { c = { success: false, error: e.message || String(e) }; }
    if (!c || !c.success) {
      return { success: false, partial: cancelled.length > 0, cancelledJobs: cancelled,
        error: `Could not cancel ${j.tailor}'s job (${(c && c.error) || 'unknown error'}). ` +
          (cancelled.length ? cancelled.map(x => x.tailor + "'s job").join(', ') + ' WAS cancelled (no pay). ' : '') + 'The tailor was NOT changed — reload and try again.' };
    }
    cancelled.push({ id: j.id, tailor: j.tailor, status: j.status });
  }
  let r;
  try { r = await doUpdateTailor(plain); } catch (e) { r = { success: false, error: e.message || String(e) }; }
  if (!r || !r.success) {
    return Object.assign({}, r, { success: false, partial: true, cancelledJobs: cancelled,
      error: `${cancelled.map(x => x.tailor + "'s job").join(', ')} WAS cancelled (no pay), but the tailor could not be ${verb}: ${(r && r.error) || 'unknown error'}. ` +
        'The job stays cancelled — save the tailor again.' });
  }
  return Object.assign(r, { cancelledJobs: cancelled });
}
// === R146 ADMIN CANCEL-AND-REASSIGN END

// ── DATA CLEANUP (admin): close stale / duplicate / mistaken orders without counting them as real production ──
const CLEANUP_REASONS = ['Duplicate order', 'Old / already delivered', 'Entered by mistake', 'Test order', 'Other'];
async function doDataCleanup(params) {
  if (params.role !== 'admin') return { success: false, error: 'Only the admin can do a data cleanup.' };
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const reason = (params.reason || '').toString().trim() || 'Other';
  const rec = await sbFetch('GET', 'orders?id=eq.' + (row - 2) + '&select=order_no,sku,is_done');
  if (!rec || !rec[0]) return { success: false, error: 'Order not found.' };
  const nowIso = new Date().toISOString();
  try {
    await sbUpdate('orders', row - 2, { is_done: true, done_at: nowIso, cleanup_at: nowIso, cleanup_by: (params.authenticatedName || 'admin'), cleanup_note: reason });
  } catch (e) {
    return { success: false, error: 'Run the data-cleanup SQL (cleanup_at / cleanup_by / cleanup_note columns) first.' };
  }
  logOrderEvent({ orderId: row - 2, orderNo: rec[0].order_no, sku: rec[0].sku }, 'admin', 'Data cleanup — ' + reason, actorOf(params));
  if (typeof qcStockHook === 'function') qcStockHook(row - 2, { source: 'Data cleanup (' + reason + ')', actor: actorOf(params) });   // Release 131: closed, not production → −1 if it was counted
  return { success: true, at: nowIso, reason };
}
async function doUndoCleanup(params) {
  if (params.role !== 'admin') return { success: false, error: 'Only the admin can undo a data cleanup.' };
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  await sbUpdate('orders', row - 2, { is_done: false, done_at: null, cleanup_at: null, cleanup_by: null, cleanup_note: null });
  if (typeof qcStockHook === 'function') qcStockHook(row - 2, { source: 'Undo cleanup', actor: actorOf(params) });   // Release 131
  return { success: true };
}

async function doMarkDone(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const id = row - 2;

  // Release 126: + sku / garment / master / notes / urgent so the tailor's pay job can be credited (blocks below unchanged)
  const rec = await sbFetch('GET', 'orders?id=eq.' + id + '&select=tailor,fabric_status,order_no,sku,garment_type,master,notes,urgent');
  const s = rec && rec[0];
  if (!s) return { success: false, error: 'Order not found.' };
  if (isReadyMadeStatus(s.fabric_status)) {
    return { success: false, error: 'Ready-made items must be scanned and approved by the supervisor.' };
  }
  if (!s.tailor) {
    return { success: false, error: 'Cannot mark Done — no tailor has been assigned yet.' };
  }
  await sbUpdate('orders', id, { is_done: true, done_at: new Date().toISOString() });
  pushShopifyUpdate(s.order_no, 'Production complete — Done ✅');
  // Release 126 (Automation #29): an ADMIN Mark Done pays the assigned tailor exactly once. Only admin / fulfillment (the roles that may also
  // approve in QC; role comes from the server session): tailor and inventory also hold markDone, and must not be able to pay a piece past QC.
  // A failure here never undoes the Done (reported back instead).
  let credit = null;
  if (MARK_DONE_CREDIT_ROLES.indexOf((params.role || '').toString()) !== -1) try { credit = await markDoneCreditTailor(s, (params.authenticatedName || params.role || 'admin').toString()); }
  catch (e) { console.error('Mark Done credit failed:', e.message); credit = { error: 'Marked Done, but the tailor pay job could not be recorded: ' + e.message }; }
  if (typeof qcStockHook === 'function') qcStockHook(id, { source: 'Mark Done', actor: (params.authenticatedName || params.role || '').toString(), jobId: credit && credit.jobId });   // Release 131: Done → +1
  return Object.assign({ success: true }, credit ? { credit } : {});
}
// === R126 MARK DONE CREDIT START
// Release 126 (Automation #29): before this, doMarkDone set is_done without any pay job, so the tailor earned nothing for the piece and their
// QC-rejected attempt stayed 'rework' (Danish M4, 18005 / 261). Now, after marking Done:
//   - an approved job already exists for this order_no+sku (any tailor)  -> nothing is created (no double pay; double Mark Done / retry safe);
//   - else the ASSIGNED tailor's latest active / pending / rework job for the line is approved (approved_at now, duration + reject history kept);
//   - else a new approved job is created for the assigned tailor (garment / master / notes from the order line, qty 1, no stitching time).
// approved_by = 'Mark Done (was rework|pending|active) by <name>' or 'Mark Done (new) by <name>' - that marker is how doUndoMarkDone finds and
// reverses ONLY this route's credit (never a normal QC approval, whose approved_by is the approver's name).
const MARK_DONE_CREDIT_ROLES = ['admin', 'fulfillment'];
async function markDoneCreditTailor(s, who) {
  if (!s.order_no || !s.sku || String(s.order_no).startsWith(SAMPLE_PREFIX)) return null;
  const sample = false;   // order lines only (samples have their own done flow) - passed explicitly to piecePayFor
  const line = `order_no=eq.${encodeURIComponent(s.order_no)}&sku=eq.${encodeURIComponent(s.sku)}`;
  const appr = (await sbFetch('GET', `atelier_jobs?${line}&status=eq.approved&select=id,tailor,approved_by&limit=1`)) || [];
  if (appr.length) return { alreadyPaid: true, tailor: appr[0].tailor, jobId: appr[0].id };
  const nowIso = new Date().toISOString();
  const settings = await getAtelierSettings();
  const cand = ((await sbFetch('GET', `atelier_jobs?${line}&tailor=eq.${encodeURIComponent(s.tailor)}&status=in.(active,pending,rework)&select=*&order=created_at.desc`)) || [])
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || (b.id - a.id));
  const j = cand[0];
  if (j) {
    const qty = Number(j.qty) || 1, rate = (settings.type_rates || {})[j.garment_type];
    const patch = { status: 'approved', approved_at: nowIso, approved_by: `${MARK_DONE_BY} (was ${j.status}) by ${who}`,
      pay_amount: settings.mode === 'trial' ? +(Number(rate || 0) * qty).toFixed(3) : null };   // same stored amount rule as doAtelierApproveJob
    if (j.status === 'active') {   // stop its timer: the piece is finished
      const accum = Number(j.accum_ms || 0) + (j.run_since ? Math.max(0, Date.now() - new Date(j.run_since).getTime()) : 0);
      Object.assign(patch, { accum_ms: accum, run_since: null, end_at: nowIso, duration_ms: accum });
    }
    await sbUpdate('atelier_jobs', j.id, patch);
    logLineEvent(s.order_no, s.sku, 'done', `Mark Done by ${who} — Tailor ${s.tailor} credited for this piece (${j.status} job approved, ${piecePayFor(j.garment_type, qty, sample).toFixed(3)} KD)`, who);
    return { credited: true, mode: 'approved-existing', was: j.status, tailor: s.tailor, jobId: j.id, amount: piecePayFor(j.garment_type, qty, sample) };
  }
  const model = atelierModelFromSku(s.sku), gt = s.garment_type || '';
  const rate = (settings.type_rates || {})[gt];
  const job = await sbInsertOne('atelier_jobs', {
    tailor: s.tailor, order_no: s.order_no, sku: s.sku, model, garment_type: gt, qty: 1, master: s.master || null, urgent: !!s.urgent, notes: s.notes || '',
    manual: false, status: 'approved', standard_min: (await getStandardMinutes(model, gt)) * 1, start_at: nowIso, end_at: nowIso, run_since: null, accum_ms: 0,
    approved_at: nowIso, approved_by: `${MARK_DONE_BY} (new) by ${who}`, pay_amount: settings.mode === 'trial' ? +(Number(rate || 0)).toFixed(3) : null });
  logLineEvent(s.order_no, s.sku, 'done', `Mark Done by ${who} — Tailor ${s.tailor} credited for this piece (no tailoring job existed, ${piecePayFor(gt, 1, sample).toFixed(3)} KD)`, who);
  return { credited: true, mode: 'created', tailor: s.tailor, jobId: job && job.id, amount: piecePayFor(gt, 1, sample) };
}
// Reverses only the Mark Done credit(s) for this order line: 'was rework' -> rework (pay_amount 0, like a reject), 'was pending' -> pending,
// 'was active' -> active (paused, time kept), 'new' -> the created job is deleted. QC-approved jobs are never touched.
async function markDoneUndoCredit(orderNo, sku) {
  if (!orderNo || !sku) return [];
  const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&sku=eq.${encodeURIComponent(sku)}&status=eq.approved&select=id,tailor,approved_by`)) || [];
  const undone = [];
  for (const j of jobs.filter(isMarkDoneCredit)) {
    const was = (String(j.approved_by).match(/^Mark Done \((?:was )?(\w+)\)/) || [])[1];
    if (was === 'new') await sbFetch('DELETE', `atelier_jobs?id=eq.${j.id}`, undefined, { Prefer: 'return=minimal' });
    else if (was === 'rework') await sbUpdate('atelier_jobs', j.id, { status: 'rework', approved_at: null, approved_by: null, pay_amount: 0 });
    else if (was === 'pending') await sbUpdate('atelier_jobs', j.id, { status: 'pending', approved_at: null, approved_by: null, pay_amount: null });
    else if (was === 'active') await sbUpdate('atelier_jobs', j.id, { status: 'active', approved_at: null, approved_by: null, pay_amount: null, end_at: null, duration_ms: null, run_since: null });
    else continue;
    undone.push({ jobId: j.id, tailor: j.tailor, was });
  }
  return undone;
}
// === R126 MARK DONE CREDIT END

// ── READY-MADE APPROVALS (supervisor) ────────────────────────────────────
// Ready-made pieces never get a tailor job, so they can't be finished by
// anyone but the supervisor: scan → Approve (marks Done) or Reject (sends it
// back to a tailor, a master, or the fabric step).
function readyMadeLabelOf(fabric) {
  return fabric === 'Ready Made - Found in Factory' ? 'Ready made (Factory)' : 'Ready made (Stock)';
}
function formatReadyMade(r) {
  return { row: r.id + 2, orderNo: r.order_no, sku: r.sku, garmentType: r.garment_type || '',
           fabric: readyMadeLabelOf(r.fabric_status), urgent: !!r.urgent };
}
async function doReadyMadeList() {
  const rows = (await sbFetch('GET', `orders?is_done=eq.false&fabric_status=like.${encodeURIComponent('Ready Made*')}&select=id,order_no,sku,garment_type,fabric_status,urgent&order=id.asc`)) || [];
  const [tailors, masters] = await Promise.all([getActiveStaffNames('tailor'), getActiveStaffNames('master')]);
  return { success: true, items: rows.map(formatReadyMade), tailors, masters };
}
// ---- Resolve a scanned label to ONE exact order line ----------------------
// A label's QR holds order number, SKU and the row id. The same order number
// can exist on several lines (different SKUs, or "-ex" remakes), so matching
// on the order number alone can open the WRONG line. Resolution order:
//   1) row id (unique) — accepted only if its order number (and SKU, when the
//      label has one) agree with what the label says;
//   2) order number + SKU;
//   3) order number alone — only when exactly ONE line has that number.
// Otherwise the scan is refused (ambiguous) instead of guessing.
async function resolveScannedLine(params) {
  const norm = v => (v == null ? '' : String(v)).trim().toLowerCase();
  const orderNo = (params.orderNo || '').toString().trim();
  const sku = (params.sku || '').toString().trim();
  const rowId = parseInt(params.row, 10);
  const id = rowId > 2 ? rowId - 2 : null;
  if (id) {
    const r = ((await sbFetch('GET', `orders?id=eq.${id}&select=id,order_no,sku,garment_type,fabric_status,is_done,tailor&limit=1`)) || [])[0];
    if (r && norm(r.order_no) === norm(orderNo) && (!sku || norm(r.sku) === norm(sku))) return { ok: true, rec: r };
    // row didn't agree with the label -> don't trust it, fall through to order+sku
  }
  if (!orderNo) return { ok: false, error: "Scanned code didn't contain an order number." };
  let q = `orders?order_no=eq.${encodeURIComponent(orderNo)}&select=id,order_no,sku,garment_type,fabric_status,is_done,tailor&order=id.asc&limit=50`;
  if (sku) q += `&sku=eq.${encodeURIComponent(sku)}`;
  const rows = (await sbFetch('GET', q)) || [];
  if (!rows.length) return { ok: false, error: 'Order "' + orderNo + '"' + (sku ? ' / SKU ' + sku : '') + ' not found.' };
  if (rows.length === 1) return { ok: true, rec: rows[0] };
  // Several rows share this order number (+SKU). Prefer the only one that is still open.
  const open = rows.filter(r => !r.is_done);
  if (sku && open.length === 1) return { ok: true, rec: open[0] };
  const list = rows.map(r => (r.sku || '—') + (r.is_done ? ' (done)' : '')).join(', ');
  return { ok: false, ambiguous: true,
    error: `Order ${orderNo} has ${rows.length} lines (SKU: ${list}). This label can't identify which one — scan the label that includes the SKU, or open it from the list.` };
}

async function doReadyMadeFindByCode(params) {
  const res = await resolveScannedLine(params);
  if (!res.ok) return { success: false, error: res.error };
  const rec = res.rec;
  if (!isReadyMadeStatus(rec.fabric_status)) return { success: false, notReadyMade: true, error: 'Not a ready-made order.' };
  if (rec.is_done) return { success: false, error: 'This ready-made order is already approved.' };
  const [tailors, masters] = await Promise.all([getActiveStaffNames('tailor'), getActiveStaffNames('master')]);
  return { success: true, item: formatReadyMade(rec), tailors, masters };
}
async function getPendingReadyMade(params) {
  const row = parseRow(params);
  if (!row) return { error: 'Invalid row.' };
  const rec = ((await sbFetch('GET', 'orders?id=eq.' + (row - 2) + '&select=id,order_no,fabric_status,is_done')) || [])[0];
  if (!rec) return { error: 'Order not found.' };
  if (!isReadyMadeStatus(rec.fabric_status)) return { error: 'This order is not a ready-made item.' };
  if (rec.is_done) return { error: 'This order is already approved.' };
  return { rec };
}
async function doReadyMadeApprove(params) {
  const chk = await getPendingReadyMade(params);
  if (chk.error) return { success: false, error: chk.error };
  await sbUpdate('orders', chk.rec.id, { is_done: true, done_at: new Date().toISOString(), rework_note: null });
  pushShopifyUpdate(chk.rec.order_no, 'Production complete — Done ✅');
  if (typeof qcStockHook === 'function') qcStockHook(chk.rec.id, { source: 'Ready-made approve', actor: (params.authenticatedName || params.role || '').toString() });   // Release 131: excluded unless "count ready-made" is on
  return { success: true };
}
async function doReadyMadeReject(params) {
  const chk = await getPendingReadyMade(params);
  if (chk.error) return { success: false, error: chk.error };
  const reason = (params.reason || '').toString();
  const person = (params.person || '').toString().trim();
  const approver = (params.authenticatedName || params.role || '').toString();
  const stamp = new Date().toLocaleString();
  const now = new Date().toISOString();
  // Leaves the ready-made status so the piece re-enters normal production.
  const base = { fabric_source: (chk.rec && chk.rec.fabric_status === 'Ready Made - Found in Factory') ? 'RM:Factory' : (chk.rec && chk.rec.fabric_status === 'Ready Made - Stock') ? 'RM:Stock' : null, fabric_purchase_status: null };
  let patch;
  if (reason === 'tailor') {
    if (!person) return { success: false, error: 'Please select the tailor number.' };
    if ((await getActiveStaffNames('tailor')).indexOf(person) === -1) return { success: false, error: 'Unknown tailor: ' + person };
    patch = Object.assign(base, { fabric_status: 'Available', tailor: person, tailor_assigned_at: now,
      rework_note: `⚠️ Ready-made rejected — Tailor's issue (${person}) — please redo. By ${approver}, ${stamp}.` });
  } else if (reason === 'master') {
    if (!person) return { success: false, error: 'Please select the master.' };
    if ((await getActiveStaffNames('master')).indexOf(person) === -1) return { success: false, error: 'Unknown master: ' + person };
    patch = Object.assign(base, { fabric_status: 'Available', master: person, master_assigned_at: now, master_work: null, tailor: null, tailor_assigned_at: null,
      rework_note: `⚠️ Ready-made rejected — Master's issue (${person}) — needs re-cut. By ${approver}, ${stamp}.` });
  } else if (reason === 'fabric') {
    // Back to the fabric-check step with "Remake" written on the order.
    patch = Object.assign(base, { fabric_status: null, master: null, master_assigned_at: null, master_work: null, tailor: null, tailor_assigned_at: null,
      rework_note: `⚠️ Remake — ready-made rejected (fabric). By ${approver}, ${stamp}.` });
  } else {
    return { success: false, error: 'Please choose Tailor, Master or Fabric.' };
  }
  await sbUpdate('orders', chk.rec.id, patch);
  return { success: true };
}

async function doUndoMarkDone(params) {
  // Admin-only escape hatch for orders accidentally marked Done (e.g. a
  // tailor scanned the wrong QR code) — puts it back to "not done" so it
  // can be scanned and completed for real. Not exposed to any other role.
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  await sbUpdate('orders', row - 2, { is_done: false, done_at: null });
  if (typeof qcStockHook === 'function') qcStockHook(row - 2, { source: 'Undo Done', actor: (params.authenticatedName || params.role || '').toString() });   // Release 131: −1 if it was counted
  // Release 126: also reverse the tailor pay credit that Mark Done recorded for this line (approved_by marker only - QC approvals untouched)
  let creditUndone = [];
  try { const r = ((await sbFetch('GET', `orders?id=eq.${row - 2}&select=order_no,sku&limit=1`)) || [])[0]; if (r) creditUndone = await markDoneUndoCredit(r.order_no, r.sku); }
  catch (e) { console.error('Undo Mark Done credit failed:', e.message); return { success: true, creditError: 'Order reopened, but the Mark Done pay credit could not be reversed: ' + e.message }; }
  return { success: true, creditUndone };
}

async function doDeleteOrder(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  // Release 131 (Automation #35): the line is wiped below — reverse its Factory piece first if one was counted (snapshot of the line)
  if (typeof qcStockHook === 'function') { try { const was = ((await sbFetch('GET', `orders?id=eq.${row - 2}&select=id,order_no,sku,is_done,cleanup_at,fabric_status,fabric_source&limit=1`)) || [])[0]; if (was) qcStockHook(was, { source: 'Delete order', actor: (params.authenticatedName || params.role || '').toString(), forceDesired: 0 }); } catch (e) { console.error('QC stock (delete):', e.message); } }
  await deleteHandParts(row - 2);   // Release 100: the row can be reused by a new order - its hand parts must not stay
  await sbUpdate('orders', row - 2, {
    sr_no: null, order_no: null, sku: null, fabric_status: null,
    fabric_name: null, fabric_made_in: null, garment_type: null, order_type: null,
    fabric_source: null, fabric_purchase_status: null,
    master: null, master_assigned_at: null, master_work: null, machine_emb: null, hand_emb: null,
    mach_emb_fabric: null, mach_emb_meters_sent: null, mach_emb_meters_received: null,
    tailor: null, tailor_assigned_at: null, remarks: null,
    is_done: false, done_at: null, notes: null,
    chest: null, sleeve: null, shoulder: null, armfit: null, length: null, size: null,
    urgent: false, urgent_due_date: null
  });
  return { success: true };
}


// === R141 NOTES READ-ONLY START
// Release 141 (Automation #55), Zeeshan 2026-12-31: "In the fulfillment section they shouldn't have the ability to change the notes" (order notes only;
// Shopify comments stay). Fulfillment may still save the other order details (updateOrderDetails) but only with the note exactly as stored: compared
// after line-ending normalisation + trim (the editor trims), and on a match the STORED note is written back unchanged. A save without a notes value
// keeps the stored note. orderNoteAdd / orderNoteDelete are refused in checkPermission. Admin, Inventory and every other caller: no change.
const R141_NOTE_MSG = 'Only Admin and Inventory can change the order note. Fulfillment can save the other details but must leave the note as it is. Reload to see the current note.';
function r141NoteNorm(v) { return String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim(); }
// === R141 NOTES READ-ONLY END

// Edit an order's details exactly as they were entered when it was added (used by the "needs alteration" flow).
async function doUpdateOrderDetails(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const GARMENT_TYPES = ['Abaya', 'Vest', 'Pant', 'Skirt', 'Dress', 'Bisht', 'Blouse', 'Jumpsuit'];
  const ORDER_TYPES = ['Simple', 'Hand Embroidery', 'Machine Embroidery'];
  const garmentType = (params.garmentType || '').toString().trim();
  const orderType = (params.orderType || '').toString().trim();
  if (GARMENT_TYPES.indexOf(garmentType) === -1) return { success: false, error: 'Please select a valid garment type.' };
  if (ORDER_TYPES.indexOf(orderType) === -1) return { success: false, error: 'Please select a valid order type.' };
  const urgent = (params.urgent === 'Yes');
  const urgentDate = urgent ? (params.urgentDate || '').toString() : '';
  if (urgent && !urgentDate) return { success: false, error: 'Urgent orders require a "Produce by" date.' };
  if (params.role === 'fulfillment') {   // Release 139 (Automation #53): the order type decides machine / hand embroidery — Admin only
    const cur = ((await sbFetch('GET', `orders?id=eq.${row - 2}&select=order_type,notes&limit=1`)) || [])[0];   // Release 141: + notes
    if (!cur) return { success: false, error: 'Order not found.' };
    if ((cur.order_type || 'Simple') !== orderType) return { success: false, adminOnly: true, error: 'Only Admin can change the order type (Simple / Machine / Hand embroidery).' };
    if (params.notes != null && r141NoteNorm(params.notes) !== r141NoteNorm(cur.notes)) return { success: false, adminOnly: true, notesReadOnly: true, error: R141_NOTE_MSG };   // Release 141 (Automation #55)
    params = Object.assign({}, params, { notes: cur.notes == null ? '' : String(cur.notes) });   // Release 141: the stored note is written back unchanged
  }
  const t = k => (params[k] || '').toString();
  await sbUpdate('orders', row - 2, {
    garment_type: garmentType, order_type: orderType, notes: t('notes'),
    chest: t('chest'), sleeve: t('sleeve'), shoulder: t('shoulder'), armfit: t('armfit'), length: t('length'), size: t('size'),
    urgent, urgent_due_date: urgentDate || null
  });
  const orderNo = await getOrderNo(row);
  logOrderEvent({ orderId: row - 2, orderNo }, 'edited', 'Order details edited for alteration', (params.authenticatedName || params.role || '').toString());
  return { success: true };
}

async function doUpdateUrgent(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const urgent = (params.urgent === 'Yes');
  const urgentDate = urgent ? (params.urgentDate || '').toString() : '';

  if (urgent && !urgentDate) {
    return { success: false, error: 'Urgent orders require a "Produce by" date.' };
  }
  await sbUpdate('orders', row - 2, { urgent, urgent_due_date: urgentDate || null });
  return { success: true };
}

// ============================================================
// DESIGN SAMPLES
// ============================================================
function buildSampleRowArray(rec, fabricsBySampleId) {
  const row = new Array(43).fill('');   // Release 121: + [41] piece pay amount (indices 0-40 unchanged) · Release 129 (Automation #32): + [42] reference picture flag (0-41 unchanged)
  if (!rec) return row;

  row[0] = rec.sr_no || '';
  row[1] = rec.name || '';
  row[2] = rec.created_at || '';
  row[3] = rec.code || '';
  row[4] = rec.type || '';
  row[5] = rec.fabric_color || '';
  row[6] = rec.master || '';
  row[7] = rec.machine_emb ? 'Yes' : '';
  row[8] = rec.hand_emb ? 'Yes' : '';

  const fabrics = fabricsBySampleId[rec.id] || {};
  for (let slot = 1; slot <= 6; slot++) {
    const base = 9 + (slot - 1) * 3;
    const f = fabrics[slot];
    row[base] = f ? (f.fabric_name || '') : '';
    row[base + 1] = f ? (f.fabric_color || '') : '';
    row[base + 2] = f && f.meters != null ? String(f.meters) : '';
  }

  row[27] = rec.lining_color || '';
  row[28] = rec.piping_color || '';
  row[29] = rec.tailor || '';
  row[30] = rec.tailor_started_at || '';
  row[31] = rec.tailor_ended_at || '';
  row[32] = rec.is_done ? 'Done' : '';
  row[33] = rec.mach_emb_person || '';
  row[34] = rec.mach_emb_status || '';
  row[35] = rec.hand_emb_person || '';
  row[36] = rec.hand_emb_status || '';
  row[37] = rec.pleats || '';
  row[38] = rec.pm_started_at || '';
  row[39] = rec.pm_ended_at || '';
  row[40] = rec.pm_work || '';
  row[41] = piecePayFor(rec.type || 'Abaya', 1, true);   // Release 121: what the tailor is paid for this sample (Release 135: Abaya / Bisht sample 1.500, other types 1.000)
  row[42] = (rec.has_ref_image || rec.ref_image) ? 'Yes' : '';   // Release 129 (Automation #32): 'Yes' = a reference picture exists - the FLAG only, never the picture (getSampleRefImage fetches it)
  return row;
}

async function doGetSamples() {
  const records = await sampleListRecords();   // Release 129 (Automation #32): every column the list uses, never ref_image (was sbSelectAll select=*)
  const refIds = await sampleRefImageIds();     // Release 129 (Automation #32): ids that have a reference picture (id only, cheap)
  const fabricRows = await sbSelectAll('sample_fabrics', 'id');

  const fabricsBySampleId = {};
  fabricRows.forEach(fr => {
    if (!fabricsBySampleId[fr.sample_id]) fabricsBySampleId[fr.sample_id] = {};
    fabricsBySampleId[fr.sample_id][fr.slot_no] = fr;
  });

  const byId = {};
  let maxId = 0;
  records.forEach(rec => {
    if (rec.ref_image || refIds.has(rec.id)) rec.has_ref_image = true;   // Release 129 (Automation #32): flag only -
    delete rec.ref_image;                                                // the picture itself never travels with the polled list
    byId[rec.id] = rec;
    if (rec.id > maxId) maxId = rec.id;
  });

  const data = [new Array(37).fill('')];
  for (let id = 1; id <= maxId; id++) {
    data.push(buildSampleRowArray(byId[id], fabricsBySampleId));
  }
  return { success: true, data };
}

// ============================================================
// Release 129 (Automation #32): REFERENCE PICTURE on a design sample.
// Stored as a data URL in design_samples.ref_image (text). Until Zeeshan runs
//   alter table design_samples add column if not exists ref_image text;
// everything degrades like the pleats column: the sample still saves, the picture is simply not stored, and the
// response says refImageSaved:false so the screen can warn. After the column exists it works with no new deploy.
// getSamples (polled) NEVER carries the picture - only row[42] = 'Yes'; the picture is fetched on demand by getSampleRefImage.
// ============================================================
const REF_IMAGE_MAX_BYTES = 1.5 * 1024 * 1024;   // decoded size cap; the tracker compresses to ~1600px JPEG (a few hundred KB) before upload
// Columns the sample list uses (buildSampleRowArray) - add a column here if buildSampleRowArray starts reading a new one.
const SAMPLE_LIST_COLS = 'id,sr_no,name,created_at,code,type,fabric_color,master,machine_emb,hand_emb,lining_color,piping_color,tailor,tailor_started_at,tailor_ended_at,is_done,mach_emb_person,mach_emb_status,hand_emb_person,hand_emb_status,pleats,pm_started_at,pm_ended_at,pm_work';
// Validate an uploaded picture. Empty / null / undefined -> { ok: true, value: null } (no picture).
// Anything else must be data:image/(jpeg|png|webp);base64,<payload>, decode to at most REF_IMAGE_MAX_BYTES and start with that
// format's real file signature - otherwise { ok: false, error } with a message the designer can act on.
function parseRefImage(v) {
  if (v === undefined || v === null || v === '') return { ok: true, value: null };
  const bad = { ok: false, error: 'The reference picture is not a valid JPG, PNG or WebP image - please choose the picture again.' };
  const big = { ok: false, error: 'The reference picture is too large (max 1.5 MB) - please choose a smaller picture.' };
  if (typeof v !== 'string') return bad;
  if (v.length > Math.ceil(REF_IMAGE_MAX_BYTES / 3) * 4 + 64) return big;
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m || m[2].length % 4 !== 0) return bad;
  const b64 = m[2], bytes = b64.length / 4 * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
  if (bytes > REF_IMAGE_MAX_BYTES) return big;
  const head = Buffer.from(b64.slice(0, 24), 'base64');
  const sig = { jpeg: h => h[0] === 0xFF && h[1] === 0xD8 && h[2] === 0xFF,
    png: h => h.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])),
    webp: h => h.slice(0, 4).toString('latin1') === 'RIFF' && h.slice(8, 12).toString('latin1') === 'WEBP' };
  if (head.length < 12 || !sig[m[1]](head)) return bad;
  return { ok: true, value: v };
}
// The sample list without ref_image. If one of SAMPLE_LIST_COLS is missing in the database (an older SQL file not run), PostgREST
// refuses the explicit list - fall back to select=* exactly as before (doGetSamples then drops ref_image before building rows).
async function sampleListRecords() {
  try {
    const all = [];
    for (let offset = 0; ; offset += 1000) {
      const page = (await sbFetch('GET', 'design_samples?select=' + SAMPLE_LIST_COLS + '&order=id.asc&limit=1000&offset=' + offset)) || [];
      all.push(...page);
      if (page.length < 1000) break;
    }
    return all;
  } catch (e) { return sbSelectAll('design_samples', 'id'); }
}
// Ids of samples that have a reference picture (id column only). ref_image column not added yet -> none.
async function sampleRefImageIds() {
  const ids = new Set();
  try {
    for (let offset = 0; ; offset += 1000) {
      const page = (await sbFetch('GET', 'design_samples?select=id&ref_image=not.is.null&order=id.asc&limit=1000&offset=' + offset)) || [];
      page.forEach(r => ids.add(r.id));
      if (page.length < 1000) break;
    }
  } catch (e) { /* ref_image column not added yet */ }
  return ids;
}
// { row } -> { success, found, dataUrl }. Gate: every role that can getSamples except driver (checkPermission).
async function doGetSampleRefImage(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  let rec;
  try { rec = ((await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=id,ref_image&limit=1`)) || [])[0]; }
  catch (e) { return { success: true, found: false }; }   // ref_image column not added yet -> no picture
  if (!rec || !rec.ref_image) return { success: true, found: false };
  return { success: true, found: true, dataUrl: rec.ref_image };
}
// { row, refImage } -> add / replace; { row, refImage: null } (or '') -> remove. Admin: any sample. Designer: only samples whose
// designer name equals the logged-in name (from the session, never the browser's word). Every other role is refused (also by
// ROLE_PERMISSIONS). Same picture validation as addSample.
async function doSetSampleRefImage(params) {
  const role = (params.role || '').toString(), me = (params.authenticatedName || '').toString();
  if (role !== 'admin' && role !== 'designer') return { success: false, error: 'Only the designer or admin can change the reference picture.' };
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  if (!Object.prototype.hasOwnProperty.call(params, 'refImage')) return { success: false, error: 'No picture sent.' };
  const img = parseRefImage(params.refImage);
  if (!img.ok) return { success: false, error: img.error };
  const rec = ((await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=id,name&limit=1`)) || [])[0];
  if (!rec) return { success: false, error: 'Sample not found.' };
  if (role === 'designer' && (!me || rec.name !== me)) return { success: false, error: 'You can only change the picture on your own samples.' };
  try { await sbUpdate('design_samples', rec.id, { ref_image: img.value }); }
  catch (e) { return { success: false, refImageSaved: false, error: 'Reference pictures are not switched on yet - ask the admin to run the ref_image SQL in Supabase.' }; }
  return { success: true, hasRefImage: !!img.value };
}

async function doAddSample(params) {
  const name = (params.name || '').toString().trim();
  const code = (params.code || '').toString().trim();
  const type = (params.type || '').toString().trim();

  const designers = await getActiveStaffNames('designer');
  if (designers.indexOf(name) === -1) return { success: false, error: 'Unknown designer: ' + name };
  if (!code || !type) return { success: false, error: 'Code and Type are required.' };

  const master = (params.master || '').toString().trim();
  const patternMasters = await getActiveStaffNames('patternmaster');
  if (patternMasters.indexOf(master) === -1) {
    return { success: false, error: 'Unknown pattern master: ' + master };
  }

  const fabricColor = (params.fabricColor || '').toString();
  const machEmb = (params.machEmb === 'Yes');
  const handEmb = (params.handEmb === 'Yes');
  const liningColor = (params.liningColor || '').toString();
  const pipingColor = (params.pipingColor || '').toString();

  let machEmbPerson = null;
  if (machEmb) {
    machEmbPerson = (params.machEmbPerson || '').toString().trim();
    const machStaff = await getActiveStaffNames('machemb');
    if (machStaff.indexOf(machEmbPerson) === -1) {
      return { success: false, error: 'Please pick who should do the machine embroidery.' };
    }
  }
  let handEmbPerson = null;
  if (handEmb) {
    handEmbPerson = (params.handEmbPerson || '').toString().trim();
    const handStaff = (await getActiveStaffNames('handemb')).concat(await getActiveStaffNames('handembworker'));
    if (handStaff.indexOf(handEmbPerson) === -1) {
      return { success: false, error: 'Please pick who should do the hand embroidery.' };
    }
  }

  const fabricSlots = [];
  let hasAnyFabric = false;
  for (let i = 1; i <= MAX_FABRIC_SLOTS; i++) {
    const fabric = (params['fabric' + i] || '').toString();
    const color = (params['fabricColor' + i] || '').toString();
    const meters = (params['meters' + i] || '').toString();
    if (fabric || color || meters) hasAnyFabric = true;
    fabricSlots.push({
      slot_no: i, fabric_name: fabric || null, fabric_color: color || null,
      meters: meters ? (parseFloat(meters) || null) : null
    });
  }
  if (!hasAnyFabric) return { success: false, error: 'At least one fabric is required.' };
  // Release 129 (Automation #32): an invalid picture rejects the WHOLE save (nothing is written), so the designer fixes it while
  // the typed details are still on screen. No picture -> exactly as before.
  const refImg = parseRefImage(params.refImage);
  if (!refImg.ok) return { success: false, error: refImg.error };

  const srNo = (await sbGetMaxId('design_samples')) + 1;

  const sampleRec = {
    sr_no: srNo, name, code, type, fabric_color: fabricColor,
    master, machine_emb: machEmb, hand_emb: handEmb,
    mach_emb_person: machEmbPerson, hand_emb_person: handEmbPerson,
    lining_color: liningColor, piping_color: pipingColor
  };
  const pleats = (params.pleats || '').toString().trim();
  let created;
  // Release 129 (Automation #32): with a picture, first try the insert WITH ref_image (pleats fallback kept inside); if that fails
  // (ref_image column not added yet) save the sample exactly as before, without the picture, and answer refImageSaved:false.
  let refImageSaved = false;
  if (refImg.value) {
    const withImg = Object.assign({ ref_image: refImg.value }, sampleRec);
    try {
      if (pleats) {
        try { created = await sbInsertOne('design_samples', Object.assign({ pleats }, withImg)); }
        catch (e) { created = await sbInsertOne('design_samples', withImg); } // pleats column not added yet
      } else created = await sbInsertOne('design_samples', withImg);
      refImageSaved = true;
    } catch (e) { created = null; } // ref_image column not added yet -> the unchanged save below
  }
  if (!created) {   // Release 129 (Automation #32): no picture (or it could not be stored) -> the pre-Release 129 save, unchanged
    if (pleats) {
      try { created = await sbInsertOne('design_samples', Object.assign({ pleats }, sampleRec)); }
      catch (e) { created = await sbInsertOne('design_samples', sampleRec); } // pleats column not added yet
    } else created = await sbInsertOne('design_samples', sampleRec);
  }

  const slotsToInsert = fabricSlots
    .filter(f => f.fabric_name || f.fabric_color || f.meters != null)
    .map(f => Object.assign({ sample_id: created.id }, f));
  if (slotsToInsert.length) await sbInsertMany('sample_fabrics', slotsToInsert);

  if (refImg.value) return { success: true, row: created.id + 1, srNo, refImageSaved };   // Release 129 (Automation #32)
  return { success: true, row: created.id + 1, srNo };
}

async function doAssignSampleMaster(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const master = (params.master || '').toString();
  // Assigning, re-assigning (even the same person) or unassigning always resets the pattern timer,
  // so the pattern master starts fresh by scanning.
  const resetPm = async () => {
    try { await sbUpdate('design_samples', row - 1, { pm_started_at: null, pm_ended_at: null, pm_work: null }); }
    catch (e) { try { await sbUpdate('design_samples', row - 1, { pm_started_at: null, pm_ended_at: null }); } catch (e2) {} }
  };
  if (!master) {
    await sbUpdate('design_samples', row - 1, { master: null });
    await resetPm();
    return { success: true, unassigned: true };
  }
  const patternMasters = await getActiveStaffNames('patternmaster');
  if (patternMasters.indexOf(master) === -1) {
    return { success: false, error: 'Unknown pattern master: ' + master };
  }
  await sbUpdate('design_samples', row - 1, { master });
  await resetPm();
  notifyStaff('patternmaster', master, 'New sample pattern', 'A sample is assigned to you.');
  return { success: true };
}

async function doStartSamplePattern(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const rec = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=*&limit=1`);
  const r = rec && rec[0];
  if (!r) return { success: false, error: 'Sample not found.' };
  if (params.role === 'patternmaster' && params.authenticatedName && r.master !== params.authenticatedName) return { success: false, error: 'This sample is assigned to ' + r.master + '.' };
  if (r.pm_started_at) return { success: true, already: true };
  const nowIso = new Date().toISOString();
  try { await sbUpdate('design_samples', row - 1, { pm_started_at: nowIso, pm_work: JSON.stringify({ st: 'WORK', acc: 0, run: Date.now(), reason: '' }) }); }
  catch (e) {
    try { await sbUpdate('design_samples', row - 1, { pm_started_at: nowIso }); }
    catch (e2) { return { success: false, error: 'Run the SQL to add the pattern timer columns first (sku/pleats SQL file).' }; }
  }
  return { success: true };
}
// ── Pattern master timer: start / pause / resume / finish, the same way as the cutting masters ──
function pmParse(r) {
  try { const w = JSON.parse(r.pm_work || 'null'); if (w && w.st) return w; } catch (e) {}
  if (!r.pm_started_at) return { st: '' };
  const st = Date.parse(r.pm_started_at);
  if (r.pm_ended_at) return { st: 'DONE', acc: Math.max(0, Date.parse(r.pm_ended_at) - st), run: 0 };
  return { st: 'WORK', acc: 0, run: st }; // started before pause/finish existed
}
async function pmLoad(params) {
  const row = parseRow(params);
  if (!row) return { error: 'Invalid row.' };
  const rec = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=*&limit=1`);
  const r = rec && rec[0];
  if (!r) return { error: 'Sample not found.' };
  if (params.role === 'patternmaster' && params.authenticatedName && r.master !== params.authenticatedName) return { error: 'This sample is assigned to ' + r.master + '.' };
  return { row, r, w: pmParse(r) };
}
async function pmSave(row, w, extra) {
  try { await sbUpdate('design_samples', row - 1, Object.assign({ pm_work: JSON.stringify(w) }, extra || {})); return null; }
  catch (e) { return { success: false, error: 'Run pattern_timer.sql in Supabase first (adds design_samples.pm_work).' }; }
}
async function doSamplePmPause(params) {
  const c = await pmLoad(params); if (c.error) return { success: false, error: c.error };
  const reason = (params.reason || '').toString().trim();
  if (MASTER_PAUSE_REASONS.indexOf(reason) === -1 && reason !== 'Paused by admin' && reason !== 'Stopped by admin') return { success: false, error: 'Please choose a reason to pause.' };
  if (c.w.st !== 'WORK') return { success: false, error: 'The pattern is not running.' };
  const w = { st: 'PAUSE', acc: (+c.w.acc || 0) + Math.max(0, Date.now() - (+c.w.run || Date.now())), run: 0, reason };
  return (await pmSave(c.row, w)) || { success: true, w };
}
async function doSamplePmResume(params) {
  const c = await pmLoad(params); if (c.error) return { success: false, error: c.error };
  if (c.w.st === 'WORK') return { success: true, already: true };
  if (c.w.st !== 'PAUSE') return { success: false, error: 'The pattern is not paused.' };
  if (c.w.reason === 'Stopped by admin' && params.role === 'patternmaster') return { success: false, error: 'The admin stopped this pattern — ask the admin to resume it.' };
  const w = { st: 'WORK', acc: +c.w.acc || 0, run: Date.now(), reason: '' };
  return (await pmSave(c.row, w)) || { success: true, w };
}
async function doSamplePmFinish(params) {
  const c = await pmLoad(params); if (c.error) return { success: false, error: c.error };
  if (c.w.st === 'DONE') return { success: true, already: true };
  if (c.w.st !== 'WORK' && c.w.st !== 'PAUSE') return { success: false, error: 'Scan to start the pattern first.' };
  if (c.w.reason === 'Stopped by admin' && params.role === 'patternmaster') return { success: false, error: 'The admin stopped this pattern — ask the admin to resume it.' };
  const acc = (+c.w.acc || 0) + (c.w.st === 'WORK' ? Math.max(0, Date.now() - (+c.w.run || Date.now())) : 0);
  const w = { st: 'DONE', acc, run: 0, reason: '' };
  return (await pmSave(c.row, w, { pm_ended_at: new Date().toISOString() })) || { success: true, w, totalMs: acc };
}

async function doAssignSampleTailor(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const tailor = (params.tailor || '').toString();
  if (!tailor) {
    // Unassign: clear the tailor and drop any unfinished Workstation job on this sample.
    try {
      const prev = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=code&limit=1`);
      const code = prev && prev[0] && prev[0].code;
      if (code) {
        const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(SAMPLE_PREFIX + code)}&status=eq.active&select=id`)) || [];
        for (const j of jobs) await sbFetch('DELETE', `atelier_jobs?id=eq.${j.id}`, undefined, { Prefer: 'return=minimal' });
      }
    } catch (e) {}
    await sbUpdate('design_samples', row - 1, { tailor: null, tailor_started_at: null });
    return { success: true, unassigned: true };
  }
  const sampleTailors = await getActiveStaffNames('tailor');
  if (sampleTailors.indexOf(tailor) === -1) {
    return { success: false, error: 'Unknown tailor: ' + tailor };
  }
  if (params.role === 'patternmaster') {
    const pr = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=*&limit=1`);
    const w = pr && pr[0] ? pmParse(pr[0]) : { st: '' };
    if (w.st === 'WORK' || w.st === 'PAUSE') return { success: false, error: 'Finish your pattern first (scan the label again or tap Finish), then assign the tailor.' };
    if (!w.st && pr && pr[0] && !pr[0].tailor) return { success: false, error: 'Scan the label to start the pattern, then finish it before assigning the tailor.' };
  }
  const nowIso = new Date().toISOString();
  // Reassigning: drop any unfinished Workstation job the previous tailor had on this sample.
  try {
    const prev = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=code,tailor&limit=1`);
    const p = prev && prev[0];
    if (p && p.tailor && p.tailor !== tailor && p.code) {
      const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(SAMPLE_PREFIX + p.code)}&status=eq.active&select=id`)) || [];
      for (const j of jobs) await sbFetch('DELETE', `atelier_jobs?id=eq.${j.id}`, undefined, { Prefer: 'return=minimal' });
    }
  } catch (e) {}
  await sbUpdate('design_samples', row - 1, { tailor, tailor_started_at: nowIso });
  notifyStaff('tailor', tailor, 'New sample', 'A sample is assigned to you.');
  try {
    const pe = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=pm_started_at,pm_ended_at,pm_work&limit=1`);
    const p0 = pe && pe[0];
    if (p0 && p0.pm_started_at && !p0.pm_ended_at) { // admin assigned while the pattern was still running: close it here
      const w = pmParse(p0), acc = (+w.acc || 0) + (w.st === 'WORK' ? Math.max(0, Date.now() - (+w.run || Date.now())) : 0);
      await sbUpdate('design_samples', row - 1, { pm_ended_at: nowIso, pm_work: JSON.stringify({ st: 'DONE', acc, run: 0, reason: '' }) });
    }
  } catch (e) {
    try { await sbUpdate('design_samples', row - 1, { pm_ended_at: nowIso }); } catch (e2) { /* column not added yet */ }
  }
  return { success: true };
}

async function doSendSampleEmb(params) {
  // Tailor sends a cut piece out for machine/hand embroidery. Only makes
  // sense for a sample that actually needs it and has someone assigned.
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const kind = (params.kind || '').toString();
  if (kind !== 'mach' && kind !== 'hand') return { success: false, error: 'Invalid embroidery kind.' };
  const id = row - 1;

  const personCol = kind === 'mach' ? 'mach_emb_person' : 'hand_emb_person';
  const rec = await sbFetch('GET', `design_samples?id=eq.${id}&select=${personCol}`);
  const person = rec && rec[0] ? rec[0][personCol] : null;
  if (!person) {
    return { success: false, error: 'This sample has no ' + (kind === 'mach' ? 'machine' : 'hand') + ' embroidery person assigned.' };
  }

  const statusCol = kind === 'mach' ? 'mach_emb_status' : 'hand_emb_status';
  await sbUpdate('design_samples', id, { [statusCol]: 'RED|' + new Date().toLocaleString('en-GB', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' }) });
  notifyStaff(kind === 'mach' ? 'machemb' : 'handemb', person, 'Sample for you', 'A sample was sent to you for ' + (kind === 'mach' ? 'machine' : 'hand') + ' embroidery.');
  return { success: true };
}

async function doReceiveSampleEmb(params) {
  // The assigned machine/hand embroidery person marks their part finished
  // and hands it back to the tailor. Checked against the person actually
  // assigned so one embroidery worker can't clear someone else's queue.
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const kind = (params.kind || '').toString();
  if (kind !== 'mach' && kind !== 'hand') return { success: false, error: 'Invalid embroidery kind.' };
  const id = row - 1;
  const name = (params.authenticatedName || '').toString();

  const personCol = kind === 'mach' ? 'mach_emb_person' : 'hand_emb_person';
  const rec = await sbFetch('GET', `design_samples?id=eq.${id}&select=${personCol}`);
  const person = rec && rec[0] ? rec[0][personCol] : null;
  if (!person) {
    return { success: false, error: 'This sample has no ' + (kind === 'mach' ? 'machine' : 'hand') + ' embroidery person assigned.' };
  }
  const role = (params.role || '').toString();
  const isOverride = (role === 'admin' || role === 'fulfillment');
  if (!isOverride && name && person !== name) {
    return { success: false, error: 'This sample is assigned to ' + person + ', not you.' };
  }

  const statusCol = kind === 'mach' ? 'mach_emb_status' : 'hand_emb_status';
  await sbUpdate('design_samples', id, { [statusCol]: 'GREEN|' + new Date().toLocaleString('en-GB', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' }) });
  return { success: true };
}

async function doMarkSampleDone(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const id = row - 1;

  const rec = await sbFetch('GET', 'design_samples?id=eq.' + id + '&select=code,type,master,fabric_color,tailor,is_done,mach_emb_person,mach_emb_status,hand_emb_person,hand_emb_status');   // Release 121: + type (pay amount); amendment: + code, master, fabric_color, is_done (pay counting)
  const s = rec && rec[0];
  if (!s || !s.tailor) {
    return { success: false, error: 'Cannot mark Done — no tailor has been assigned yet.' };
  }
  // Release 121: embBlocked lets the screen offer "Already received back — embroidery done" (gate unchanged)
  if (s.mach_emb_person && !(s.mach_emb_status || '').startsWith('GREEN')) {
    return { success: false, error: 'Cannot mark Done — still waiting on machine embroidery (' + s.mach_emb_person + ').', embBlocked: { kind: 'mach', person: s.mach_emb_person, sample: true, row } };
  }
  if (s.hand_emb_person && !(s.hand_emb_status || '').startsWith('GREEN')) {
    return { success: false, error: 'Cannot mark Done — still waiting on hand embroidery (' + s.hand_emb_person + ').', embBlocked: { kind: 'hand', person: s.hand_emb_person, sample: true, row } };
  }
  const gt = s.type || 'Abaya';   // Release 121: same default as the Workstation sample flow
  // Release 121 amendment: count the tailor's piece pay for this sample exactly once BEFORE marking it done. If the job write fails the
  // request fails and the sample is NOT marked done (never "done but silently unpaid"); a retry finds the approved job and does not duplicate.
  let paid;
  try { paid = await sampleDonePayJob(s, gt); }
  catch (e) { return { success: false, error: 'Could not record the piece pay for this sample, so it was NOT marked Done. Please try again. (' + ((e && e.message) || e) + ')' }; }
  if (!s.is_done) {   // Release 121 amendment: idempotent - a second mark-done keeps the original tailor_ended_at
    try { await sbUpdate('design_samples', id, { tailor_ended_at: new Date().toISOString(), is_done: true }); }
    catch (e) { return { success: false, payCounted: true, error: 'The piece pay was recorded but the sample could not be marked Done. Please tap Mark Done again (it will not be paid twice).' }; }
  }
  if (typeof qcStockHook === 'function') qcStockHook({ order_no: SAMPLE_PREFIX + (s.code || id), sku: s.code || String(id) }, { source: 'Sample Mark Done', actor: (params.authenticatedName || params.role || '').toString(), jobId: paid && paid.jobId, forceDesired: 1 });   // Release 131: logged as excluded
  const out = { success: true, piecePayAmount: piecePayFor(gt, 1, true), garmentType: gt };   // Release 121 amendment: sample rate
  if (paid && paid.warning) out.payWarning = paid.warning;
  return out;
}

// Release 121 amendment (Automation #19b): the Workstation job that makes a sample count in doAtelierPiecePay (approved, approved_by 'sample').
// === R121 SAMPLE DONE PAY START
// 1. an approved job for SAMPLE-<code> + this tailor already exists -> nothing (no duplicate);
// 2. else an active job exists -> approve it exactly like Workstation Finish (time = accum + running time); any extra active duplicate of
//    the same sample/tailor is cancelled (kept as history, never paid) so it cannot be finished and paid a second time;
// 3. else -> insert an approved job (qty 1, duration 0, the sample's type or 'Abaya'), shaped like doAtelierStartJob's insert.
// Throws if a write fails (doMarkSampleDone then refuses to mark the sample done).
async function sampleDonePayJob(s, gt) {
  if (!s.code) return { warning: 'This sample has no code, so its piece pay could not be recorded — tell the admin.' };
  const orderNo = SAMPLE_PREFIX + s.code, tailor = s.tailor;
  const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&tailor=eq.${encodeURIComponent(tailor)}&status=in.(active,approved)&select=*&order=start_at.asc`)) || [];
  const approved = jobs.find(j => j.status === 'approved');
  if (approved) return { counted: 'already', jobId: approved.id };
  const active = jobs.filter(j => j.status === 'active');
  const now = new Date().toISOString();
  if (active.length) {
    const job = active.find(j => j.run_since) || active[active.length - 1];   // the running one, else the latest started
    const accum = Number(job.accum_ms || 0) + (job.run_since ? Math.max(0, Date.now() - new Date(job.run_since).getTime()) : 0);
    await atelierUpdateJobWithReason(job.id, { accum_ms: accum, run_since: null, status: 'approved', end_at: now, duration_ms: accum, pause_reason: null, approved_at: now, approved_by: 'sample', pay_amount: null });
    for (const d of active) if (d.id !== job.id) await sbUpdate('atelier_jobs', d.id, { status: 'cancelled', run_since: null, pay_amount: 0 });
    return { counted: 'approved', jobId: job.id };
  }
  let standardMin = 0;
  try { standardMin = Number(await getStandardMinutes(s.code, gt)) || 0; } catch (e) { standardMin = 0; }   // never fails the request
  const job = await sbInsertOne('atelier_jobs', {
    tailor, order_no: orderNo, sku: s.code, model: atelierModelFromSku(s.code), garment_type: gt, qty: 1,
    master: s.master || null, urgent: false, notes: 'Design sample' + (s.fabric_color ? ' · ' + s.fabric_color : '') + ' · marked done (no Workstation timer)', manual: false,
    status: 'approved', standard_min: standardMin, start_at: now, run_since: null, accum_ms: 0, end_at: now, duration_ms: 0,
    approved_at: now, approved_by: 'sample', pay_amount: null
  });
  if (!job || job.id == null) throw new Error('job not saved');
  return { counted: 'created', jobId: job.id };
}
// Undo: every approved job for SAMPLE-<code> + this tailor goes back to "in progress, paused" (status active, run_since null, approved /
// end / duration cleared, accum_ms kept) so an undone sample is not paid; the tailor finishes it again (Workstation Finish or Mark Done)
// and it is counted once then. Nothing is deleted (job history kept). Returns how many jobs were reopened. Throws if a write fails.
async function sampleUndoPayJob(s) {
  if (!s || !s.code || !s.tailor) return 0;
  const jobs = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(SAMPLE_PREFIX + s.code)}&tailor=eq.${encodeURIComponent(s.tailor)}&status=eq.approved&select=id`)) || [];
  for (const j of jobs) await sbUpdate('atelier_jobs', j.id, { status: 'active', run_since: null, approved_at: null, approved_by: null, end_at: null, duration_ms: null, pause_reason: null });
  return jobs.length;
}
// === R121 SAMPLE DONE PAY END

async function doUndoSampleDone(params) {
  // Admin-only escape hatch, same idea as undoMarkDone for orders.
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  // Release 121 amendment: un-count the piece pay FIRST - if that fails, nothing changes (the sample stays done and paid, consistent)
  // and the admin gets a clear error; an undone sample is never left paid.
  let reopened = 0;
  try {
    const rec = await sbFetch('GET', `design_samples?id=eq.${row - 1}&select=code,tailor&limit=1`);
    reopened = await sampleUndoPayJob(rec && rec[0]);
  } catch (e) { return { success: false, error: 'Could not undo the piece pay for this sample, so it is still Done. Please try again. (' + ((e && e.message) || e) + ')' }; }
  await sbUpdate('design_samples', row - 1, { is_done: false, tailor_ended_at: null });
  return { success: true, jobsReopened: reopened };   // Release 121 amendment
}

async function doDeleteSample(params) {
  const row = parseRow(params);
  if (!row) return { success: false, error: 'Invalid row.' };
  const id = row - 1;
  await sbFetch('DELETE', `sample_fabrics?sample_id=eq.${id}`, undefined, { Prefer: 'return=minimal' });
  await sbFetch('DELETE', `design_samples?id=eq.${id}`, undefined, { Prefer: 'return=minimal' });
  return { success: true };
}

// ============================================================
// AEON ATELIER — tailor floor module (tablet timers, mechanic calls,
// approvals, standard times, payroll). Sits on top of the same "orders"
// and "staff" tables above; its own tables are atelier_jobs, atelier_calls,
// atelier_standards and atelier_settings (single row, id=1). See the
// migration SQL supplied alongside this file.
//
// Roles: "tailor" (existing role, now also signs in here with a 4-digit
// PIN instead of the shared/individual password used elsewhere in the
// app) · "atelier_supervisor" (new shared-password role, view + approve
// only) · "admin" (full access, including pay settings and standard
// times, which must stay admin-only per spec).
// ============================================================

const ATELIER_GARMENT_TYPES = ['Abaya','Pant','Blouse','Skirt','Vest','Dress','Jumpsuit','Bisht','Trenchcoat','Blazer','Inner','Shayla','Set','Other'];

function atelierModelFromSku(sku) {
  const s = (sku || '').toString().trim();
  if (!s) return '';
  const i = s.indexOf('-');
  return i === -1 ? s : s.slice(0, i);
}

// Every order line is exactly ONE piece. If a customer needs more than one,
// staff create a separate order with its own order number. Anything written
// in the notes (e.g. "2 pcs") is for staff reference only and must never
// change the quantity, so the notes argument is intentionally ignored.
function atelierQtyFromNotes(_notes) {
  return 1;
}

// ---- Settings (single row, id=1) — cached in memory, invalidated on write ----
let atelierSettingsCache = null;
async function getAtelierSettings() {
  if (atelierSettingsCache) return atelierSettingsCache;
  const rows = await sbFetch('GET', 'atelier_settings?id=eq.1&select=*&limit=1');
  atelierSettingsCache = (rows && rows[0]) || {
    mode: 'trial', type_rates: {}, type_std: {}, hours_per_day: 10, days_per_month: 26, pay_rules: {}
  };
  return atelierSettingsCache;
}
function invalidateAtelierSettingsCache() { atelierSettingsCache = null; }

async function getStandardMinutes(model, garmentType) {
  if (model) {
    // Case-insensitive so "abc" and "ABC" are the same model (the Standard
    // Times list clubs them together). Backslash, % and _ are escaped so they match literally.
    const safe = model.toString().trim().replace(/[\\%_]/g, c => '\\' + c);
    const rows = await sbFetch('GET', `atelier_standards?model=ilike.${encodeURIComponent(safe)}&select=min_per_piece&limit=1`);
    if (rows && rows[0] && rows[0].min_per_piece != null) return Number(rows[0].min_per_piece);
  }
  const settings = await getAtelierSettings();
  const typeStd = settings.type_std || {};
  return Number(typeStd[garmentType] || 30); // generic fallback until admin sets real defaults
}

// ---- Shopify product catalog cache: model -> {title, productType, tags} ----
// Refreshed periodically in the background; a stale/empty cache never blocks
// the app — lines just show the raw SKU + backend garment type instead.
let shopifyCatalogByModel = {};
async function refreshShopifyCatalog() {
  if (!SHOPIFY_ENABLED) return;
  try {
    const byModel = {};
    let cursor = null, pages = 0;
    do {
      const data = await shopifyGraphQL(
        `query($cursor: String) {
          products(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            edges { node { title productType tags variants(first: 5) { edges { node { sku } } } } }
          }
        }`,
        { cursor }
      );
      const conn = data.products;
      conn.edges.forEach(({ node }) => {
        node.variants.edges.forEach(({ node: v }) => {
          const model = atelierModelFromSku(v.sku);
          if (model && !byModel[model]) byModel[model] = { title: node.title, productType: node.productType, tags: node.tags };
        });
      });
      cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
      pages++;
    } while (cursor && pages < 20);
    shopifyCatalogByModel = byModel;
    console.log(`Aeon Workstation: Shopify catalog cached (${Object.keys(byModel).length} models).`);
  } catch (e) {
    console.error('Aeon Workstation: Shopify catalog refresh failed:', e.message);
  }
}
if (SHOPIFY_ENABLED) {
  refreshShopifyCatalog();
  setInterval(refreshShopifyCatalog, 15 * 60 * 1000);
}

// ---- Tailor sign-in: name + 4-digit PIN (separate from the password login
// above). PINs live on the same "staff" row as the tailor's regular
// password, in atelier_pin_hash/atelier_pin_salt. ----
async function doAtelierListTailors() {
  return { success: true, names: await getActiveStaffNames('tailor') };
}

async function doAtelierTailorLogin(params) {
  const name = (params.name || '').toString();
  const pin = (params.pin || '').toString();
  if (!name || !/^\d{4}$/.test(pin)) return { success: false, error: 'Select your name and enter your 4-digit PIN.' };

  const rows = await sbFetch('GET', `staff?select=id,name,atelier_pin_hash,atelier_pin_salt&role=eq.tailor&name=eq.${encodeURIComponent(name)}&active=eq.true&limit=1`);
  const rec = rows && rows[0];
  if (!rec || !rec.atelier_pin_hash || !verifyPassword(pin, rec.atelier_pin_hash, rec.atelier_pin_salt)) {
    return { success: false, error: 'Incorrect name or PIN.' };
  }
  const token = makeToken('tailor', name);
  return { success: true, token, name };
}

// Admin-only: every active tailor (added under Staff) with whether a PIN is set.
async function doAtelierListPins() {
  const rows = (await sbFetch('GET', 'staff?select=id,name,atelier_pin_hash&role=eq.tailor&active=eq.true&order=sort_order.asc,created_at.asc')) || [];
  return { success: true, tailors: rows.map(r => ({ id: r.id, name: r.name, hasPin: !!r.atelier_pin_hash })) };
}

// Admin-only: set/change a tailor's PIN (Admin > Staff, or Atelier > Settings)
async function doAtelierSetPin(params) {
  const id = parseInt(params.staffId, 10);
  const pin = (params.pin || '').toString();
  if (!id) return { success: false, error: 'Invalid staff id.' };
  if (!/^\d{4}$/.test(pin)) return { success: false, error: 'PIN must be exactly 4 digits.' };
  const { hash, salt } = hashPassword(pin);
  await sbFetch('PATCH', `staff?id=eq.${id}`, { atelier_pin_hash: hash, atelier_pin_salt: salt }, { Prefer: 'return=minimal' });
  return { success: true };
}

// ---- Assigned order lines for the signed-in tailor ----
async function doAtelierMyOrders(params) {
  const tailor = (params.authenticatedName || '').toString();
  if (!tailor) return { success: false, error: 'Not signed in.' };

  const orders = (await sbFetch('GET', `orders?tailor=eq.${encodeURIComponent(tailor)}&is_done=eq.false&select=order_no,sku,garment_type,order_type,master,urgent,urgent_due_date,notes,created_at`)) || [];
  // (a tailor with no orders can still have samples, so no early return here)

  // Rule: a line is hidden only while a job for it is in progress or awaiting QC.
  // Approved jobs never hide a line: approving marks the order Done, and this
  // query only returns NOT-done orders, so an approved job here is stale (order
  // reopened / re-assigned / duplicate order_no+sku row). Hiding on it was the
  // bug where Orders showed "With tailor M4" but M4's Work screen was empty.
  const jobs = (await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&status=in.(active,pending)&select=order_no,sku`)) || [];
  const blockKey = new Set();
  jobs.forEach(j => blockKey.add(j.order_no + '|' + j.sku));

  const lines = [];
  for (const o of orders) {
    if (blockKey.has(o.order_no + '|' + o.sku)) continue;
    const model = atelierModelFromSku(o.sku);
    const cat = shopifyCatalogByModel[model] || null;
    const qty = atelierQtyFromNotes(o.notes);
    const standardMin = (await getStandardMinutes(model, o.garment_type)) * qty;
    lines.push({
      orderNo: o.order_no, sku: o.sku, model,
      productTitle: cat ? cat.title : null, productType: cat ? cat.productType : null, tags: cat ? cat.tags : [],
      garmentType: o.garment_type, qty, master: o.master || null,
      urgent: !!o.urgent, urgentDueDate: o.urgent_due_date || null,
      notes: o.notes || '', createdAt: o.created_at, standardMinutes: standardMin
    });
  }
  // Design samples assigned to this tailor are stitched on the same timer. They show as SAMPLE-<code>.
  try {
    const samples = (await sbFetch('GET', `design_samples?tailor=eq.${encodeURIComponent(tailor)}&is_done=eq.false&select=id,code,name,type,fabric_color,master,created_at`)) || [];
    for (const sm of samples) {
      const oNo = SAMPLE_PREFIX + sm.code, sku = sm.code || '';
      if (blockKey.has(oNo + '|' + sku)) continue;
      const gt = sm.type || 'Abaya';
      lines.push({ orderNo: oNo, sku, model: sm.code, productTitle: '🧵 Sample · ' + (sm.name || sm.code), productType: 'Sample', tags: [],
        garmentType: gt, qty: 1, master: sm.master || null, urgent: false, urgentDueDate: null, isSample: true,
        piecePayAmount: piecePayFor(gt, 1, true), piecePayRate: piecePayRate(gt, true),   // Release 121: shown on the sample line card (amendment: sample rate)
        notes: 'Design sample' + (sm.fabric_color ? ' · ' + sm.fabric_color : ''), createdAt: sm.created_at, standardMinutes: await getStandardMinutes(sm.code, gt) });
    }
  } catch (e) { /* samples table unavailable — orders still listed */ }
  lines.sort((a, b) => (b.urgent - a.urgent) || (new Date(a.createdAt) - new Date(b.createdAt)));
  return { success: true, lines };
}
const SAMPLE_PREFIX = 'SAMPLE-';
const isSampleJob = j => String((j && j.order_no) || '').startsWith(SAMPLE_PREFIX);

// ---- Job lifecycle ----
// A tailor can have several jobs "in progress" (status 'active') at once —
// e.g. one paused for a mechanic call while another is picked up in the
// meantime — but only one of them ever has its timer ticking (run_since
// set) at a time, since a person can only physically work on one piece at
// once. getAtelierActiveJob returns that one *running* job (kept under its
// original name so callers that only care about "the current job" — the
// mechanic-call flow below — don't need to change); getAtelierActiveJobs
// returns the full in-progress list; getAtelierJobForTailor fetches one
// specific in-progress job by id, scoped to its tailor.
async function getAtelierActiveJob(tailor) {
  const rows = await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&status=eq.active&run_since=not.is.null&select=*&limit=1`);
  return rows && rows[0];
}
async function getAtelierActiveJobs(tailor) {
  return (await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&status=eq.active&select=*&order=start_at.asc`)) || [];
}
async function getAtelierJobForTailor(tailor, jobId) {
  if (!jobId) return null;
  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${jobId}&tailor=eq.${encodeURIComponent(tailor)}&status=eq.active&select=*&limit=1`);
  return rows && rows[0];
}
// Pauses whichever job is currently running for this tailor (if any) and
// returns it, so callers can decide whether to touch it further.
async function atelierPauseRunning(tailor, exceptJobId) {
  const running = await getAtelierActiveJob(tailor);
  if (running && running.id !== exceptJobId) {
    const accum = Number(running.accum_ms || 0) + (Date.now() - new Date(running.run_since).getTime());
    await sbUpdate('atelier_jobs', running.id, { accum_ms: accum, run_since: null });
  }
  return running;
}

async function doAtelierStartJob(params) {
  const tailor = (params.authenticatedName || '').toString();
  if (!tailor) return { success: false, error: 'Not signed in.' };

  const manual = !!(params.manual === true || params.manual === 'true');
  const orderNo = (params.orderNo || '').toString().trim();
  const sku = (params.sku || '').toString().trim();
  if (!orderNo || !sku) return { success: false, error: 'Order number and SKU are required.' };

  let garmentType = (params.garmentType || '').toString().trim();
  let qty = 1; // fixed: one piece per order line
  let master = (params.master || '').toString().trim() || null;
  let notes = (params.notes || '').toString();
  let urgent = false;

  if (!manual && orderNo.startsWith(SAMPLE_PREFIX)) {
    const code = orderNo.slice(SAMPLE_PREFIX.length);
    const rows = await sbFetch('GET', `design_samples?code=eq.${encodeURIComponent(code)}&tailor=eq.${encodeURIComponent(tailor)}&is_done=eq.false&limit=1&select=id,type,master,fabric_color,tailor_started_at`);
    const rec = rows && rows[0];
    if (!rec) return { success: false, error: 'This sample is not assigned to you.' };
    garmentType = rec.type || 'Abaya'; master = rec.master || null; notes = 'Design sample' + (rec.fabric_color ? ' · ' + rec.fabric_color : ''); urgent = false;
    if (!rec.tailor_started_at) { try { await sbUpdate('design_samples', rec.id, { tailor_started_at: new Date().toISOString() }); } catch (e) {} }
    const blocked = await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&tailor=eq.${encodeURIComponent(tailor)}&status=eq.active&select=id`);
    if (blocked && blocked.length) return { success: false, error: 'This sample already has a job in progress.' };
  } else {
    // Release 126 (Automation #29, order 17719 / SKU 913): manual entry used to skip every check, so any tailor could start any order line
    // (M8 at 12:51 while it was assigned to M10) and get the approved / paid job; the normal start did not require is_done=false (M10 started
    // the Done line again at 16:16); and starting / finishing DELETED other tailors' active / pending jobs as "stale". Now one rule for both:
    // the order line must be open and assigned to this tailor; another tailor's active / pending job blocks the start and is never deleted.
    const lines = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(orderNo)}&sku=eq.${encodeURIComponent(sku)}&select=*&order=id.asc`)) || [];
    if (lines.length || !manual) {
      const open = lines.filter(r => !r.is_done);
      const rec = open.find(r => r.tailor === tailor);
      if (!rec) {
        if (lines.length && !open.length) return { success: false, error: `Order ${orderNo} / SKU ${sku} is already Done — it cannot be started again.` };
        const other = open.find(r => r.tailor);
        if (other) return { success: false, error: `This order line is assigned to ${other.tailor}, not you. Ask the master / admin to reassign it before starting.`, assignedTo: other.tailor };
        if (open.length) return { success: false, error: 'This order line is not assigned to any tailor yet — ask the master / admin to assign it to you first.' };
        return { success: false, error: 'This order line is not assigned to you.' };
      }
      // garment / qty / master always from the order line (never from the client), manual or not
      garmentType = rec.garment_type; master = rec.master || null; notes = rec.notes || ''; urgent = !!rec.urgent;
      qty = atelierQtyFromNotes(notes);
    } else if (!garmentType) {
      return { success: false, error: 'Garment type is required for a manual entry.' };   // genuinely missing order line: manual entry allowed as before
    }
    const blocked = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}&sku=eq.${encodeURIComponent(sku)}&status=in.(active,pending)&select=id,tailor,status`)) || [];
    if (blocked.some(bj => bj.tailor === tailor)) return { success: false, error: 'This order line already has a job in progress.' };
    const ob = blocked[0];
    if (ob) return { success: false, error: `${ob.tailor} already has this order line ${ob.status === 'pending' ? 'waiting for QC' : 'in progress'}. It cannot be started twice — if that job is a stray one, ask the admin to cancel it (Find job → Cancel).`, blockedBy: { tailor: ob.tailor, status: ob.status } };
  }

  // Starting a new job automatically pauses whatever the tailor was
  // running — they can have several jobs in progress, just not several
  // timers ticking at once.
  await atelierPauseRunning(tailor);

  const model = atelierModelFromSku(sku);
  const standardMin = (await getStandardMinutes(model, garmentType)) * qty;
  const now = new Date().toISOString();

  const job = await sbInsertOne('atelier_jobs', {
    tailor, order_no: orderNo, sku, model, garment_type: garmentType, qty,
    master, urgent, notes, manual, status: 'active', standard_min: standardMin,
    start_at: now, run_since: now, accum_ms: 0
  });
  logLineEvent(orderNo, sku, 'tailoring', `Tailoring started by ${tailor}${manual ? ' (manual entry)' : ''}`, tailor);
  return { success: true, job: formatAtelierJob(job) };
}

// Reasons a tailor must pick from when pausing a job.
const ATELIER_PAUSE_REASONS = [
  'Needs machine embroidery (Asif)',
  'Needs machine embroidery (Abdullah)',
  'Needs hand embroidery (Akil)',
  'Missing fabric',
  'Missing heat and bond (Vaslin)',
  'Break'
];
// pause_reason is a text column on atelier_jobs. If it hasn't been added yet
// the write is retried without it, so pausing never breaks.
async function atelierUpdateJobWithReason(id, patch) {
  try {
    await sbUpdate('atelier_jobs', id, patch);
  } catch (e) {
    if (!('pause_reason' in patch)) throw e;
    const rest = Object.assign({}, patch); delete rest.pause_reason;
    await sbUpdate('atelier_jobs', id, rest);
  }
}

const ADMIN_STOP_REASON = 'Stopped by admin';
// Admin-only: pause / stop / resume a tailor's running job from the Live Tailor View.
// "Stop" pauses the timer and locks it — the tailor cannot resume until the admin does.
async function doAtelierAdminJob(params) {
  const jobId = parseInt(params.jobId, 10);
  const mode = (params.mode || '').toString();
  if (!jobId) return { success: false, error: 'Invalid job.' };
  if (['pause', 'stop', 'resume', 'finish'].indexOf(mode) === -1) return { success: false, error: 'Invalid action.' };
  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${jobId}&status=eq.active&select=*&limit=1`);
  const job = rows && rows[0];
  if (!job) return { success: false, error: 'This job is no longer in progress.' };
  const who = (params.authenticatedName || 'Admin').toString();
  if (mode === 'finish') {   // Release 98: admin finishes the tailor's job, same as the tailor pressing Finish (QC, or done for samples)
    if ((job.pause_reason || '') === ADMIN_STOP_REASON) await atelierUpdateJobWithReason(job.id, { pause_reason: null });
    const r = await doAtelierFinishJob({ authenticatedName: job.tailor, jobId: job.id });
    if (r && r.success) logLineEvent(job.order_no, job.sku, 'tailoring', 'Finished by admin (' + who + ') for ' + job.tailor, who);
    else if ((job.pause_reason || '') === ADMIN_STOP_REASON) await atelierUpdateJobWithReason(job.id, { pause_reason: ADMIN_STOP_REASON });
    return r;
  }
  if (mode === 'resume') {
    if (job.run_since) return { success: true };
    await atelierPauseRunning(job.tailor, job.id);
    await atelierUpdateJobWithReason(job.id, { run_since: new Date().toISOString(), pause_reason: null });
    logLineEvent(job.order_no, job.sku, 'tailoring', 'Tailoring resumed by admin', who);
    return { success: true };
  }
  const reason = mode === 'stop' ? ADMIN_STOP_REASON : 'Paused by admin';
  const accum = Number(job.accum_ms || 0) + (job.run_since ? (Date.now() - new Date(job.run_since).getTime()) : 0);
  await atelierUpdateJobWithReason(job.id, { accum_ms: accum, run_since: null, pause_reason: reason });
  logLineEvent(job.order_no, job.sku, 'tailoring', 'Tailoring ' + (mode === 'stop' ? 'stopped' : 'paused') + ' by admin', who);
  return { success: true };
}

async function doAtelierPauseJob(params) {
  const tailor = (params.authenticatedName || '').toString();
  const jobId = parseInt(params.jobId, 10) || null;
  const reason = (params.reason || '').toString().trim();
  if (ATELIER_PAUSE_REASONS.indexOf(reason) === -1) {
    return { success: false, error: 'Please choose a reason to pause.' };
  }
  const job = jobId ? await getAtelierJobForTailor(tailor, jobId) : await getAtelierActiveJob(tailor);
  if (!job) return { success: false, error: 'No running job to pause.' };
  if (!job.run_since) return { success: true };
  const accum = Number(job.accum_ms || 0) + (Date.now() - new Date(job.run_since).getTime());
  await atelierUpdateJobWithReason(job.id, { accum_ms: accum, run_since: null, pause_reason: reason });
  logLineEvent(job.order_no, job.sku, 'tailoring', `Tailoring paused — ${reason}`, tailor);
  return { success: true };
}

async function doAtelierResumeJob(params) {
  const tailor = (params.authenticatedName || '').toString();
  const jobId = parseInt(params.jobId, 10) || null;
  const job = jobId ? await getAtelierJobForTailor(tailor, jobId) : await getAtelierActiveJob(tailor);
  if (!job) return { success: false, error: 'No job to resume.' };
  if (job.run_since) return { success: true };
  if ((job.pause_reason || '') === ADMIN_STOP_REASON) return { success: false, error: 'The admin stopped this job — ask the admin to resume it.' };
  // Only one timer runs at a time — pause whatever else is currently
  // running before resuming this one.
  await atelierPauseRunning(tailor, job.id);
  await atelierUpdateJobWithReason(job.id, { run_since: new Date().toISOString(), pause_reason: null });
  logLineEvent(job.order_no, job.sku, 'tailoring', 'Tailoring resumed', tailor);
  return { success: true };
}

// 7500000 ms -> "2h 5m", 90000 -> "1m 30s"
function fmtDurationMs(ms) {
  ms = Math.max(0, Number(ms) || 0);
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600), m = Math.floor((totalSec % 3600) / 60), sec = totalSec % 60;
  if (h) return h + 'h ' + m + 'm';
  if (m) return m + 'm' + (sec && m < 10 ? ' ' + sec + 's' : '');
  return sec + 's';
}

async function doAtelierFinishJob(params) {
  const tailor = (params.authenticatedName || '').toString();
  const jobId = parseInt(params.jobId, 10) || null;
  const job = jobId ? await getAtelierJobForTailor(tailor, jobId) : await getAtelierActiveJob(tailor);
  if (!job) return { success: false, error: 'No job to finish.' };
  if ((job.pause_reason || '') === ADMIN_STOP_REASON) return { success: false, error: 'The admin stopped this job — ask the admin to resume it.' };
  const accum = Number(job.accum_ms || 0) + (job.run_since ? (Date.now() - new Date(job.run_since).getTime()) : 0);
  const now = new Date().toISOString();
  if (isSampleJob(job)) {
    // Samples skip QC: finishing marks the sample done (once its embroidery is back) and the time is kept on the job.
    const code = job.order_no.slice(SAMPLE_PREFIX.length);
    const sr = await sbFetch('GET', `design_samples?code=eq.${encodeURIComponent(code)}&is_done=eq.false&select=id,mach_emb_person,mach_emb_status,hand_emb_person,hand_emb_status&limit=1`);
    const sm = sr && sr[0];
    // Release 121: embBlocked lets the Workstation offer "Already received back — embroidery done" (gate unchanged)
    if (sm && sm.mach_emb_person && !(sm.mach_emb_status || '').startsWith('GREEN')) return { success: false, error: 'Still waiting on machine embroidery (' + sm.mach_emb_person + ') — pause instead, finish when it is back.', embBlocked: { kind: 'mach', person: sm.mach_emb_person, sample: true, row: sm.id + 1 } };
    if (sm && sm.hand_emb_person && !(sm.hand_emb_status || '').startsWith('GREEN')) return { success: false, error: 'Still waiting on hand embroidery (' + sm.hand_emb_person + ') — pause instead, finish when it is back.', embBlocked: { kind: 'hand', person: sm.hand_emb_person, sample: true, row: sm.id + 1 } };
    await atelierUpdateJobWithReason(job.id, { accum_ms: accum, run_since: null, status: 'approved', end_at: now, duration_ms: accum, pause_reason: null, approved_at: now, approved_by: 'sample', pay_amount: null });
    if (sm) { try { await sbUpdate('design_samples', sm.id, { tailor_ended_at: now, is_done: true }); } catch (e) {} }
    if (typeof qcStockHook === 'function') qcStockHook({ order_no: job.order_no, sku: job.sku || code }, { source: 'Sample finished', actor: tailor, jobId: job.id, forceDesired: 1 });   // Release 131: logged as excluded
    // Release 121: the amount this finished sample counts for in the piece-pay report (display only; accounting unchanged)
    return { success: true, sample: true, piecePayAmount: piecePayFor(job.garment_type, job.qty, true), garmentType: job.garment_type || '' };   // Release 121 amendment: sample rate
  }
  await atelierUpdateJobWithReason(job.id, { accum_ms: accum, run_since: null, status: 'pending', end_at: now, duration_ms: accum, pause_reason: null });
  // Release 126 (Automation #29): finishing no longer deletes other active jobs for the same line - that silently destroyed another tailor's
  // attempt and time (17719 / 913). Start now refuses a second job on a line, and the admin can cancel a stray one via Find job.
  logLineEvent(job.order_no, job.sku, 'qc', `Tailoring finished by ${tailor} — waiting for QC approval — stitching time ${fmtDurationMs(accum)}`, tailor);
  notifyRoles(['atelier_supervisor'], 'Ready for QC', 'Order ' + job.order_no + ' finished by ' + tailor + ' — waiting for your approval.');
  return { success: true };
}

async function doAtelierReturnJob(params) {
  // Gives back an unfinished job — the order line reappears in the list.
  const tailor = (params.authenticatedName || '').toString();
  const jobId = parseInt(params.jobId, 10) || null;
  const job = jobId ? await getAtelierJobForTailor(tailor, jobId) : await getAtelierActiveJob(tailor);
  if (!job) return { success: false, error: 'No job to return.' };
  await sbFetch('DELETE', `atelier_jobs?id=eq.${job.id}`, undefined, { Prefer: 'return=minimal' });
  logLineEvent(job.order_no, job.sku, 'tailoring', `Job given back by ${tailor} — line is available again`, tailor);
  return { success: true };
}

// ---- Mechanic calls (pause the active job; resolving resumes it) ----
async function doAtelierMechanicCall(params) {
  const tailor = (params.authenticatedName || '').toString();
  const reason = (params.reason || '').toString().trim();
  if (!reason) return { success: false, error: 'Please select a reason.' };

  const job = await getAtelierActiveJob(tailor);
  if (job && job.run_since) {
    const accum = Number(job.accum_ms || 0) + (Date.now() - new Date(job.run_since).getTime());
    await sbUpdate('atelier_jobs', job.id, { accum_ms: accum, run_since: null });
  }
  await sbInsertOne('atelier_calls', { tailor, reason, job_id: job ? job.id : null, at: new Date().toISOString(), open: true });
  if (job) logLineEvent(job.order_no, job.sku, 'tailoring', `Mechanic called by ${tailor} — ${reason} (timer paused)`, tailor);
  return { success: true };
}

async function doAtelierMechanicResolve(params) {
  const id = parseInt(params.callId, 10);
  if (!id) return { success: false, error: 'Invalid call id.' };
  const rows = await sbFetch('GET', `atelier_calls?id=eq.${id}&select=*&limit=1`);
  const call = rows && rows[0];
  if (!call) return { success: false, error: 'Call not found.' };
  const now = new Date().toISOString();
  await sbUpdate('atelier_calls', id, { open: false, fixed_at: now });

  if (call.job_id) {
    const jobRows = await sbFetch('GET', `atelier_jobs?id=eq.${call.job_id}&select=*&limit=1`);
    const job = jobRows && jobRows[0];
    if (job && job.status === 'active' && !job.run_since) {
      // The tailor may have picked up a different job while waiting on the
      // mechanic — pause that one before resuming the fixed job's timer.
      await atelierPauseRunning(job.tailor, job.id);
      await sbUpdate('atelier_jobs', call.job_id, { run_since: now });
      logLineEvent(job.order_no, job.sku, 'tailoring', 'Mechanic fixed the machine — timer resumed', actorOf(params));
    }
  }
  return { success: true };
}

async function doAtelierMechanicCallsList() {
  const rows = (await sbFetch('GET', 'atelier_calls?select=*&order=at.desc&limit=200')) || [];
  return { success: true, calls: rows.map(c => ({
    id: c.id, tailor: c.tailor, reason: c.reason, at: c.at, open: c.open, fixedAt: c.fixed_at,
    downtimeMinutes: c.fixed_at ? Math.round((new Date(c.fixed_at) - new Date(c.at)) / 60000) : null
  })) };
}

// ---- Tailor-facing today / history / earnings ----
// Release 126 (Automation #29): the month starts at 00:00 Kuwait time (UTC+3, same pattern as doAtelierPiecePay), not server-local midnight
// (Render runs in UTC, so 1st 00:00-03:00 Kuwait used to fall into the previous month). Used by History, Earnings and the payroll "Other figures".
function atelierMonthStartIso(nowMs) {
  const kwToday = new Date((nowMs == null ? Date.now() : nowMs) + 3 * 3600000).toISOString().slice(0, 10);
  return new Date(kwToday.slice(0, 8) + '01T00:00:00+03:00').toISOString();
}
function atelierTodayStartIso() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}

function formatAtelierJob(j) {
  return {
    id: j.id, tailor: j.tailor, orderNo: j.order_no, sku: j.sku, model: j.model, garmentType: j.garment_type,
    qty: j.qty, status: j.status, manual: j.manual, urgent: j.urgent,
    startAt: j.start_at, endAt: j.end_at,
    durationMinutes: j.duration_ms != null ? Math.round(j.duration_ms / 60000) : null,
    durationSeconds: j.duration_ms != null ? Math.round(j.duration_ms / 1000) : null,
    accumMs: j.accum_ms, runSince: j.run_since,
    standardMinutes: j.standard_min, payAmount: j.pay_amount,
    approvedAt: j.approved_at, reworkAt: j.rework_at,
    rejectReason: j.reject_reason || null, rejectedBy: j.rejected_by || null,
    fabricIssueType: j.fabric_issue_type || null,
    pauseReason: j.pause_reason || null,
    piecePayAmount: isSampleJob(j) ? piecePayFor(j.garment_type, j.qty, true) : null   // Release 121: samples only (order pay goes through QC approval); amendment: sample rate
  };
}

async function doAtelierMyToday(params) {
  const tailor = (params.authenticatedName || '').toString();
  const jobs = (await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&created_at=gte.${atelierTodayStartIso()}&select=*`)) || [];
  // In-progress jobs are NOT limited to today: a job started on an earlier day
  // and never finished/paused must still show on the Work screen. Otherwise it
  // is invisible there yet still hides its order line from the tailor's list.
  let activeJobs = (await getAtelierActiveJobs(tailor)).slice().sort((a, b) => new Date(a.start_at) - new Date(b.start_at));
  // A line already finished and waiting in QC must not also show as an in-progress job
  // (stale duplicate) — remove it so "Continue" never hits "already in process".
  try {
    const pend = new Set(((await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&status=eq.pending&select=order_no,sku`)) || []).map(p => p.order_no + '|' + p.sku));
    const stale = activeJobs.filter(j => pend.has(j.order_no + '|' + j.sku));
    for (const j of stale) await sbFetch('DELETE', `atelier_jobs?id=eq.${j.id}`, undefined, { Prefer: 'return=minimal' });
    if (stale.length) activeJobs = activeJobs.filter(j => !pend.has(j.order_no + '|' + j.sku));
  } catch (e) { /* non-fatal */ }
  let pieces = 0, minutesWorked = 0, earnedApproved = 0, earnedPending = 0;
  jobs.forEach(j => {
    if (j.status === 'approved' || j.status === 'pending') pieces += (j.qty || 0);
    if (j.duration_ms) minutesWorked += j.duration_ms / 60000;
    if (j.status === 'approved') earnedApproved += Number(j.pay_amount || 0);
    if (j.status === 'pending') earnedPending += Number(j.pay_amount || 0);
  });
  // Release 121: active sample jobs carry the sample's embroidery state, so the job card can say "waiting on machine embroidery (Asif)" and
  // offer "Already received back" BEFORE the tailor taps Finish (the Finish gate itself is unchanged).
  const out = activeJobs.map(formatAtelierJob);
  try {
    const codes = activeJobs.filter(isSampleJob).map(j => j.order_no.slice(SAMPLE_PREFIX.length)).filter(Boolean);
    if (codes.length) {
      const sm = (await sbFetch('GET', `design_samples?code=in.(${codes.map(c => '"' + encodeURIComponent(c) + '"').join(',')})&is_done=eq.false&select=id,code,mach_emb_person,mach_emb_status,hand_emb_person,hand_emb_status`)) || [];
      out.forEach(j => { const s = sm.find(x => SAMPLE_PREFIX + x.code === j.orderNo); if (s) j.sampleEmb = { row: s.id + 1, machPerson: s.mach_emb_person || '', machStatus: s.mach_emb_status || '', handPerson: s.hand_emb_person || '', handStatus: s.hand_emb_status || '' }; });
    }
  } catch (e) { /* non-fatal: the card just shows no embroidery note */ }
  return {
    success: true, pieces, minutesWorked: Math.round(minutesWorked),
    earnedApproved: +earnedApproved.toFixed(3), earnedPending: +earnedPending.toFixed(3),
    activeJobs: out   // Release 121: + sampleEmb / piecePayAmount on sample jobs
  };
}

// === R126 HISTORY RECONCILE START
// Release 126 (Automation #29): a QC-rejected attempt keeps status 'rework' for ever, even when the order line is later completed (by the same
// tailor, another tailor, or an admin Mark Done) - History showed "Tailor" and Earnings counted it as rework. Display-side reconciliation only:
// the stored row is never changed. For each rework job: a LATER approved job for the same order_no+sku (any tailor, approved after the rejection)
// or the order line being Done => displayStatus 'done' + completedAfterReject, naming who completed it. Duplicate order_no+sku rows / missing order
// rows are handled; any lookup failure returns null so the caller keeps today's display (never breaks History / Earnings).
const MARK_DONE_BY = 'Mark Done';   // Release 126: approved_by marker prefix for pay jobs credited by an admin Mark Done (see doMarkDone)
const isMarkDoneCredit = j => /^Mark Done \((was (rework|pending|active)|new)\)/.test(String((j && j.approved_by) || ''));
async function atelierReconcileRework(jobs) {
  const rw = (jobs || []).filter(j => j && j.status === 'rework' && j.order_no && j.sku);
  const out = new Map();
  if (!rw.length) return out;
  try {
    const nos = [...new Set(rw.map(j => String(j.order_no)))];
    const inList = nos.map(n => '"' + encodeURIComponent(n) + '"').join(',');   // same quoting as the sample in.() lookups
    const [appr, ords] = await Promise.all([
      sbFetch('GET', `atelier_jobs?status=eq.approved&order_no=in.(${inList})&select=id,tailor,order_no,sku,approved_at,approved_by,created_at`),
      sbFetch('GET', `orders?order_no=in.(${inList})&select=id,order_no,sku,is_done,done_at,tailor`)]);
    const key = (o, k) => String(o) + '|' + String(k);
    const apBy = {}, orBy = {};
    (appr || []).forEach(a => { (apBy[key(a.order_no, a.sku)] = apBy[key(a.order_no, a.sku)] || []).push(a); });
    (ords || []).forEach(o => { (orBy[key(o.order_no, o.sku)] = orBy[key(o.order_no, o.sku)] || []).push(o); });
    const ms = v => { const t = v ? new Date(v).getTime() : NaN; return isFinite(t) ? t : null; };
    rw.forEach(j => {
      const k = key(j.order_no, j.sku), rejAt = ms(j.rework_at) || ms(j.end_at) || ms(j.created_at) || 0;
      const aps = (apBy[k] || []).filter(a => a.id !== j.id).sort((a, b) => (ms(b.approved_at) || 0) - (ms(a.approved_at) || 0));
      const rows = orBy[k] || [];
      const later = aps.find(a => (ms(a.approved_at) || 0) >= rejAt);
      const allDone = rows.length > 0 && rows.every(r => r.is_done);
      const openMine = rows.some(r => !r.is_done && r.tailor === j.tailor);
      const doneAfter = rows.some(r => r.is_done && (ms(r.done_at) == null || ms(r.done_at) >= rejAt));
      let by = null;
      if (later) by = later;
      else if (allDone || (doneAfter && !openMine)) by = aps[0] || { tailor: null, approved_by: null };   // line Done: credit whichever approved job exists
      else { out.set(j.id, { displayStatus: 'rework', completedAfterReject: false, outstanding: true }); return; }
      const viaMarkDone = !by.id || isMarkDoneCredit(by);
      out.set(j.id, { displayStatus: 'done', completedAfterReject: true, outstanding: false,
        completedByTailor: by.tailor || null, completedByOther: !!(by.tailor && by.tailor !== j.tailor),
        completedByAdmin: viaMarkDone, completedByName: viaMarkDone && by.approved_by ? String(by.approved_by).replace(/^Mark Done \([^)]*\) by /, '') : null });
    });
    return out;
  } catch (e) {
    console.error('History reconcile failed (showing stored status):', e.message);
    return null;
  }
}
function atelierApplyReconcile(f, info) {
  if (!info) return f;
  return Object.assign(f, info);
}
// === R126 HISTORY RECONCILE END

async function doAtelierMyHistory(params) {
  const tailor = (params.authenticatedName || '').toString();
  const jobs = (await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&created_at=gte.${atelierMonthStartIso()}&select=*&order=created_at.desc`)) || [];
  // Release 126: superseded rework rows are annotated (displayStatus 'done' + who completed it); stored status untouched; null map = old display
  const rec = await atelierReconcileRework(jobs);
  return { success: true, reconciled: !!rec, jobs: jobs.map(j => atelierApplyReconcile(formatAtelierJob(j), rec && rec.get(j.id))) };
}

// Release 126 (Automation #29): Earnings = the admin piece-pay report for this tailor and the current Kuwait month (same function, approved_at in
// month, piecePayFor amounts - not the stored pay_amount), so tailor and admin numbers match exactly; pending = pending jobs at the same rates;
// reworkCount = rework attempts this month NOT yet superseded (outstanding). approved / pending / reworkCount keep their names.
async function doAtelierMyEarnings(params) {
  const tailor = (params.authenticatedName || '').toString();
  if (!tailor) return { success: false, error: 'Not signed in.' };
  const pp = await doAtelierPiecePay({ tailor });
  const row = pp.rows.find(r => r.tailor === tailor) || ppFinishBucket(ppEmptyBucket({ tailor }));
  const pend = (await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&status=eq.pending&select=id,order_no,garment_type,qty`)) || [];
  const pending = +pend.reduce((a, j) => { const sample = isSampleJob(j); return a + piecePayFor(j.garment_type, j.qty, sample); }, 0).toFixed(3);
  const rwJobs = (await sbFetch('GET', `atelier_jobs?tailor=eq.${encodeURIComponent(tailor)}&status=eq.rework&created_at=gte.${atelierMonthStartIso()}&select=id,tailor,order_no,sku,status,rework_at,end_at,created_at`)) || [];
  const rec = await atelierReconcileRework(rwJobs);
  const reworkCount = rwJobs.filter(j => !(rec && rec.get(j.id) && rec.get(j.id).displayStatus === 'done')).length;
  return { success: true, approved: row.pay, pending, pendingPieces: pend.reduce((a, j) => a + (Number(j.qty) || 1), 0), reworkCount, reworkOutstanding: true,
    from: pp.from, to: pp.to, ratesText: pp.ratesText,
    breakdown: { abayaBisht: row.abayaBisht, innerOther: row.innerOther, samples: row.samples, orderPieces: row.orderPieces, pieces: row.pieces, pay: row.pay,
      abayaBishtPay: row.abayaBishtPay, innerOtherPay: row.innerOtherPay, samplesPay: row.samplesPay,
      bishtSamples: row.bishtSamples, otherSamples: row.otherSamples, bishtSamplesPay: row.bishtSamplesPay, otherSamplesPay: row.otherSamplesPay,   // Release 127: sample split
      abayaBishtSamples: row.abayaBishtSamples, abayaBishtSamplesPay: row.abayaBishtSamplesPay } };   // Release 135: bishtSamples now = Abaya + Bisht samples (x1.500)
}

// ---- Supervisor/admin: approvals ----
// Adds this-round / earlier / total seconds to each job, where "earlier" is
// every other finished attempt on the same order line (e.g. before a QC
// rejection), so the supervisor sees the whole time the tailor has spent.
async function withLineTotals(rows) {
  const out = [];
  for (const j of rows) {
    const f = formatAtelierJob(j);
    const thisSec = Math.round(Number(j.duration_ms || 0) / 1000);
    let priorSec = 0;
    if (j.order_no) {
      let q = `atelier_jobs?order_no=eq.${encodeURIComponent(j.order_no)}&id=neq.${j.id}&status=in.(pending,approved,rework)&duration_ms=not.is.null&select=duration_ms`;
      if (j.sku) q += `&sku=eq.${encodeURIComponent(j.sku)}`;
      const others = (await sbFetch('GET', q)) || [];
      priorSec = Math.round(others.reduce((a, r) => a + Number(r.duration_ms || 0), 0) / 1000);
    }
    f.thisSeconds = thisSec; f.priorSeconds = priorSec; f.totalSeconds = thisSec + priorSec;
    out.push(f);
  }
  return out;
}

// Jobs approved in the last N days — lets Admin / Fulfillment send back a
// piece that QC approved by mistake (see doAtelierRejectJob).
async function doAtelierRecentApproved(params) {
  let days = parseInt(params && params.days, 10);
  if (!days || days < 1) days = 7;
  if (days > 60) days = 60;
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = (await sbFetch('GET',
    `atelier_jobs?status=eq.approved&approved_at=gte.${encodeURIComponent(since)}&select=*&order=approved_at.desc&limit=60`)) || [];
  rows.reverse(); // newest 60 fetched, shown oldest -> newest
  return {
    success: true, days,
    jobs: rows.map(j => Object.assign(formatAtelierJob(j), {
      approvedBy: j.approved_by || null,
      thisSeconds: Math.round(Number(j.duration_ms || 0) / 1000), priorSeconds: 0,
      totalSeconds: Math.round(Number(j.duration_ms || 0) / 1000)
    }))
  };
}

// ---- QC → Embroidery: after stitching, QC can send the piece to machine (Abdullah / Asif) or hand (Akil)
// embroidery. The order carries a marker in rework_note; the embroidery desks use their normal screens, and when
// they finish, the job is back in QC (state 'done') for final approval. No new DB columns. ----
const QC_EMB_MARK = '🧵 QC → Embroidery';
const EMB_ACTIVE = ['NEED', 'RED', 'SENT', 'READY', 'RCVD', 'WORK', 'PAUSE'];
function qcEmbInfo(rec) {
  if (!rec || !rec.rework_note || rec.rework_note.indexOf(QC_EMB_MARK) !== 0) return null;
  const m = /\((machine|hand) · ([^)]+)\)/.exec(rec.rework_note) || [];
  const kind = m[1] || 'mach', person = m[2] || '';
  const k = kind === 'hand' ? 'hand' : 'mach';
  const code = parseEmbValue(k === 'hand' ? rec.hand_emb : rec.machine_emb).code;
  const live = k === 'hand' ? (rec.hand_emb_person || person) : (rec.mach_emb_person || person);
  return { kind: k, person: live, code, state: EMB_ACTIVE.indexOf(code) !== -1 ? 'with' : 'done' };
}
async function attachEmbInfo(jobs) {
  for (const j of jobs) {
    if (!j.orderNo || !j.sku) continue;
    const rows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(j.orderNo)}&sku=eq.${encodeURIComponent(j.sku)}&is_done=eq.false&select=rework_note,machine_emb,hand_emb,mach_emb_person,hand_emb_person&limit=1`);
    const e = qcEmbInfo(rows && rows[0]);
    if (e) j.emb = e;
  }
  return jobs;
}
async function doAtelierSendToEmbroidery(params) {
  const id = parseInt(params.jobId, 10);
  if (!id) return { success: false, error: 'Invalid job id.' };
  const kind = (params.kind || '').toString();
  let person = (params.person || '').toString();
  if (kind === 'hand') person = 'Akil';
  else if (kind === 'mach') { if (MACH_PEOPLE.indexOf(person) === -1) return { success: false, error: 'Choose Abdullah or Asif.' }; }
  else return { success: false, error: 'Choose machine or hand embroidery.' };
  const approver = (params.authenticatedName || params.role || '').toString();
  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${id}&select=*&limit=1`);
  const job = rows && rows[0];
  if (!job) return { success: false, error: 'Job not found.' };
  if (job.status !== 'pending') return { success: false, error: 'This job is not pending approval.' };
  if (job.tailor === approver) return { success: false, error: 'You cannot review your own work.' };
  if (!job.order_no || !job.sku) return { success: false, error: 'This job has no order line to send.' };
  const orows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(job.order_no)}&sku=eq.${encodeURIComponent(job.sku)}&is_done=eq.false&select=id,rework_note,machine_emb,hand_emb,mach_emb_person,hand_emb_person&order=id.desc&limit=1`);
  const rec = orows && orows[0];
  if (!rec) return { success: false, error: 'Order line not found.' };
  const cur = qcEmbInfo(rec);
  if (cur && cur.state === 'with') return { success: false, error: 'Already with ' + cur.person + ' for embroidery.' };
  const stamp = embStampNow();
  const patch = { rework_note: `${QC_EMB_MARK} (${kind === 'hand' ? 'hand' : 'machine'} · ${person}) — sent by ${approver}, ${stamp}. Comes back to QC when done.` };
  if (kind === 'mach') { patch.machine_emb = (person === 'Asif' ? 'SENT|' : 'NEED|') + stamp; patch.mach_emb_person = person; }
  else { patch.hand_emb = 'READY|' + stamp; patch.hand_emb_person = null; await deleteHandParts(rec.id); }
  await sbUpdate('orders', rec.id, patch);
  logLineEvent(job.order_no, job.sku, 'embroidery', `QC sent to ${kind === 'hand' ? 'HAND' : 'MACHINE'} embroidery (${person}) by ${approver} — returns to QC when done`, approver);
  pushShopifyUpdate(job.order_no, `${kind === 'hand' ? 'Hand' : 'Machine'} embroidery — with ${person} (from QC)`);
  return { success: true, kind, person };
}

async function doAtelierApprovalsList() {
  const rows = (await sbFetch('GET', 'atelier_jobs?status=eq.pending&select=*&order=end_at.asc')) || [];
  return { success: true, jobs: await attachEmbInfo(await withLineTotals(rows)) };
}

// ---- Supervisor scan-to-approve: look up the Atelier job for a scanned
// order/SKU label (the same labels already used by inventory/master/tailor
// scanning elsewhere in the app). Prefers a job awaiting approval; if none
// is pending, returns the most recent job for that line anyway so the
// supervisor sees *why* nothing is waiting (still in progress, already
// approved, not started yet) instead of a bare "not found". ----
async function doAtelierFindPendingByCode(params) {
  const orderNo = (params.orderNo || '').toString().trim();
  const sku = (params.sku || '').toString().trim();
  if (!orderNo && !sku) return { success: false, error: "Scanned code didn't contain an order number or SKU." };

  // Pin the scan to ONE exact order line first, then look up that line's job.
  let lineOrder = orderNo, lineSku = sku;
  if (orderNo) {
    const res = await resolveScannedLine(params);
    if (res.ok) { lineOrder = res.rec.order_no; lineSku = res.rec.sku || ''; }
    else if (res.ambiguous) return { success: false, error: res.error };
    // not found in orders -> fall through to the job tables with what was scanned
  }
  const base = lineOrder && lineSku
    ? `order_no=eq.${encodeURIComponent(lineOrder)}&sku=eq.${encodeURIComponent(lineSku)}`
    : lineOrder
      ? `order_no=eq.${encodeURIComponent(lineOrder)}`
      : `sku=eq.${encodeURIComponent(lineSku)}`;

  const pending = (await sbFetch('GET', `atelier_jobs?${base}&status=eq.pending&select=*&order=created_at.desc&limit=3`)) || [];
  if (pending.length) {
    return { success: true, job: (await attachEmbInfo(await withLineTotals([pending[0]])))[0], matchStatus: 'pending' };
  }
  const any = await sbFetch('GET', `atelier_jobs?${base}&select=*&order=created_at.desc&limit=1`);
  if (any && any[0]) return { success: true, job: formatAtelierJob(any[0]), matchStatus: any[0].status };

  return { success: false, error: 'No Atelier job found yet for this order/SKU.' };
}

async function qcEmbBlock(job) {
  if (!job.order_no || !job.sku) return null;
  const rows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(job.order_no)}&sku=eq.${encodeURIComponent(job.sku)}&is_done=eq.false&select=rework_note,machine_emb,hand_emb,mach_emb_person,hand_emb_person&limit=1`);
  const e = qcEmbInfo(rows && rows[0]);
  return e && e.state === 'with' ? { success: false, error: 'This piece is with ' + e.person + ' for embroidery — it comes back to QC when they finish.' } : null;
}
async function doAtelierApproveJob(params) {
  const id = parseInt(params.jobId, 10);
  if (!id) return { success: false, error: 'Invalid job id.' };
  const approver = (params.authenticatedName || params.role || '').toString();

  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${id}&select=*&limit=1`);
  const job = rows && rows[0];
  if (!job) return { success: false, error: 'Job not found.' };
  if (job.status !== 'pending') return { success: false, error: 'This job is not pending approval.' };
  if (job.tailor === approver) return { success: false, error: 'You cannot approve your own work.' }; // enforced server-side, not just in the UI
  { const blk = await qcEmbBlock(job); if (blk) return blk; }

  // Piece count is fixed — approvers can't change it (any correctedQty sent is ignored).
  const qty = job.qty;

  const settings = await getAtelierSettings();
  const standardMin = (await getStandardMinutes(job.model, job.garment_type)) * qty;
  const rate = (settings.type_rates || {})[job.garment_type];
  const patch = {
    qty, standard_min: standardMin, status: 'approved',
    approved_at: new Date().toISOString(), approved_by: approver,
    // Trial mode pays per job immediately. Live mode pay is a monthly
    // function of standard hours/efficiency/rework (see the payroll
    // report below), so no per-job amount is stored for it.
    pay_amount: settings.mode === 'trial' ? +(Number(rate || 0) * qty).toFixed(3) : null
  };
  await sbUpdate('atelier_jobs', id, patch);
  logLineEvent(job.order_no, job.sku, 'qc', `QC approved by ${approver} — tailoring by ${job.tailor}, ${qty} pc(s)`, approver);
  if (job.order_no && job.sku) {
    const orderRows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(job.order_no)}&sku=eq.${encodeURIComponent(job.sku)}&select=id,is_done,tailor&order=id.desc`);
    // If duplicate order_no+sku rows exist, finish the one this tailor actually
    // holds (not-done first) instead of whichever row the DB returns first.
    const orderRec = (orderRows || []).find(r => !r.is_done && r.tailor === job.tailor) || (orderRows || []).find(r => !r.is_done) || (orderRows || [])[0];
    if (orderRec) {
      // Approval finishes the order: mark it Done so it moves to the
      // Completed tab. (An order already marked Done keeps its original date.)
      const orderPatch = { rework_note: null };
      if (!orderRec.is_done) { orderPatch.is_done = true; orderPatch.done_at = new Date().toISOString(); }
      // Release 126 (Automation #29, 17719 / 913): the line being completed now carries the tailor who is credited for it - before, orders.tailor
      // kept whoever was assigned last (M1) while pay / history credited the job's tailor (M8). tailor_assigned_at is kept as-is (it records when the
      // line was last handed over; the timeline note below records the correction). An already-Done row is not re-attributed.
      const reattributed = !orderRec.is_done && job.tailor && orderRec.tailor !== job.tailor ? (orderRec.tailor || 'nobody') : null;
      if (reattributed) orderPatch.tailor = job.tailor;
      await sbUpdate('orders', orderRec.id, orderPatch);
      if (reattributed) logOrderEvent({ orderId: orderRec.id, orderNo: job.order_no, sku: job.sku }, 'tailoring',
        `Done line credited to Tailor ${job.tailor} (QC approved their job) — it was assigned to ${reattributed}`, approver);
      if (!orderRec.is_done) {
        pushShopifyUpdate(job.order_no, 'Production complete — Done ✅');
        logOrderEvent({ orderId: orderRec.id, orderNo: job.order_no, sku: job.sku }, 'done', 'Production complete — order marked Done', approver);
      }
    }
    // Release 131 (Automation #35): QC pass → Factory +1 (queued; never blocks the approval). No tracker line → logged as excluded.
    if (typeof qcStockHook === 'function') qcStockHook(orderRec ? orderRec.id : { order_no: job.order_no, sku: job.sku }, { source: 'QC approve', actor: approver, jobId: id, forceDesired: orderRec ? undefined : 1 });
  }
  if (SHOPIFY_ENABLED) pushShopifyUpdate(job.order_no, `Tailoring approved — ${job.tailor}, ${qty} pc(s)`);
  return { success: true };
}

// === R126 PICK ROW START
// Release 126: choose the order row a job belongs to among duplicate order_no+sku rows - the row held by the job's tailor in the expected Done
// state, then any row held by that tailor, then any row in the expected state, then the first row (old behaviour). Never throws on null / [].
function pickOrderRowForJob(rows, tailor, wantDone) {
  const rs = Array.isArray(rows) ? rows : [];
  return rs.find(r => r.tailor === tailor && !!r.is_done === !!wantDone) || rs.find(r => r.tailor === tailor) || rs.find(r => !!r.is_done === !!wantDone) || rs[0] || null;
}
// === R126 PICK ROW END
// Rejection must always be attributed to one of three causes, so payroll
// and standard-time analysis (and the tailor themselves) can see *why* a
// job was sent back rather than just that it was.
const ATELIER_REJECT_REASONS = ["Master's issue", "Tailor's issue", "Fabric issue", "Machine embroidery issue", "Hand embroidery issue"];
// When the cause is the fabric itself, we also need to know *what* about
// it was wrong, so whoever re-checks it (Inventory/Admin) knows what to
// fix rather than just "something's wrong".
const ATELIER_FABRIC_ISSUE_TYPES = [
  'Wrong fabric used', 'Fabric damaged / torn', 'Not enough fabric',
  'Wrong color / shade', 'Fabric quality issue', 'Other'
];
async function doAtelierRejectJob(params) {
  const id = parseInt(params.jobId, 10);
  if (!id) return { success: false, error: 'Invalid job id.' };
  const reason = (params.reason || '').toString().trim();
  if (ATELIER_REJECT_REASONS.indexOf(reason) === -1) {
    return { success: false, error: "Please select a reason: Master's issue, Tailor's issue, Fabric issue, Machine embroidery issue or Hand embroidery issue." };
  }
  let fabricIssueType = null;
  if (reason === 'Fabric issue') {
    fabricIssueType = (params.fabricIssueType || '').toString().trim();
    if (ATELIER_FABRIC_ISSUE_TYPES.indexOf(fabricIssueType) === -1) {
      return { success: false, error: 'Please select what kind of fabric issue this is.' };
    }
  }
  const approver = (params.authenticatedName || params.role || '').toString();

  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${id}&select=tailor,status,order_no,sku,master&limit=1`);
  const job = rows && rows[0];
  if (!job) return { success: false, error: 'Job not found.' };
  // Admin / Fulfillment may also send back a job that was already approved
  // (QC made a mistake) — that reopens the order, which approval had marked Done.
  const wasApproved = job.status === 'approved' && (params.role === 'admin' || params.role === 'fulfillment');
  if (job.status !== 'pending' && !wasApproved) return { success: false, error: 'This job is not pending approval.' };
  if (job.tailor === approver) return { success: false, error: 'You cannot review your own work.' };
  if (job.status === 'pending') { const blk = await qcEmbBlock(job); if (blk) return blk; }
  const reopen = wasApproved ? { is_done: false, done_at: null } : {};

  const jobPatch = {
    status: 'rework', rework_at: new Date().toISOString(), pay_amount: 0,
    reject_reason: reason, rejected_by: approver, fabric_issue_type: fabricIssueType
  };
  if (wasApproved) { jobPatch.approved_at = null; jobPatch.approved_by = null; }
  await sbUpdate('atelier_jobs', id, jobPatch);
  {
    const rw = reason === "Master's issue" ? 'the master' : reason === 'Fabric issue' ? 'fabric check' : reason === 'Machine embroidery issue' ? 'machine embroidery' : reason === 'Hand embroidery issue' ? 'hand embroidery' : 'you';
    notifyStaff('tailor', job.tailor, 'Sent back by QC', 'Order ' + job.order_no + ' — ' + reason + ' — goes back to ' + rw + '.');
    if (reason === "Master's issue" && job.master) notifyStaff('master', job.master, 'Rework from QC', 'Order ' + job.order_no + ' — master\'s issue — comes back to you.');
    if (reason === 'Hand embroidery issue') notifyHandDesk('Rework from QC', 'Order ' + job.order_no + ' — hand embroidery issue.');
    if (reason === 'Machine embroidery issue') notifyRoles(['admin'], 'Rework from QC', 'Order ' + job.order_no + ' — machine embroidery issue.');
  }
  {
    const routed = reason === 'Machine embroidery issue' ? 'sent back to MACHINE EMBROIDERY' : reason === 'Hand embroidery issue' ? 'sent back to HAND EMBROIDERY (Akil)' : reason === "Master's issue" ? `sent back to Master (${job.master || 'cutting master'}) for re-cut`
      : reason === 'Fabric issue' ? 'sent back to the fabric check — WHOLE GARMENT to be redone (fabric, cutting, tailoring)' : `sent back to Tailor ${job.tailor} to redo`;
    logLineEvent(job.order_no, job.sku, 'rework',
      `QC rejected by ${approver} — ${reason}${fabricIssueType ? ' (' + fabricIssueType + ')' : ''}; ${routed}`, approver);
  }

  // Route it back to whoever's responsible. Tailor's issue needs nothing
  // extra — the order line is still assigned to that tailor, so it's
  // already sitting back in their queue to redo. Master's issue and
  // Fabric issue both need the main order record nudged so the right
  // person sees it next time they touch that order.
  if (job.order_no && job.sku) {
    // Release 126: with duplicate order_no+sku rows, pick the row held by the job's tailor (same pattern as approve), not bare limit=1
    const orderRows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(job.order_no)}&sku=eq.${encodeURIComponent(job.sku)}&select=id,is_done,tailor&order=id.desc`);
    const orderRec = pickOrderRowForJob(orderRows, job.tailor, wasApproved);
    if (orderRec) {
      const stamp = new Date().toLocaleString();
      if (reason === "Master's issue") {
        // Send it back to the same cutting master: clear the tailor so it
        // drops out of the tailor's queue until the master re-cuts and
        // reassigns, but leave `master` untouched so it's obvious whose
        // re-cut this is.
        await sbUpdate('orders', orderRec.id, Object.assign({
          tailor: null, tailor_assigned_at: null,
          master_work: JSON.stringify({ prev: mwTotal(parseMasterWork((await sbFetch('GET', `orders?id=eq.${orderRec.id}&select=master_work&limit=1`) || [{}])[0].master_work)) }),
          rework_note: `⚠️ Rejected — Master's issue (${job.master || 'cutting master'}) — needs re-cut. By ${approver}, ${stamp}.`
        }, reopen));
      } else if (reason === 'Machine embroidery issue' || reason === 'Hand embroidery issue') {
        // Back to that embroidery department.
        const full = await sbFetch('GET', `orders?id=eq.${orderRec.id}&select=mach_emb_person,hand_emb_person,machine_emb,hand_emb&limit=1`);
        const er = (full && full[0]) || {};
        if (reason === 'Machine embroidery issue') {
          const mp = er.mach_emb_person;
          if (!mp) return { success: false, error: 'This order has no machine embroidery person recorded — pick another reason.' };
          // Asif: back to Asif, then returns to the same tailor. Abdullah: back to Abdullah, admin receives, master re-assigns the tailor.
          const patch = { machine_emb: (mp === 'Asif' ? 'SENT|' : 'NEED|') + embStampNow(),
            rework_note: `⚠️ Rejected — Machine embroidery issue — back to ${mp}. By ${approver}, ${stamp}.` };
          if (mp !== 'Asif') { patch.tailor = null; patch.tailor_assigned_at = null; }
          await sbUpdate('orders', orderRec.id, Object.assign(patch, reopen));
        } else {
          // Akil receives it again, assigns a person; afterwards the master receives it and assigns the tailor.
          await deleteHandParts(orderRec.id);
          await sbUpdate('orders', orderRec.id, Object.assign({
            hand_emb: 'READY|' + embStampNow(), hand_emb_person: null, tailor: null, tailor_assigned_at: null,
            rework_note: `⚠️ Rejected — Hand embroidery issue — back to hand embroidery (Akil). By ${approver}, ${stamp}.`
          }, reopen));
        }
      } else if (reason === 'Fabric issue') {
        // Send it back to Inventory/Admin: reopen the fabric-check step so
        // it shows up wherever "awaiting fabric" is tracked, tagged with
        // exactly what's wrong with the fabric.
        // Fabric issue = the whole garment has to be remade. Back to the very
        // start: fabric check, then cutting, then tailoring (and embroidery,
        // which was done on the faulty piece) all happen again from scratch.
        await deleteHandParts(orderRec.id);
        await sbUpdate('orders', orderRec.id, Object.assign({
          fabric_status: null, fabric_source: null, fabric_purchase_status: null,
          master: null, master_assigned_at: null, master_work: null, tailor: null, tailor_assigned_at: null,
          machine_emb: null, hand_emb: null, mach_emb_person: null, hand_emb_person: null,
          mach_emb_fabric: null, mach_emb_meters_sent: null, mach_emb_meters_received: null,
          rework_note: `⚠️ Rejected — Fabric issue: ${fabricIssueType}. WHOLE GARMENT TO BE REDONE from fabric check. By ${approver}, ${stamp}.`
        }, reopen));
      } else {
        // Tailor's issue — just leave a visible note; no reassignment needed.
        await sbUpdate('orders', orderRec.id, Object.assign({
          rework_note: `⚠️ Rejected — Tailor's issue (${job.tailor}) — please redo. By ${approver}, ${stamp}.`
        }, reopen));
      }
      // QC had approved it by mistake: the line is open again (the shop marks the piece unfulfilled)
      if (wasApproved) {
        logOrderEvent({ orderId: orderRec.id, orderNo: job.order_no, sku: job.sku }, 'reopened',
          `QC approval undone by ${approver} — the piece was sent back (${reason}), order line reopened`, approver);
      }
      // Release 131 (Automation #35): passed → rework / scrap-remake (QC mistake) = Factory −1 (fulfilled guard in the worker); a reject
      // without a prior pass leaves the line open → the hook finds nothing to move.
      if (typeof qcStockHook === 'function') qcStockHook(orderRec.id, { source: 'QC reject' + (wasApproved ? ' after pass' : '') + ' (' + reason + ')', actor: approver, jobId: id });
    }
  }

  return { success: true };
}

// Undoes a finish that was pressed by mistake — the job never gets reviewed
// at all; it's deleted outright (no time or pay recorded, unlike a reject)
// and the order line is handed to whichever tailor the supervisor picks,
// which may or may not be the same tailor who scanned it in the first place.
async function doAtelierRevertJob(params) {
  const id = parseInt(params.jobId, 10);
  if (!id) return { success: false, error: 'Invalid job id.' };
  const newTailor = (params.newTailor || '').toString().trim();
  if (!newTailor) return { success: false, error: 'Please choose which tailor to give this to.' };

  const tailors = await getActiveStaffNames('tailor');
  if (tailors.indexOf(newTailor) === -1) {
    return { success: false, error: 'Unknown tailor: ' + newTailor };
  }

  const approver = (params.authenticatedName || params.role || '').toString();
  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${id}&select=tailor,status,order_no,sku&limit=1`);
  const job = rows && rows[0];
  if (!job) return { success: false, error: 'Job not found.' };
  if (job.status !== 'pending') return { success: false, error: 'This job is not in QC — it may have already been approved, rejected, or reverted.' };

  await sbFetch('DELETE', `atelier_jobs?id=eq.${id}`, undefined, { Prefer: 'return=minimal' });

  if (job.order_no && job.sku) {
    // Release 126: tailor-matching row first among duplicates (same pattern as approve / reject), not bare limit=1
    const orderRows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(job.order_no)}&sku=eq.${encodeURIComponent(job.sku)}&select=id,is_done,tailor&order=id.desc`);
    const orderRec = pickOrderRowForJob(orderRows, job.tailor, false);
    if (orderRec) {
      const stamp = new Date().toLocaleString();
      if (typeof qcStockHook === 'function') qcStockHook(orderRec.id, { source: 'QC revert / reassign', actor: approver, jobId: id });   // Release 131: line stays open → nothing to move
      await sbUpdate('orders', orderRec.id, {
        tailor: newTailor, tailor_assigned_at: new Date().toISOString(),
        // Admin reverts (a tailor's mis-click) carry no rework tag; QC / Fulfillment reverts do.
        rework_note: (params.role || '') === 'admin' ? null
          : `↩️ Reverted from QC (was finished by ${job.tailor}) — reassigned to ${newTailor} by ${approver}, ${stamp}.`
      });
    }
    logOrderEvent({ orderId: orderRec ? orderRec.id : null, orderNo: job.order_no, sku: job.sku }, 'rework',
      `Reverted from QC (finished by ${job.tailor}) — reassigned to Tailor ${newTailor}`, approver);
    if (SHOPIFY_ENABLED) pushShopifyUpdate(job.order_no, `Reverted from QC — reassigned to Tailor: ${newTailor}`);
  }

  return { success: true };
}


// order line (any status), so a supervisor can see what's actually blocking
// a tailor from starting it again — and clear it if it's a stray one.
async function doAtelierJobsForLine(params) {
  const orderNo = (params.orderNo || '').toString().trim();
  if (!orderNo) return { success: false, error: 'Order number is required.' };
  const sku = (params.sku || '').toString().trim();
  const skuQ = sku ? `&sku=eq.${encodeURIComponent(sku)}` : '';
  const rows = await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(orderNo)}${skuQ}&select=*&order=start_at.desc`);
  return { success: true, jobs: (rows || []).map(formatAtelierJob) };
}

// Cancels a stray job (active or pending) that's blocking a line, without
// touching payroll — only jobs that were never approved can be cancelled,
// so a completed/paid job can't accidentally be erased this way.
async function doAtelierCancelJob(params) { return atelierCancelJobCore(params, ''); }
// Release 146 (Automation #65): the Workstation "Find job → Cancel" body, shared with Admin's unassign / reassign (r146UpdateTailor). Same result as
// before: status 'cancelled', timer stopped (run_since null), pay_amount 0 (payroll counts only pending / approved jobs, QC lists only pending), one
// timeline line with the actor. New: the write only hits a job that is STILL active / pending (conditional PATCH), so a job QC approved a moment ago
// is never turned into an unpaid cancelled one.
async function atelierCancelJobCore(params, why) {
  const id = parseInt(params.jobId, 10);
  if (!id) return { success: false, error: 'Invalid job id.' };
  const rows = await sbFetch('GET', `atelier_jobs?id=eq.${id}&select=status,order_no,sku,tailor&limit=1`);
  const job = rows && rows[0];
  if (!job) return { success: false, error: 'Job not found.' };
  if (job.status !== 'active' && job.status !== 'pending') {
    return { success: false, error: 'Only an active or pending job can be cancelled.' };
  }
  const hit = await sbFetch('PATCH', `atelier_jobs?id=eq.${id}&status=in.(active,pending)`, { status: 'cancelled', run_since: null, pay_amount: 0 }, { Prefer: 'return=representation' });
  if (Array.isArray(hit) && !hit.length) return { success: false, error: 'Only an active or pending job can be cancelled.' };
  logLineEvent(job.order_no, job.sku, 'tailoring', `Tailoring job by ${job.tailor} cancelled${why || ''}`, actorOf(params));
  return { success: true, job: { id, tailor: job.tailor, status: job.status } };
}

// ---- Supervisor/admin: team status ----
async function doAtelierTeamToday() {
  const tailors = await getActiveStaffNames('tailor');
  const jobs = (await sbFetch('GET', `atelier_jobs?created_at=gte.${atelierTodayStartIso()}&select=*`)) || [];
  const openCalls = (await sbFetch('GET', 'atelier_calls?open=eq.true&select=tailor')) || [];
  const stopped = new Set(openCalls.map(c => c.tailor));

  const byTailor = {};
  tailors.forEach(t => { byTailor[t] = { tailor: t, status: 'waiting', currentOrder: null, activeCount: 0, pieces: 0, minutes: 0 }; });
  jobs.forEach(j => {
    const b = byTailor[j.tailor] || (byTailor[j.tailor] = { tailor: j.tailor, status: 'waiting', currentOrder: null, activeCount: 0, pieces: 0, minutes: 0 });
    if (j.status === 'approved' || j.status === 'pending') b.pieces += (j.qty || 0);
    b.minutes += (j.duration_ms || j.accum_ms || 0) / 60000;
    if (j.status === 'active') {
      b.activeCount++;
      // A tailor can have several jobs in progress at once now — prefer
      // showing whichever one is actually running; fall back to the first
      // paused one seen if nothing is running (yet).
      if (j.run_since || !b.currentOrder) {
        b.currentOrder = { orderNo: j.order_no, sku: j.sku, garmentType: j.garment_type, pauseReason: j.run_since ? null : (j.pause_reason || null) };
        b.status = stopped.has(j.tailor) ? 'machine_stopped' : (j.run_since ? 'working' : 'paused');
      }
    }
  });
  return { success: true, team: Object.values(byTailor).map(b => Object.assign({}, b, { minutes: Math.round(b.minutes) })) };
}

// === R122 EXPECTED START
// Release 122 (Automation #20): expected stitching time on the admin live tailor views (Live report — Tailors + Insight live timers).
// Zeeshan: "based on the SKU's average / fastest / slowest, show whether the tailor is on track, took longer or finished quicker".
// Read-only, no schema change. History = finished stitching attempts (pending / approved / rework, duration_ms set) that ended in the
// last EXP_WINDOW_DAYS days, summed into pieces by order_no + sku + tailor exactly like the By Time report (btCompute: a rework attempt
// adds to its piece). Per-piece time = piece duration / qty (qty from the job rows, default 1); pieces under 10 minutes per piece are
// ignored (same BT_MIN rule; also drops the zero-duration mark-done sample jobs). Samples (SAMPLE- order numbers) and customer orders are
// kept apart: sample history never sets an order's expectation and vice versa.
// Basis for a live job, in order: same SKU (trimmed, case-insensitive) -> same model -> standard time (standard_min of the job, else
// getStandardMinutes) with fast = slow = avg and pieces 0. The numbers are scaled by the live job's qty. Never fabricated.
// Cache: the stats are rebuilt at most every EXP_CACHE_MS (5 min) for everyone (nothing user-specific), so a piece finished in the
// last 5 minutes may not be counted yet. A failed history query is remembered for EXP_FAIL_MS (1 min, no hammering) and the live view
// falls back to the standard basis - the live view never breaks because the stats failed.
const EXP_WINDOW_DAYS = 90, EXP_MIN_PIECE_MS = 10 * 60000, EXP_CACHE_MS = 5 * 60000, EXP_FAIL_MS = 60000, EXP_PAGE = 1000, EXP_MAX_PAGES = 20;
const expKey = s => (s == null ? '' : String(s)).trim().toUpperCase();
let expCache = null;   // { at, stats } (stats null = the last query failed)
let expInflight = null;
// rows: finished attempts { tailor, order_no, sku, model, qty, status, duration_ms } -> { sku: {key: {n,sum,min,max}}, model: {...} }
function expBuildStats(rows) {
  const pieces = new Map();
  (rows || []).forEach(r => {
    if (!r || !r.tailor || r.status === 'active') return;   // the live (active) job itself never counts toward its own expectation
    if (!['pending', 'approved', 'rework'].includes(r.status)) return;
    const d = Number(r.duration_ms);
    if (!(d > 0)) return;
    const k = (r.order_no || '') + '|' + (r.sku || '') + '|' + r.tailor;
    let p = pieces.get(k);
    if (!p) pieces.set(k, p = { sample: isSampleJob(r), sku: expKey(r.sku), model: expKey(r.model || atelierModelFromSku(r.sku)), d: 0, qty: 1 });
    p.d += d;
    const q = Number(r.qty);
    if (q > 1) p.qty = Math.max(p.qty, q);
  });
  const stats = { sku: {}, model: {} };
  const add = (bucket, key, v) => { const s = bucket[key] || (bucket[key] = { n: 0, sum: 0, min: Infinity, max: 0 }); s.n++; s.sum += v; s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); };
  pieces.forEach(p => {
    const per = p.d / p.qty;
    if (per < EXP_MIN_PIECE_MS) return;
    const pre = p.sample ? 'S|' : 'O|';
    if (p.sku) add(stats.sku, pre + p.sku, per);
    if (p.model) add(stats.model, pre + p.model, per);
  });
  return stats;
}
async function expFetchHistory(nowMs) {
  const since = new Date(nowMs - EXP_WINDOW_DAYS * 86400000).toISOString();
  const rows = [];
  for (let page = 0; page < EXP_MAX_PAGES; page++) {
    const chunk = (await sbFetch('GET',
      `atelier_jobs?status=in.(pending,approved,rework)&duration_ms=not.is.null&end_at=gte.${encodeURIComponent(since)}` +
      `&select=tailor,order_no,sku,model,qty,status,duration_ms&order=id.asc&limit=${EXP_PAGE}&offset=${page * EXP_PAGE}`)) || [];
    chunk.forEach(r => rows.push(r));
    if (chunk.length < EXP_PAGE) break;
  }
  return rows;
}
async function expGetStats() {
  const now = Date.now();
  if (expCache && now - expCache.at < (expCache.stats ? EXP_CACHE_MS : EXP_FAIL_MS)) return expCache.stats;
  if (!expInflight) {
    expInflight = (async () => {
      try { const stats = expBuildStats(await expFetchHistory(now)); expCache = { at: now, stats }; }
      catch (e) { console.error('Release 122 expected-time history failed:', e && e.message); expCache = { at: now, stats: null }; }
      finally { expInflight = null; }
      return expCache.stats;
    })();
  }
  return expInflight;
}
// expected for ONE live job (already scaled by its qty), or null when nothing is known
async function expForJob(j, stats) {
  const qty = Number(j.qty) > 0 ? Number(j.qty) : 1;
  const pre = isSampleJob(j) ? 'S|' : 'O|';
  const sku = expKey(j.sku), model = expKey(j.model || atelierModelFromSku(j.sku));
  const hit = stats && ((sku && stats.sku[pre + sku] && { s: stats.sku[pre + sku], basis: 'sku' }) || (model && stats.model[pre + model] && { s: stats.model[pre + model], basis: 'model' }));
  if (hit && hit.s.n >= 1) {
    return { avgMs: Math.round(hit.s.sum / hit.s.n * qty), fastMs: Math.round(hit.s.min * qty), slowMs: Math.round(hit.s.max * qty), pieces: hit.s.n, basis: hit.basis };
  }
  let min = Number(j.standard_min);
  if (!(min > 0)) {
    try { min = Number(await getStandardMinutes(model, j.garment_type)) * qty; } catch (e) { min = 0; }   // never fails the live view
  }
  if (!(min > 0)) return null;
  const ms = Math.round(min * 60000);
  return { avgMs: ms, fastMs: ms, slowMs: ms, pieces: 0, basis: 'standard' };
}
// === R122 EXPECTED END

// ---- Live floor view: every job currently in progress in the tailor portal ----
// Read-only. Returns the raw timer state (accum_ms + run_since) plus the
// server clock, so the browser can tick each timer every second on its own
// and only needs to re-poll every ~15s to pick up starts / pauses / finishes.
async function doAtelierLiveJobs() {
  const [jobs, openCalls] = await Promise.all([
    sbFetch('GET', 'atelier_jobs?status=eq.active&select=*&order=start_at.asc'),
    sbFetch('GET', 'atelier_calls?open=eq.true&select=tailor')
  ]);
  const stopped = new Set((openCalls || []).map(c => c.tailor));
  // Release 122: expected stitching time per live job (see R122 EXPECTED). A stats failure only drops to the standard basis.
  let stats = null;
  if ((jobs || []).length) { try { stats = await expGetStats(); } catch (e) { stats = null; } }
  const out = await Promise.all((jobs || []).map(async j => ({
    id: j.id, tailor: j.tailor, orderNo: j.order_no, sku: j.sku,
    garmentType: j.garment_type, startAt: j.start_at,
    accumMs: Number(j.accum_ms || 0), runSince: j.run_since || null,
    pauseReason: j.pause_reason || null, manual: !!j.manual,
    machineStopped: stopped.has(j.tailor) && !j.run_since,   // Release 121: a running timer is Working even while a mechanic call is open
    // Release 122: + model, qty, standardMinutes, expected { avgMs, fastMs, slowMs, pieces, basis: 'sku' | 'model' | 'standard' } or null
    model: j.model || atelierModelFromSku(j.sku), qty: Number(j.qty) > 0 ? Number(j.qty) : 1,
    standardMinutes: j.standard_min != null ? Number(j.standard_min) : null,
    expected: await expForJob(j, stats).catch(() => null)
  })));
  return {
    success: true,
    now: Date.now(),
    jobs: out   // Release 122: Release 121 fields + model, qty, standardMinutes, expected
  };
}

// ---- "By Time" report: finished tailoring time per SKU / tailor ----
// Returns one compact row per finished attempt (finished = waiting for QC,
// approved, or sent back for rework) that ended inside the window. The
// browser groups them into pieces and SKUs, so switching SKU <-> Model or
// re-sorting is instant and needs no extra round trip.
async function doAtelierTimeReport(params) {
  let days = parseInt(params && params.days, 10);
  if (!days || days < 1) days = 30;
  if (days > 365) days = 365;
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const pageSize = 1000, rows = [];
  for (let page = 0; page < 20; page++) {
    const chunk = (await sbFetch('GET',
      `atelier_jobs?status=in.(pending,approved,rework)&duration_ms=not.is.null&end_at=gte.${encodeURIComponent(since)}` +
      `&select=id,tailor,order_no,sku,model,garment_type,status,duration_ms,end_at&order=id.asc&limit=${pageSize}&offset=${page * pageSize}`)) || [];
    chunk.forEach(j => rows.push({
      t: j.tailor, o: j.order_no || '', s: j.sku || '', m: j.model || atelierModelFromSku(j.sku),
      g: j.garment_type || '', st: j.status, d: Number(j.duration_ms || 0), e: j.end_at
    }));
    if (chunk.length < pageSize) break;
  }
  return { success: true, days, now: Date.now(), rows };
}

// ---- Standard times (median/P25 from finished jobs) — admin-only to edit ----
function median(nums) {
  if (!nums.length) return null;
  const s = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
function percentile(nums, p) {
  if (!nums.length) return null;
  const s = nums.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

async function doAtelierStandardsList() {
  const jobs = (await sbFetch('GET', 'atelier_jobs?status=eq.approved&duration_ms=not.is.null&select=model,qty,duration_ms,tailor')) || [];
  const byModel = {};
  // Per model, per tailor: every approved job's minutes/piece, so we can
  // tell who is fastest/slowest at sewing that particular model.
  const byModelTailor = {};
  const modelKey = m => (m || '').toString().trim().toUpperCase();
  jobs.forEach(j => {
    if (!j.model || !j.qty) return;
    j.model = modelKey(j.model); // "abc" / "ABC " / "ABC" are one model
    const minPerPiece = (j.duration_ms / 60000) / j.qty;
    (byModel[j.model] = byModel[j.model] || []).push(minPerPiece);
    if (j.tailor) {
      const tByTailor = (byModelTailor[j.model] = byModelTailor[j.model] || {});
      (tByTailor[j.tailor] = tByTailor[j.tailor] || []).push(minPerPiece);
    }
  });
  const currentRows = (await sbFetch('GET', 'atelier_standards?select=*')) || [];
  const currentByModel = {};
  currentRows.forEach(r => { currentByModel[modelKey(r.model)] = r; });

  const settings = await getAtelierSettings();
  const standards = Object.keys(byModel).map(model => {
    const vals = byModel[model];

    // Rank tailors on this model by their own average minutes/piece —
    // lower average = faster. Ties (or a single tailor) just report the
    // same name for both.
    const tailorStats = Object.keys(byModelTailor[model] || {}).map(tailor => {
      const arr = byModelTailor[model][tailor];
      const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
      return { tailor, avgMinPerPiece: +avg.toFixed(1), jobCount: arr.length };
    });
    let fastestTailor = null, slowestTailor = null;
    if (tailorStats.length) {
      fastestTailor = tailorStats.reduce((a, b) => (b.avgMinPerPiece < a.avgMinPerPiece ? b : a));
      slowestTailor = tailorStats.reduce((a, b) => (b.avgMinPerPiece > a.avgMinPerPiece ? b : a));
    }

    return {
      model, jobCount: vals.length,
      medianMinPerPiece: +median(vals).toFixed(1),
      p25MinPerPiece: +percentile(vals, 25).toFixed(1),
      currentStandard: currentByModel[model] ? Number(currentByModel[model].min_per_piece) : null,
      fastestTailor, slowestTailor
    };
  });
  return { success: true, standards, typeDefaults: settings.type_std || {} };
}

async function doAtelierSetStandard(params) {
  const model = (params.model || '').toString().trim();
  const min = parseFloat(params.min);
  if (!model || isNaN(min) || min <= 0) return { success: false, error: 'Provide a model and a positive number of minutes.' };
  await sbFetch('POST', 'atelier_standards',
    { model, min_per_piece: min, updated_at: new Date().toISOString(), updated_by: (params.authenticatedName || 'admin').toString() },
    { Prefer: 'resolution=merge-duplicates,return=minimal' });
  return { success: true };
}

async function doAtelierUseFastStandard(params) {
  const model = (params.model || '').toString().trim();
  if (!model) return { success: false, error: 'Model is required.' };
  const wantKey = model.toUpperCase();
  const jobs = ((await sbFetch('GET', 'atelier_jobs?status=eq.approved&duration_ms=not.is.null&select=model,qty,duration_ms')) || [])
    .filter(j => (j.model || '').toString().trim().toUpperCase() === wantKey);
  const vals = jobs.filter(j => j.qty).map(j => (j.duration_ms / 60000) / j.qty);
  const p25 = percentile(vals, 25);
  if (p25 == null) return { success: false, error: 'Not enough finished jobs for this model yet.' };
  return doAtelierSetStandard({ model, min: p25, authenticatedName: params.authenticatedName });
}

async function doAtelierSetTypeDefault(params) {
  const type = (params.garmentType || '').toString();
  const min = parseFloat(params.min);
  if (ATELIER_GARMENT_TYPES.indexOf(type) === -1 || isNaN(min) || min <= 0) {
    return { success: false, error: 'Invalid garment type or minutes.' };
  }
  const settings = await getAtelierSettings();
  const typeStd = Object.assign({}, settings.type_std, { [type]: min });
  await sbFetch('PATCH', 'atelier_settings?id=eq.1', { type_std: typeStd, updated_at: new Date().toISOString() }, { Prefer: 'return=minimal' });
  invalidateAtelierSettingsCache();
  return { success: true };
}

// ---- Payroll (monthly) ----
// Release 94: piece pay for a date range - every QC-approved piece + every finished sample
// (sample jobs are approved when the tailor finishes). Abaya = 1.500 KD per piece, everything else 1.000 KD.
// Release 121 amendment: samples (any type) 1.000 KD; sample jobs are also approved when the sample is marked done (doMarkSampleDone).
// Release 121 (Automation #19): ONE place for the piece rate / amount - the payroll report, the tailor's sample screens (scan, line
// card, job card, finish / mark-done toasts) and getSamples row[41] all use piecePayFor, so a screen can never disagree with the report.
// Release 127 (Automation #30): rule below superseded for Bisht - a garment type containing "bisht" (any case) is 1.500 KD order OR sample; every
// other sample stays 1.000 KD; see PIECE_RATES_TEXT / piecePayRate.
// Release 135 (Automation #46): rules below superseded - piece pay by garment TYPE only, order or sample alike: Abaya 1.500 KD, Bisht 1.500 KD,
// Inner and every other type (incl. blank) 1.000 KD. Sample-ness no longer changes the rate. See PIECE_RATES_TEXT / piecePayRate.
// Rule (Release 121 amendment, Zeeshan 2026-12-22 "the rate for the samples to be one kd"): every SAMPLE = 1.000 KD per piece whatever its
// type (Abaya included); ORDER pieces unchanged since Release 94: garment type containing "abaya" (any case) = 1.500 KD, everything else
// (incl. blank) = 1.000 KD; x qty. Sample-ness is an explicit input (isSample, from the SAMPLE- order_no / the sample flow), never guessed
// from the garment type; only isSample === true selects the sample rate.
// === R121 PIECE PAY START
const PIECE_RATE_ABAYA = 1.5, PIECE_RATE_OTHER = 1, PIECE_RATE_SAMPLE = 1;   // Release 121 amendment: + PIECE_RATE_SAMPLE (Release 135: = the Inner/other sample rate only; no longer used by piecePayRate)
const PIECE_RATE_BISHT = 1.5;   // Release 126 (Automation #29, Zeeshan 2026-12-27): Bisht ORDER pieces 1.500 KD like Abaya
// Release 127 (Automation #30, Zeeshan 2026-12-27 "the Bisht is still not calculated as 1.5kd in the samples"): Bisht is 1.500 KD everywhere,
// samples included; every other sample (Abaya samples too) stays 1.000 KD. Replaces the Release 126 "samples 1.000 KD any type" wording.
// Release 135 (Automation #46, Zeeshan 2026-12-29 "Is the sample is abaya or bisht it should be 1.5kd"): Abaya samples are 1.500 KD too - the rate
// depends on the garment type only (Abaya / Bisht 1.500, Inner and every other type 1.000), order or sample. Supersedes the Release 127 wording below.
// Release 127 wording (superseded): 'Abaya orders and Bisht (order or sample) 1.500 KD; Inner and every other order garment 1.000 KD; every other sample (Abaya, Inner, any non-Bisht type) 1.000 KD'
const PIECE_RATES_TEXT = 'Abaya and Bisht 1.500 KD (order or sample); Inner and every other garment 1.000 KD (order or sample)';   // Release 135
const isAbayaType = g => /abaya/i.test(String(g || ''));
const isBishtType = g => /bisht/i.test(String(g || ''));   // Release 126: same style as isAbayaType (case-insensitive, contains)
const isAbayaBishtType = g => isAbayaType(g) || isBishtType(g);   // Release 126: the 1.500 KD order bucket
// Release 127: order of checks = Bisht FIRST (1.500 KD order or sample), then isSample === true (every non-Bisht sample 1.000 KD, Abaya sample
// included - Zeeshan's 2026-12-22 flat sample rule now applies to non-Bisht samples only), then Abaya order 1.500, everything else 1.000.
// Release 135 (Automation #46): superseded - Bisht 1.500, Abaya 1.500, everything else 1.000, order or sample alike. isSample is kept in the
// signature for call-site compatibility but no longer changes the rate (it can never lower an Abaya / Bisht piece).
function piecePayRate(garmentType, isSample) { return isBishtType(garmentType) ? PIECE_RATE_BISHT : isAbayaType(garmentType) ? PIECE_RATE_ABAYA : PIECE_RATE_OTHER; }   // Release 135: isSample ignored
function piecePayFor(garmentType, qty, isSample) { const q = Number(qty) || 1; return +(q * piecePayRate(garmentType, isSample)).toFixed(3); }   // never NaN / blank
// === R121 PIECE PAY END
async function doAtelierPiecePay(params) {
  const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const kwToday = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
  const from = ok(params.from) ? params.from : kwToday.slice(0, 8) + '01', to = ok(params.to) ? params.to : kwToday;
  const fromIso = new Date(from + 'T00:00:00+03:00').toISOString(), toIso = new Date(new Date(to + 'T00:00:00+03:00').getTime() + 86400000).toISOString();
  const tailor = String(params.tailor || '').trim();
  const all = []; let offset = 0;
  while (true) {
    const page = (await sbFetch('GET', `atelier_jobs?status=eq.approved&approved_at=gte.${encodeURIComponent(fromIso)}&approved_at=lt.${encodeURIComponent(toIso)}` +
      (tailor ? `&tailor=eq.${encodeURIComponent(tailor)}` : '') + `&select=id,tailor,order_no,sku,garment_type,qty,approved_at,approved_by&order=approved_at.asc&limit=1000&offset=${offset}`)) || [];
    all.push(...page); if (page.length < 1000) break; offset += 1000;
  }
  // Release 126 (Automation #29): mutually exclusive buckets that add up - abayaBisht = Abaya + Bisht ORDER pcs (x1.500), innerOther = Inner and
  // every other ORDER garment (x1.000), samples = sample pcs of any type (x1.000); orderPieces = abayaBisht + innerOther; pieces = orderPieces + samples.
  // Amounts come from piecePayFor at report time from garment_type (no stored pay_amount is read here), so a rate change reprices every range.
  // Legacy aliases kept for the live Release 124 screen during the backend-first deploy gap: abaya = abayaBisht (the 1.500 KD pcs) and
  // other = innerOther + samples (the 1.000 KD pcs), so abaya x 1.5 + other x 1 still equals pay. The Release 126 screen reads the new fields only.
  // Release 127 (Automation #30): samples -> bishtSamples (x1.500) + otherSamples (x1.000), both mutually exclusive with the order buckets;
  // samples / samplesPay stay as their totals; orderPieces = abayaBisht + innerOther; pieces = orderPieces + samples; pay = sum of the four bucket pays.
  // Legacy aliases now by RATE: abaya = abayaBisht + bishtSamples (all 1.500 KD pcs), other = innerOther + otherSamples (all 1.000 KD pcs).
  // Release 135 (Automation #46): field names KEPT, classification by rate - bishtSamples now = Abaya + Bisht SAMPLE pcs (x1.500, label
  // "Abaya+Bisht sample"), otherSamples = Inner and every other-type SAMPLE pcs (x1.000). Same keys -> the live Release 127 screen keeps working
  // during the backend-first deploy gap (its sums still add up; only its old "Bisht sample" header is narrower than the data). abayaBishtSamples /
  // abayaBishtSamplesPay are added as clearer read-only aliases of bishtSamples / bishtSamplesPay (not summed separately).
  const byT = {}, pieces = [];
  all.forEach(j => {
    const qty = Number(j.qty) || 1, sample = isSampleJob(j), rate = piecePayRate(j.garment_type, sample), amt = piecePayFor(j.garment_type, qty, sample);
    // Release 127: samples split by rate - bishtSamples (x1.500) / otherSamples (x1.000); samples = their sum (ppFinishBucket)
    // Release 135: Abaya samples join the x1.500 sample bucket (isAbayaBishtType, same test as the order bucket)
    const bucket = sample ? (isAbayaBishtType(j.garment_type) ? 'bishtSamples' : 'otherSamples') : isAbayaBishtType(j.garment_type) ? 'abayaBisht' : 'innerOther';
    const b = byT[j.tailor] || (byT[j.tailor] = ppEmptyBucket({ tailor: j.tailor }));
    b[bucket] += qty; b[bucket + 'Pay'] += amt; b.pieces += qty; b.pay += amt;
    if (tailor) pieces.push({ orderNo: j.order_no, sku: j.sku, garmentType: j.garment_type || '', qty, sample, bucket, rate, amount: piecePayFor(j.garment_type, qty, sample), approvedAt: j.approved_at });
  });
  const rows = Object.values(byT).map(ppFinishBucket).sort((a, b) => b.pay - a.pay || a.tailor.localeCompare(b.tailor));
  const total = ppFinishBucket(rows.reduce((a, r) => { PP_SUM_KEYS.forEach(k => { a[k] += r[k]; }); return a; }, ppEmptyBucket({})));
  return { success: true, from, to, tailor, rates: { abaya: PIECE_RATE_ABAYA, bisht: PIECE_RATE_BISHT, abayaBisht: PIECE_RATE_ABAYA, innerOther: PIECE_RATE_OTHER, other: PIECE_RATE_OTHER, sample: PIECE_RATE_SAMPLE,
      bishtSamples: PIECE_RATE_BISHT, otherSamples: PIECE_RATE_SAMPLE, abayaBishtSamples: PIECE_RATE_ABAYA },   // Release 127: + sample bucket rates; Release 135: sample = the Inner/other sample rate, Abaya / Bisht samples 1.500
    ratesText: PIECE_RATES_TEXT, rows, total, pieces };   // Release 126: + bisht / bucket rates; total carries every bucket
}
// === R126 PP BUCKETS START
const PP_SUM_KEYS = ['abayaBisht', 'innerOther', 'bishtSamples', 'otherSamples', 'abayaBishtPay', 'innerOtherPay', 'bishtSamplesPay', 'otherSamplesPay', 'pieces', 'pay'];   // Release 127: samples split
function ppEmptyBucket(base) { const b = Object.assign({}, base); PP_SUM_KEYS.forEach(k => { b[k] = 0; }); return b; }
function ppFinishBucket(b) {
  ['abayaBishtPay', 'innerOtherPay', 'bishtSamplesPay', 'otherSamplesPay', 'pay'].forEach(k => { b[k] = +(+b[k]).toFixed(3); });   // Release 127: + sample split
  b.samples = b.bishtSamples + b.otherSamples; b.samplesPay = +(b.bishtSamplesPay + b.otherSamplesPay).toFixed(3);   // Release 127: sample totals
  b.orderPieces = b.abayaBisht + b.innerOther; b.abaya = b.abayaBisht + b.bishtSamples; b.other = b.innerOther + b.otherSamples;   // Release 127: legacy aliases by rate (see above)
  b.abayaBishtSamples = b.bishtSamples; b.abayaBishtSamplesPay = b.bishtSamplesPay;   // Release 135: clearer names for the x1.500 sample bucket (Abaya + Bisht samples)
  return b;
}
// === R126 PP BUCKETS END

async function doAtelierPayrollReport() {
  const jobs = (await sbFetch('GET', `atelier_jobs?created_at=gte.${atelierMonthStartIso()}&select=*`)) || [];
  const settings = await getAtelierSettings();
  const hoursPerDay = Number(settings.hours_per_day || 10);
  const daysPerMonth = Number(settings.days_per_month || 26);

  const byTailor = {};
  jobs.forEach(j => {
    const b = byTailor[j.tailor] || (byTailor[j.tailor] = {
      tailor: j.tailor, pieces: 0, standardHours: 0, hoursWorked: 0, reworkCount: 0, approvedPay: 0, pendingPay: 0
    });
    if (j.status === 'rework') { b.reworkCount++; }
    if (j.status === 'approved' || j.status === 'pending') {
      b.pieces += (j.qty || 0);
      b.standardHours += Number(j.standard_min || 0) / 60;
    }
    if (j.duration_ms) b.hoursWorked += j.duration_ms / 3600000;
    if (j.status === 'approved') b.approvedPay += Number(j.pay_amount || 0);
    if (j.status === 'pending') b.pendingPay += Number(j.pay_amount || 0);
  });

  const rows = Object.values(byTailor).map(b => {
    const efficiency = b.hoursWorked > 0 ? +(b.standardHours / b.hoursWorked * 100).toFixed(1) : 0;
    let livePay = null;
    if (settings.mode !== 'trial') {
      const rules = settings.pay_rules || {};
      let base = b.standardHours * Number(rules.ratePerStdHour || 0);
      const tier = (Array.isArray(rules.efficiencyTiers) ? rules.efficiencyTiers : [])
        .find(t => efficiency >= (t.min || 0) && efficiency <= (t.max != null ? t.max : Infinity));
      if (tier && tier.multiplier != null) base *= tier.multiplier;
      livePay = +Math.max(0, base - Number(rules.reworkPenalty || 0) * b.reworkCount).toFixed(3);
    }
    return {
      tailor: b.tailor, pieces: b.pieces, standardHours: +b.standardHours.toFixed(2), hoursWorked: +b.hoursWorked.toFixed(2),
      efficiency, reworkCount: b.reworkCount, approvedPay: +b.approvedPay.toFixed(3), pendingPay: +b.pendingPay.toFixed(3), livePay
    };
  });
  return { success: true, mode: settings.mode, monthlyCapacityHours: hoursPerDay * daysPerMonth, rows };
}

// ---- Settings (admin-only: rates and standard times are never sent to a
// tailor session) ----
function safeJsonObj(v) {
  if (v && typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (e) { return {}; }
}

async function doAtelierGetSettings() {
  const s = await getAtelierSettings();
  return { success: true, settings: {
    mode: s.mode, typeRates: s.type_rates, typeStd: s.type_std,
    hoursPerDay: s.hours_per_day, daysPerMonth: s.days_per_month, payRules: s.pay_rules
  } };
}

async function doAtelierSetSettings(params) {
  const patch = { updated_at: new Date().toISOString() };
  if (params.mode === 'trial' || params.mode === 'live') patch.mode = params.mode;
  if (params.typeRates !== undefined) patch.type_rates = safeJsonObj(params.typeRates);
  if (params.typeStd !== undefined) patch.type_std = safeJsonObj(params.typeStd);
  if (params.hoursPerDay) patch.hours_per_day = parseFloat(params.hoursPerDay) || 10;
  if (params.daysPerMonth) patch.days_per_month = parseFloat(params.daysPerMonth) || 26;
  if (params.payRules !== undefined) patch.pay_rules = safeJsonObj(params.payRules);
  await sbFetch('PATCH', 'atelier_settings?id=eq.1', patch, { Prefer: 'return=minimal' });
  invalidateAtelierSettingsCache();
  return { success: true };
}

// Non-sensitive slice of settings any signed-in role may read (working
// hours/day for capacity display) — never includes rates or pay rules.
async function doAtelierGetWorkingTimeConfig() {
  const s = await getAtelierSettings();
  return { success: true, hoursPerDay: s.hours_per_day, daysPerMonth: s.days_per_month, mode: s.mode };
}

// ============================================================
// Release 116 (Automation #10): Daily Tailor → QC → Shopify report, saved as an HTML draft in Gmail.
// Zeeshan (2026-12-16): once a day, record what the tailors pushed to QC the previous Kuwait day, how many of those
// passed QC / were rejected / are still waiting in QC, and how many of the passed pieces are already fulfilled in the
// shop. The report is saved as a Gmail DRAFT (never sent) in the mailbox connected on Render; the draft's To address and
// the run time (HH:MM, Asia/Kuwait) are changed in Atelier Settings → "📧 Daily QC Report". Admin only.
//   Storage: qc_report_settings (one row, id=1) + qc_report_runs (one row per attempt) — automation10-tests/qc-report-tables.sql
//   Gmail:   GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN (+ optional GMAIL_FROM) on Render only — never in
//            the database, never sent to the browser (the UI only learns "connected / not connected").
// The pure helpers between the two markers below have no network access; automations/automation10-tests runs them.
// ============================================================
// ---- Release 116: QC report pure helpers (no network) ----
const QC_KW_OFFSET_MS = 3 * 3600000;   // Kuwait = UTC+3, no DST (same +3h pattern as doAtelierPiecePay)
const QC_DEFAULT_RUN_TIME = '09:15';
const QC_RUN_LATE_MIN = 5;             // a tick that lands up to 5 minutes after the run time still runs (the run row keeps it to once a day)
const qcIsDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !isNaN(Date.parse(d + 'T00:00:00Z'));
const qcValidTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || ''));
const qcValidEmail = e => { const s = String(e || '').trim(); return s.length <= 200 && /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]{2,}$/.test(s); };
const qcNormSku = s => String(s || '').trim().toUpperCase();
const qcEsc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Kuwait calendar date + HH:MM for a moment in time.
function qcKwNow(nowMs) { const iso = new Date((nowMs == null ? Date.now() : nowMs) + QC_KW_OFFSET_MS).toISOString(); return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16) }; }
function qcPrevDay(date) { return new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10); }
// The report day as a UTC window: [date 00:00 +03, next day 00:00 +03)
function qcDayWindow(date) { const a = new Date(date + 'T00:00:00+03:00').getTime(); return { fromIso: new Date(a).toISOString(), toIso: new Date(a + 86400000).toISOString() }; }
const qcMinOfDay = hhmm => { const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : -1; };
// Should the scheduler run now? settings = { enabled, run_time }; doneDates = report dates that already have a scheduled run row.
function qcTickDecision(settings, nowMs, doneDates) {
  const s = settings || {};
  if (!s.enabled) return { run: false, why: 'disabled' };
  const kw = qcKwNow(nowMs), reportDate = qcPrevDay(kw.date);
  const want = qcMinOfDay(s.run_time || QC_DEFAULT_RUN_TIME), now = qcMinOfDay(kw.hhmm);
  if (want < 0) return { run: false, why: 'bad run time', reportDate };
  if (now < want || now >= want + QC_RUN_LATE_MIN) return { run: false, why: now < want ? 'not yet' : 'window passed', reportDate };
  const done = Array.isArray(doneDates) ? doneDates : (doneDates ? Array.from(doneDates) : []);
  if (done.indexOf(reportDate) !== -1) return { run: false, why: 'already ran', reportDate };
  return { run: true, why: 'due', reportDate };
}
const qcSubject = (date, recreated) => 'Daily QC report — ' + date + (recreated ? ' (recreated)' : '');
const qcIsSample = j => String((j && j.order_no) || '').startsWith('SAMPLE-');
const qcKwStamp = iso => { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return ''; const s = new Date(d.getTime() + QC_KW_OFFSET_MS).toISOString(); return s.slice(0, 10) + ' ' + s.slice(11, 16); };
const qcKwDate = iso => qcKwStamp(iso).slice(0, 10);
// One job row → the shape the report uses
function qcJobLine(j) {
  return { id: j.id, tailor: String(j.tailor || '').trim() || '(no tailor)', orderNo: String(j.order_no || '').trim(), sku: String(j.sku || '').trim(), qty: Math.max(1, Number(j.qty) || 1),
    garmentType: j.garment_type || '', model: j.model || '', status: j.status, startAt: j.start_at || null, endAt: j.end_at || null,
    approvedAt: j.approved_at || null, approvedBy: j.approved_by || '', reworkAt: j.rework_at || null, reason: j.reject_reason || '', rejectedBy: j.rejected_by || '', fabricIssueType: j.fabric_issue_type || '' };
}
// Cohort → counts (pieces = sum of qty, lines = rows) overall, by tailor and by reject reason. Samples are left out.
function qcBucketJobs(rows) {
  const cnt = () => ({ pieces: 0, lines: 0 });
  const add = (c, l) => { c.pieces += l.qty; c.lines += 1; };
  const out = { pushed: cnt(), passed: cnt(), rejected: cnt(), waiting: cnt(), samplesSkipped: 0, byTailor: {}, reasons: {}, passedList: [], rejectedList: [], waitingList: [] };
  (rows || []).forEach(j => {
    if (qcIsSample(j)) { out.samplesSkipped++; return; }
    if (['pending', 'approved', 'rework'].indexOf(j.status) === -1) return;
    const l = qcJobLine(j);
    const t = out.byTailor[l.tailor] || (out.byTailor[l.tailor] = { tailor: l.tailor, pushed: cnt(), passed: cnt(), rejected: cnt(), waiting: cnt() });
    add(out.pushed, l); add(t.pushed, l);
    if (l.status === 'approved') { add(out.passed, l); add(t.passed, l); out.passedList.push(l); }
    else if (l.status === 'rework') { add(out.rejected, l); add(t.rejected, l); out.rejectedList.push(l); const k = l.reason || '(no reason)'; add(out.reasons[k] || (out.reasons[k] = { reason: k, pieces: 0, lines: 0 }), l); }
    else { add(out.waiting, l); add(t.waiting, l); out.waitingList.push(l); }
  });
  out.byTailor = Object.values(out.byTailor).sort((a, b) => b.pushed.pieces - a.pushed.pieces || a.tailor.localeCompare(b.tailor));
  out.reasons = Object.values(out.reasons).sort((a, b) => b.pieces - a.pieces || a.reason.localeCompare(b.reason));
  return out;
}
// Match one passed line against what the shop knows about its order.
//   shop = { store, items:[{sku, qty, left}], fulfilledBySku:{SKU: iso} } | null (order not found) | { error }
function qcMatchFulfilment(line, shop) {
  if (shop && shop.error) return { state: 'check_failed', label: 'could not check', store: shop.store || '', fulfilledAt: null, note: String(shop.error).slice(0, 160) };
  if (!shop) return { state: 'not_found', label: 'could not check', store: '', fulfilledAt: null, note: 'order not found in the shop' };
  const want = qcNormSku(line.sku);
  const items = (shop.items || []).filter(i => qcNormSku(i.sku) === want);
  if (!items.length) return { state: 'not_found', label: 'could not check', store: shop.store || '', fulfilledAt: null, note: 'SKU not on the shop order' };
  const qty = items.reduce((a, i) => a + (Number(i.qty) || 0), 0), left = items.reduce((a, i) => a + (Number(i.left) || 0), 0);
  const at = (shop.fulfilledBySku && shop.fulfilledBySku[want]) || null;
  if (qty > 0 && left <= 0) return { state: 'fulfilled', label: 'fulfilled', store: shop.store || '', fulfilledAt: at, note: '' };
  if (left >= qty) return { state: 'not_fulfilled', label: 'not fulfilled', store: shop.store || '', fulfilledAt: null, note: '' };
  return { state: 'partial', label: 'partly fulfilled', store: shop.store || '', fulfilledAt: at, note: (qty - left) + ' of ' + qty + ' fulfilled' };
}
// Looks every unique order number up once (lookup(orderNo) → shop shape above, may throw), a few at a time, then
// stamps each passed line. A failed or missing lookup never counts as "not fulfilled" — it lands in "could not check".
async function qcFulfilmentCheck(passedList, lookup, concurrency) {
  const nos = [...new Set(passedList.map(l => l.orderNo).filter(Boolean))], found = {};
  let i = 0;
  const worker = async () => { while (i < nos.length) { const no = nos[i++]; try { found[no] = await lookup(no); } catch (e) { found[no] = { error: e && e.message ? e.message : String(e) }; } } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency || 3, nos.length || 1)) }, worker));
  const counts = { fulfilled: { pieces: 0, lines: 0 }, partial: { pieces: 0, lines: 0 }, not_fulfilled: { pieces: 0, lines: 0 }, could_not_check: { pieces: 0, lines: 0 } };
  passedList.forEach(l => {
    const m = l.orderNo ? qcMatchFulfilment(l, found[l.orderNo]) : qcMatchFulfilment(l, null);
    l.ful = m;
    const k = (m.state === 'not_found' || m.state === 'check_failed') ? 'could_not_check' : m.state;
    counts[k].pieces += l.qty; counts[k].lines += 1;
  });
  return { counts, ordersChecked: nos.length };
}
// Build the shop shape from a raw Shopify GraphQL order node (the separate fulfilment query in qcShopLookup).
function qcShopFromGql(node, storeName) {
  const items = ((node.lineItems && node.lineItems.edges) || []).map(e => e.node).map(li => ({ sku: li.sku || '', qty: li.currentQuantity != null ? li.currentQuantity : (li.quantity || 0), left: li.unfulfilledQuantity || 0 })).filter(i => i.qty > 0);
  const fulfilledBySku = {};
  (node.fulfillments || []).forEach(f => {
    if (/CANCELLED|ERROR|FAILURE/i.test(f.status || '')) return;
    ((f.fulfillmentLineItems && f.fulfillmentLineItems.edges) || []).forEach(e => {
      const sku = qcNormSku(e.node && e.node.lineItem && e.node.lineItem.sku); if (!sku) return;
      if (!fulfilledBySku[sku] || Date.parse(f.createdAt) > Date.parse(fulfilledBySku[sku])) fulfilledBySku[sku] = f.createdAt;
    });
  });
  return { store: storeName || '', items, fulfilledBySku };
}
// Summary cards (pieces + lines)
function qcSummary(reportDate, bucket, ful, activeList, builtAt) {
  const c = (ful && ful.counts) || { fulfilled: { pieces: 0, lines: 0 }, partial: { pieces: 0, lines: 0 }, not_fulfilled: { pieces: 0, lines: 0 }, could_not_check: { pieces: 0, lines: 0 } };
  return { reportDate, builtAt: builtAt || new Date().toISOString(), pushed: bucket.pushed, passed: bucket.passed, rejected: bucket.rejected, waiting: bucket.waiting,
    fulfilled: c.fulfilled, partial: c.partial, notFulfilled: c.not_fulfilled, couldNotCheck: c.could_not_check, ordersChecked: (ful && ful.ordersChecked) || 0,
    withTailor: { pieces: (activeList || []).reduce((a, l) => a + l.qty, 0), lines: (activeList || []).length }, tailors: bucket.byTailor.length, samplesSkipped: bucket.samplesSkipped };
}
const qcPl = c => (c ? c.pieces : 0) + ' pc' + (c && c.lines !== undefined ? ' / ' + c.lines + ' line' + (c.lines === 1 ? '' : 's') : '');
// The HTML email body: inline CSS only, summary cards first, then compact tables. Every value is escaped.
function qcReportHtml(d) {
  const s = d.summary, e = qcEsc;
  const th = 'style="text-align:left;padding:6px 8px;border-bottom:2px solid #ddd;font-size:12px;color:#555;white-space:nowrap"';
  const td = 'style="padding:6px 8px;border-bottom:1px solid #eee;font-size:13px;vertical-align:top"';
  const tdn = 'style="padding:6px 8px;border-bottom:1px solid #eee;font-size:13px;text-align:right;white-space:nowrap"';
  const card = (label, c, color, sub) => '<td style="padding:4px"><div style="background:' + color + ';border-radius:10px;padding:12px 14px;min-width:96px"><div style="font-size:11px;color:#555;text-transform:uppercase;letter-spacing:.04em">' + e(label) + '</div><div style="font-size:26px;font-weight:700;line-height:1.1;margin-top:4px">' + c.pieces + '<span style="font-size:12px;font-weight:400;color:#666"> pc</span></div><div style="font-size:12px;color:#666">' + c.lines + ' line' + (c.lines === 1 ? '' : 's') + (sub ? ' · ' + e(sub) : '') + '</div></div></td>';
  const table = (heads, rows, empty) => rows.length ? '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:860px"><tr>' + heads.map(h => '<th ' + th + '>' + e(h) + '</th>').join('') + '</tr>' + rows.join('') + '</table>' : '<div style="font-size:13px;color:#777;padding:4px 0 8px">' + e(empty) + '</div>';
  const h2 = t => '<h2 style="font-size:15px;margin:22px 0 8px;color:#222">' + e(t) + '</h2>';
  const fulCell = f => { if (!f) return '<td ' + td + '>—</td><td ' + td + '>—</td>'; const col = f.state === 'fulfilled' ? '#1b7f3b' : f.state === 'partial' ? '#b36b00' : f.state === 'not_fulfilled' ? '#b3261e' : '#777';
    return '<td ' + td + '><span style="color:' + col + ';font-weight:600">' + e(f.label) + '</span>' + (f.note ? '<div style="font-size:11px;color:#777">' + e(f.note) + '</div>' : '') + '</td><td ' + td + '>' + e(f.store || '—') + (f.fulfilledAt ? '<div style="font-size:11px;color:#777">' + e(qcKwStamp(f.fulfilledAt)) + '</div>' : '') + '</td>'; };
  let html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + e(d.subject) + '</title></head>' +
    '<body style="margin:0;padding:16px;background:#f6f6f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#222"><div style="max-width:900px;margin:0 auto;background:#fff;border-radius:12px;padding:20px 22px">' +
    '<h1 style="font-size:19px;margin:0 0 2px">Daily QC report — ' + e(s.reportDate) + '</h1>' +
    '<div style="font-size:12px;color:#777;margin-bottom:14px">Pieces the tailors pushed to QC on ' + e(s.reportDate) + ' (Kuwait day) · QC and shop status as of ' + e(qcKwStamp(s.builtAt)) + ' Kuwait' + (s.samplesSkipped ? ' · ' + s.samplesSkipped + ' sample job' + (s.samplesSkipped === 1 ? '' : 's') + ' left out' : '') + '</div>' +
    '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>' + card('Pushed to QC', s.pushed, '#eef2ff') + card('Passed QC', s.passed, '#e7f6ec') + card('QC rejected', s.rejected, '#fdebe9') + card('Waiting in QC', s.waiting, '#fff4e0') + card('Fulfilled in shop', s.fulfilled, '#e3f4ea', 'of passed') + '</tr></table>' +
    '<div style="font-size:12px;color:#555;margin:6px 4px 0">Of the passed pieces: <b>' + s.fulfilled.pieces + '</b> fulfilled · <b>' + s.partial.pieces + '</b> partly · <b>' + s.notFulfilled.pieces + '</b> not fulfilled yet · <b>' + s.couldNotCheck.pieces + '</b> could not be checked (' + s.ordersChecked + ' shop order' + (s.ordersChecked === 1 ? '' : 's') + ' looked up).</div>';
  html += h2('By tailor') + table(['Tailor', 'Pushed', 'Passed', 'Rejected', 'Waiting'], d.byTailor.map(t => '<tr><td ' + td + '>' + e(t.tailor) + '</td><td ' + tdn + '>' + e(qcPl(t.pushed)) + '</td><td ' + tdn + '>' + e(qcPl(t.passed)) + '</td><td ' + tdn + '>' + e(qcPl(t.rejected)) + '</td><td ' + tdn + '>' + e(qcPl(t.waiting)) + '</td></tr>'), 'Nothing was pushed to QC that day.');
  html += h2('Passed QC — shop fulfilment') + table(['Order', 'SKU', 'Tailor', 'Qty', 'Approved', 'Shop status', 'Store / date'], d.passedList.map(l => '<tr><td ' + td + '>' + e(l.orderNo) + '</td><td ' + td + '>' + e(l.sku) + '</td><td ' + td + '>' + e(l.tailor) + '</td><td ' + tdn + '>' + l.qty + '</td><td ' + td + '>' + e(qcKwStamp(l.approvedAt)) + (l.approvedBy ? '<div style="font-size:11px;color:#777">by ' + e(l.approvedBy) + '</div>' : '') + '</td>' + fulCell(l.ful) + '</tr>'), 'No piece from that day has passed QC yet.');
  html += h2('QC rejected') + (d.reasons.length ? '<div style="font-size:12px;color:#555;margin-bottom:6px">' + d.reasons.map(r => e(r.reason) + ': <b>' + r.pieces + '</b>').join(' · ') + '</div>' : '') + table(['Order', 'SKU', 'Tailor', 'Qty', 'Reason', 'Rejected'], d.rejectedList.map(l => '<tr><td ' + td + '>' + e(l.orderNo) + '</td><td ' + td + '>' + e(l.sku) + '</td><td ' + td + '>' + e(l.tailor) + '</td><td ' + tdn + '>' + l.qty + '</td><td ' + td + '>' + e(l.reason || '—') + (l.fabricIssueType ? '<div style="font-size:11px;color:#777">' + e(l.fabricIssueType) + '</div>' : '') + '</td><td ' + td + '>' + e(qcKwStamp(l.reworkAt)) + (l.rejectedBy ? '<div style="font-size:11px;color:#777">by ' + e(l.rejectedBy) + '</div>' : '') + '</td></tr>'), 'No rejections.');
  html += h2('Still waiting in QC') + table(['Order', 'SKU', 'Tailor', 'Qty', 'Pushed to QC'], d.waitingList.map(l => '<tr><td ' + td + '>' + e(l.orderNo) + '</td><td ' + td + '>' + e(l.sku) + '</td><td ' + td + '>' + e(l.tailor) + '</td><td ' + tdn + '>' + l.qty + '</td><td ' + td + '>' + e(qcKwStamp(l.endAt)) + '</td></tr>'), 'Nothing from that day is waiting in QC.');
  html += h2('With tailors now, not yet pushed to QC') + '<div style="font-size:12px;color:#777;margin-bottom:6px">Snapshot at ' + e(qcKwStamp(s.builtAt)) + ' Kuwait — ' + e(qcPl(s.withTailor)) + '</div>' + table(['Tailor', 'Order', 'SKU', 'Qty', 'Started'], d.activeList.map(l => '<tr><td ' + td + '>' + e(l.tailor) + '</td><td ' + td + '>' + e(l.orderNo) + '</td><td ' + td + '>' + e(l.sku) + '</td><td ' + tdn + '>' + l.qty + '</td><td ' + td + '>' + e(qcKwStamp(l.startAt)) + '</td></tr>'), 'No job is open with a tailor right now.');
  html += '<div style="font-size:11px;color:#999;margin-top:22px">Production Tracker · automatic daily QC report. Shop fulfilment is checked at the moment the report is built; a piece fulfilled later shows in a later report.</div></div></body></html>';
  return html;
}
// Plain-text alternative (for mail clients that do not show HTML)
function qcReportText(d) {
  const s = d.summary, L = [];
  L.push(d.subject, '', 'Pieces pushed to QC on ' + s.reportDate + ' (Kuwait day). Status as of ' + qcKwStamp(s.builtAt) + ' Kuwait.', '');
  L.push('Pushed to QC:     ' + qcPl(s.pushed)); L.push('Passed QC:        ' + qcPl(s.passed)); L.push('QC rejected:      ' + qcPl(s.rejected)); L.push('Waiting in QC:    ' + qcPl(s.waiting));
  L.push('Fulfilled (shop): ' + qcPl(s.fulfilled) + '  (partly ' + s.partial.pieces + ', not yet ' + s.notFulfilled.pieces + ', could not check ' + s.couldNotCheck.pieces + ')', '');
  L.push('BY TAILOR'); d.byTailor.forEach(t => L.push('  ' + t.tailor + ': pushed ' + t.pushed.pieces + ', passed ' + t.passed.pieces + ', rejected ' + t.rejected.pieces + ', waiting ' + t.waiting.pieces)); if (!d.byTailor.length) L.push('  (none)'); L.push('');
  L.push('PASSED QC — SHOP FULFILMENT'); d.passedList.forEach(l => L.push('  ' + l.orderNo + ' ' + l.sku + ' x' + l.qty + ' (' + l.tailor + ') — ' + (l.ful ? l.ful.label + (l.ful.store ? ', ' + l.ful.store : '') + (l.ful.fulfilledAt ? ', ' + qcKwStamp(l.ful.fulfilledAt) : '') + (l.ful.note ? ' [' + l.ful.note + ']' : '') : '—'))); if (!d.passedList.length) L.push('  (none)'); L.push('');
  L.push('QC REJECTED'); d.rejectedList.forEach(l => L.push('  ' + l.orderNo + ' ' + l.sku + ' x' + l.qty + ' (' + l.tailor + ') — ' + (l.reason || '—') + (l.fabricIssueType ? ' / ' + l.fabricIssueType : '') + (l.rejectedBy ? ' by ' + l.rejectedBy : ''))); if (!d.rejectedList.length) L.push('  (none)'); L.push('');
  L.push('STILL WAITING IN QC'); d.waitingList.forEach(l => L.push('  ' + l.orderNo + ' ' + l.sku + ' x' + l.qty + ' (' + l.tailor + ') — pushed ' + qcKwStamp(l.endAt))); if (!d.waitingList.length) L.push('  (none)'); L.push('');
  L.push('WITH TAILORS NOW, NOT YET PUSHED TO QC (' + qcPl(s.withTailor) + ')'); d.activeList.forEach(l => L.push('  ' + l.tailor + ': ' + l.orderNo + ' ' + l.sku + ' x' + l.qty + ' — started ' + qcKwStamp(l.startAt))); if (!d.activeList.length) L.push('  (none)');
  return L.join('\n');
}
// ---- Gmail draft: RFC 822 message, base64url, and the adapter (fetch is injected so tests can fake it) ----
const qcB64Url = s => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const qcB64Lines = s => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
const qcHdrWord = s => /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
const qcHdrSafe = s => String(s || '').replace(/[\r\n]+/g, ' ').trim();
function qcMimeMessage(m) {
  const b = 'qcr_' + crypto.randomBytes(8).toString('hex');
  const head = [];
  if (m.from) head.push('From: ' + qcHdrSafe(m.from));
  head.push('To: ' + qcHdrSafe(m.to), 'Subject: ' + qcHdrWord(qcHdrSafe(m.subject)), 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="' + b + '"');
  return head.join('\r\n') + '\r\n\r\n' +
    '--' + b + '\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + qcB64Lines(m.text || '') + '\r\n' +
    '--' + b + '\r\nContent-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + qcB64Lines(m.html || '') + '\r\n' +
    '--' + b + '--\r\n';
}
// env = { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_FROM }; fetchFn = global fetch (or a test double).
// Secrets never leave this closure: nothing here logs, returns or throws the client secret, refresh token or access token.
function qcGmailAdapter(env, fetchFn, nowFn) {
  const e = env || {}, now = nowFn || (() => Date.now());
  const cid = String(e.GMAIL_CLIENT_ID || '').trim(), sec = String(e.GMAIL_CLIENT_SECRET || '').trim(), rt = String(e.GMAIL_REFRESH_TOKEN || '').trim(), from = String(e.GMAIL_FROM || '').trim();
  const configured = !!(cid && sec && rt);
  let cache = { token: '', exp: 0 };
  const NOT_CONFIGURED = 'Gmail is not connected yet — add GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN on Render (see the setup steps in the Automation #10 report).';
  async function token() {
    if (cache.token && now() < cache.exp - 60000) return cache.token;
    let r, j;
    try {
      r = await fetchFn('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: cid, client_secret: sec, refresh_token: rt, grant_type: 'refresh_token' }).toString() });
    } catch (x) { throw new Error('Could not reach Google to connect Gmail (' + (x && x.message ? x.message : x) + ').'); }
    const t = await r.text(); try { j = JSON.parse(t); } catch (x) { j = {}; }
    if (!r.ok || !j.access_token) throw new Error('Gmail refused the connection (' + (j.error || 'HTTP ' + r.status) + (j.error_description ? ': ' + String(j.error_description).slice(0, 120) : '') + ') — the refresh token may be revoked or expired; connect Gmail again on Render.');
    cache = { token: j.access_token, exp: now() + (Number(j.expires_in) || 3600) * 1000 };
    return cache.token;
  }
  async function createDraft(msg) {
    if (!configured) throw new Error(NOT_CONFIGURED);
    if (!qcValidEmail(msg.to)) throw new Error('The draft email address is missing or not valid — set it in Atelier Settings → Daily QC Report.');
    const raw = qcB64Url(qcMimeMessage({ to: msg.to, from: msg.from || from, subject: msg.subject, text: msg.text, html: msg.html }));
    const tok = await token();
    let r, j;
    try { r = await fetchFn('https://gmail.googleapis.com/gmail/v1/users/me/drafts', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: { raw } }) }); }
    catch (x) { throw new Error('Could not reach the Gmail API (' + (x && x.message ? x.message : x) + ').'); }
    const t = await r.text(); try { j = JSON.parse(t); } catch (x) { j = {}; }
    if (r.status === 401) { cache = { token: '', exp: 0 }; }
    if (!r.ok || !j.id) throw new Error('Gmail API error (HTTP ' + r.status + '): ' + String((j.error && j.error.message) || (j.error && j.error.status) || 'no draft id returned').slice(0, 200));
    return { id: String(j.id), messageId: String((j.message && j.message.id) || ''), threadId: String((j.message && j.message.threadId) || '') };
  }
  return { configured, from, createDraft, _resetToken: () => { cache = { token: '', exp: 0 }; } };
}
// Settings validation for qcReportSetSettings — returns { patch } or { error }
function qcSettingsPatch(params, cur) {
  const p = {}, c = cur || {};
  if (params.enabled !== undefined) p.enabled = params.enabled === true || params.enabled === 'true' || params.enabled === 1 || params.enabled === '1';
  if (params.draftEmail !== undefined) { const v = String(params.draftEmail || '').trim(); if (v && !qcValidEmail(v)) return { error: 'That email address does not look right (example: name@company.com).' }; p.draft_email = v; }
  if (params.runTime !== undefined) { const v = String(params.runTime || '').trim(); if (!qcValidTime(v)) return { error: 'Run time must be HH:MM in 24-hour Kuwait time, e.g. 09:15.' }; p.run_time = v; }
  const enabled = p.enabled !== undefined ? p.enabled : !!c.enabled, email = p.draft_email !== undefined ? p.draft_email : (c.draft_email || '');
  if (enabled && !email) return { error: 'Enter the email address the draft should be addressed to before switching the daily report on.' };
  return { patch: p };
}
// ---- end Release 116 pure helpers ----

// ---- Release 116: storage (Supabase) — degrades to "setupNeeded" until the two tables exist ----
const QC_SETTINGS_DEFAULT = { id: 1, enabled: false, draft_email: '', run_time: QC_DEFAULT_RUN_TIME, updated_at: null, updated_by: null };
const qcTableMissing = e => /PGRST205|42P01|Could not find the table|relation .* does not exist|does not exist/i.test(String((e && e.message) || e || ''));
const QC_SETUP_MSG = 'The report tables are not created yet — run automations/automation10-tests/qc-report-tables.sql in Supabase (SQL editor) once.';
let qcSetupCheckedAt = 0, qcSetupMissing = false;
async function qcSettingsGet() {
  try {
    const rows = await sbFetch('GET', 'qc_report_settings?id=eq.1&select=*&limit=1');
    qcSetupMissing = false; qcSetupCheckedAt = Date.now();
    return { settings: Object.assign({}, QC_SETTINGS_DEFAULT, (rows && rows[0]) || {}), setupNeeded: false };
  } catch (e) {
    if (qcTableMissing(e)) { qcSetupMissing = true; qcSetupCheckedAt = Date.now(); return { settings: Object.assign({}, QC_SETTINGS_DEFAULT), setupNeeded: true, error: QC_SETUP_MSG }; }
    throw e;
  }
}
async function qcSettingsSave(patch, who) {
  const row = Object.assign({ id: 1 }, patch, { updated_at: new Date().toISOString(), updated_by: who || null });
  try { await sbFetch('POST', 'qc_report_settings', row, { Prefer: 'resolution=merge-duplicates,return=minimal' }); }
  catch (e) { if (qcTableMissing(e)) throw new Error(QC_SETUP_MSG); throw e; }
}
async function qcRunsRecent(limit) {
  try { return (await sbFetch('GET', 'qc_report_runs?select=id,report_date,status,draft_id,summary,error,started_at,finished_at,manual&order=started_at.desc&limit=' + (limit || 5))) || []; }
  catch (e) { if (qcTableMissing(e)) return []; throw e; }
}
async function qcRunsForDate(reportDate) {
  try { return (await sbFetch('GET', 'qc_report_runs?report_date=eq.' + encodeURIComponent(reportDate) + '&select=id,report_date,status,draft_id,manual,started_at,finished_at,error&order=started_at.desc&limit=20')) || []; }
  catch (e) { if (qcTableMissing(e)) return []; throw e; }
}
// Inserts the "running" row. For a scheduled run the unique index (report_date where manual=false) makes a second claim
// for the same day fail with 409 → null, so two server instances / ticks can never create two scheduled drafts.
async function qcRunClaim(reportDate, manual) {
  try { return await sbInsertOne('qc_report_runs', { report_date: reportDate, status: 'running', manual: !!manual, started_at: new Date().toISOString() }); }
  catch (e) { if (/\(409\)|23505|duplicate key/i.test(String(e && e.message))) return null; if (qcTableMissing(e)) throw new Error(QC_SETUP_MSG); throw e; }
}
async function qcRunFinish(id, patch) { if (!id) return; try { await sbUpdate('qc_report_runs', id, Object.assign({ finished_at: new Date().toISOString() }, patch)); } catch (e) { console.error('qc_report_runs update failed:', e.message); } }
const qcRunSlim = r => r ? { id: r.id, reportDate: r.report_date, status: r.status, draftId: r.draft_id || '', error: r.error || '', startedAt: r.started_at, finishedAt: r.finished_at, manual: !!r.manual, summary: r.summary || null } : null;

// ---- Release 116: shop lookup for the fulfilment column (separate GraphQL query; SHOP_ORDER_FIELDS is untouched) ----
const QC_SHOP_FUL_FIELDS = `id name displayFulfillmentStatus
  lineItems(first: 50) { edges { node { sku quantity currentQuantity unfulfilledQuantity } } }
  fulfillments(first: 20) { status createdAt fulfillmentLineItems(first: 50) { edges { node { quantity lineItem { sku } } } } }`;
async function qcShopLookup(orderNo) {
  const clean = String(orderNo || '').trim().replace(/^#/, '');
  if (!clean) return null;
  let lastErr = null;
  for (const st of SHOP_STORES) {
    if (isDsh(st)) continue;
    try {
      const d = await shopGQL(st, `query($q: String!) { orders(first: 1, query: $q) { edges { node { ${QC_SHOP_FUL_FIELDS} } } } }`, { q: `name:${clean} OR name:#${clean}` });
      const e = d.orders.edges[0]; if (e) return qcShopFromGql(e.node, st.name);
    } catch (e) { lastErr = e; }
  }
  for (const st of SHOP_STORES) {   // Dousideh: cached order list, no per-line fulfilment date
    if (!isDsh(st)) continue;
    try { const o = (await shopOrders(st)).find(x => String(x.no) === clean); if (o) return { store: st.name, items: (o.items || []).map(i => ({ sku: i.sku, qty: i.qty, left: i.left })), fulfilledBySku: {} }; }
    catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return null;
}

// ---- Release 116: the report itself ----
async function qcLoadCohort(reportDate) {
  const w = qcDayWindow(reportDate), all = []; let offset = 0;
  while (true) {
    const page = (await sbFetch('GET', `atelier_jobs?end_at=gte.${encodeURIComponent(w.fromIso)}&end_at=lt.${encodeURIComponent(w.toIso)}&status=in.(pending,approved,rework)` +
      `&select=id,tailor,order_no,sku,qty,model,garment_type,status,start_at,end_at,approved_at,approved_by,rework_at,reject_reason,rejected_by,fabric_issue_type&order=end_at.asc&limit=1000&offset=${offset}`)) || [];
    all.push(...page); if (page.length < 1000) break; offset += 1000;
  }
  return all;
}
async function qcLoadActive() {
  const rows = (await sbFetch('GET', 'atelier_jobs?status=eq.active&select=id,tailor,order_no,sku,qty,garment_type,model,status,start_at&order=start_at.asc&limit=1000')) || [];
  return rows.filter(j => !isSampleJob(j)).map(qcJobLine);
}
// buildQcReport(reportDate, opts) → { reportDate, subject, summary, byTailor, reasons, passedList, rejectedList, waitingList, activeList, html, text }
async function buildQcReport(reportDate, opts) {
  const o = opts || {};
  const date = qcIsDate(reportDate) ? reportDate : qcPrevDay(qcKwNow().date);
  const [rows, activeList] = await Promise.all([qcLoadCohort(date), qcLoadActive()]);
  const bucket = qcBucketJobs(rows);
  const ful = await qcFulfilmentCheck(bucket.passedList, SHOP_STORES.length ? qcShopLookup : async () => { throw new Error('no shop configured'); }, 3);
  const summary = qcSummary(date, bucket, ful, activeList, new Date().toISOString());
  const d = { reportDate: date, subject: qcSubject(date, !!o.recreated), summary, byTailor: bucket.byTailor, reasons: bucket.reasons, passedList: bucket.passedList, rejectedList: bucket.rejectedList, waitingList: bucket.waitingList, activeList };
  d.html = qcReportHtml(d); d.text = qcReportText(d);
  return d;
}
const qcGmail = qcGmailAdapter(process.env, (...a) => fetch(...a));

// One attempt: claim the run row, build, create the draft, record the outcome. Returns the finished run row shape.
async function qcRunOnce(reportDate, manual, who, recreated) {
  const run = await qcRunClaim(reportDate, manual);
  if (!run) return { claimed: false, reportDate };
  try {
    const { settings } = await qcSettingsGet();
    if (!qcGmail.configured) throw new Error('Gmail is not connected yet — add GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN on Render.');
    if (!qcValidEmail(settings.draft_email)) throw new Error('No draft email address is set — enter one in Atelier Settings → Daily QC Report.');
    const rep = await buildQcReport(reportDate, { recreated });
    const draft = await qcGmail.createDraft({ to: settings.draft_email, subject: rep.subject, text: rep.text, html: rep.html });
    const summary = Object.assign({}, rep.summary, { to: settings.draft_email, subject: rep.subject });
    await qcRunFinish(run.id, { status: 'done', draft_id: draft.id, summary, error: null });
    console.log('QC report ' + reportDate + (manual ? ' (manual by ' + (who || '?') + ')' : ' (scheduled)') + ': draft ' + draft.id + ' saved for ' + settings.draft_email);
    return { claimed: true, reportDate, status: 'done', draftId: draft.id, summary };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 500);
    await qcRunFinish(run.id, { status: 'failed', error: msg });
    console.error('QC report ' + reportDate + ' failed: ' + msg);
    return { claimed: true, reportDate, status: 'failed', error: msg };
  }
}
// Minute tick: run once a day at the configured Kuwait time (never twice for the same report date).
let qcTickBusy = false;
async function qcReportTick(nowMs) {
  if (qcTickBusy) return null;
  qcTickBusy = true;
  try {
    if (qcSetupMissing && Date.now() - qcSetupCheckedAt < 10 * 60000) return { why: 'setup needed' };   // do not hammer a missing table every minute
    const { settings, setupNeeded } = await qcSettingsGet();
    if (setupNeeded) return { why: 'setup needed' };
    const pre = qcTickDecision(settings, nowMs, []);
    if (!pre.run) return pre;
    const runs = await qcRunsForDate(pre.reportDate);
    const dec = qcTickDecision(settings, nowMs, runs.filter(r => !r.manual).map(r => r.report_date));
    if (!dec.run) return dec;
    return Object.assign({ why: 'ran' }, await qcRunOnce(dec.reportDate, false, 'scheduler', false));
  } catch (e) { console.error('QC report tick:', e.message); return { why: 'error', error: e.message }; }
  finally { qcTickBusy = false; }
}
const _qcTick = setInterval(() => { qcReportTick(); }, 60 * 1000);
if (_qcTick.unref) _qcTick.unref();

// ---- Release 116: admin actions ----
async function doQcReportGetSettings() {
  const { settings, setupNeeded } = await qcSettingsGet();
  const runs = setupNeeded ? [] : await qcRunsRecent(8);
  const kw = qcKwNow();
  return { success: true, setupNeeded, setupMessage: setupNeeded ? QC_SETUP_MSG : '', gmailConfigured: qcGmail.configured, timezone: 'Asia/Kuwait', nowKuwait: kw.date + ' ' + kw.hhmm, nextReportDate: qcPrevDay(kw.date),
    settings: { enabled: !!settings.enabled, draftEmail: settings.draft_email || '', runTime: settings.run_time || QC_DEFAULT_RUN_TIME, updatedAt: settings.updated_at || null, updatedBy: settings.updated_by || '' },
    lastRun: qcRunSlim(runs[0]), lastScheduled: qcRunSlim(runs.find(r => !r.manual)), runs: runs.map(qcRunSlim) };
}
async function doQcReportSetSettings(params) {
  const { settings, setupNeeded } = await qcSettingsGet();
  if (setupNeeded) return { success: false, setupNeeded: true, error: QC_SETUP_MSG };
  const v = qcSettingsPatch(params, settings);
  if (v.error) return { success: false, error: v.error };
  await qcSettingsSave(v.patch, (params.authenticatedName || params.role || '').toString());
  return doQcReportGetSettings();
}
async function doQcReportPreview(params) {
  const date = qcIsDate(params.date) ? params.date : qcPrevDay(qcKwNow().date);
  const rep = await buildQcReport(date, {});
  return { success: true, reportDate: date, subject: rep.subject, summary: rep.summary, html: rep.html, text: rep.text, gmailConfigured: qcGmail.configured };
}
async function doQcReportRunNow(params) {
  const { setupNeeded } = await qcSettingsGet();
  if (setupNeeded) return { success: false, setupNeeded: true, error: QC_SETUP_MSG };
  const date = qcIsDate(params.date) ? params.date : qcPrevDay(qcKwNow().date);
  if (date > qcKwNow().date) return { success: false, error: 'That date is in the future.' };
  const force = params.force === true || params.force === 'true';
  const existing = (await qcRunsForDate(date)).filter(r => r.status === 'done' && r.draft_id);
  if (existing.length && !force) return { success: false, needsForce: true, reportDate: date, error: 'A draft for ' + date + ' was already created (' + (existing[0].manual ? 'manually' : 'by the daily run') + ' at ' + qcKwStamp(existing[0].finished_at || existing[0].started_at) + ' Kuwait). Create another one?' };
  const r = await qcRunOnce(date, true, (params.authenticatedName || params.role || '').toString(), !!existing.length);
  if (r.status === 'failed') return { success: false, reportDate: date, error: r.error };
  return { success: true, reportDate: date, draftId: r.draftId, summary: r.summary, recreated: !!existing.length };
}
// ---- end Release 116 ----

// ============================================================
// Release 131 (Automation #35, approved by Zeeshan 2026-12-28): QC stock sync → Shopify location "Aeon Abaya (Factory)".
// Shopify: order placed → committed +1 / available −1 (on hand unchanged); fulfilment → on hand −1. Factory on hand was pre-loaded
// with the open orders (committed), so for orders placed AFTER that pre-load the finished piece must be ADDED when QC passes it and
// taken off again if it goes back to rework — then fulfilment lands at 0 and nothing goes negative. Inventory adjustments ONLY:
// orders, lines, fulfilments and sales data are never written.
//   * The stock follows the order line's QC state: line Done (QC passed / ready, not a data cleanup) = 1 piece in the Factory,
//     anything else = 0. Every path that changes that state calls qcStockHook(orderRowId, ctx) — ONE central function — which
//     compares the line's wanted state with the ledger and queues at most one +1 / −1. Loops cancel out (+1 −1 +1 = net +1).
//   * Ledger = Supabase table qc_stock_movements (SQL in automation-35-report.md). Keys: <QC job id>:pass:<n> / <QC job id>:rework:<n>
//     (unique), plus a unique (line_ref, line_seq) slot per state change, so a double tap / refresh / retry / second server
//     instance can never queue a second movement for the same change. The same key is sent to Shopify as @idempotent(key:).
//   * The QC action never waits for Shopify: the hook only writes the ledger (fire-and-forget, serialised per line); a worker
//     (startup + every minute + right after a queue) does the Shopify calls with backoff and a capped number of attempts.
//   * Off unless switched on in Atelier Settings → "6 · 📦 Factory stock from QC" (app_config key qc_stock_sync) AND the ledger
//     table exists AND the Aeon Abaya store connection exists. While off, nothing is queued and QC works exactly as before.
//   Env (all optional): QC_STOCK_LOCATION_NAME (default "Aeon Abaya (Factory)"), QC_STOCK_STORE_NAME (default "Aeon Abaya"),
//   QC_STOCK_API_VERSION (default 2026-10 — @idempotent exists from 2026-01; the rest of the server keeps SHOPIFY_API_VERSION).
// ============================================================
// === R131 QC STOCK START
const QCS_LOCATION_NAME = String(process.env.QC_STOCK_LOCATION_NAME || 'Aeon Abaya (Factory)').trim();
const QCS_STORE_NAME = String(process.env.QC_STOCK_STORE_NAME || 'Aeon Abaya').trim();
const QCS_API_VERSION = String(process.env.QC_STOCK_API_VERSION || '2026-10').trim();
const QCS_TABLE = 'qc_stock_movements', QCS_CFG_KEY = 'qc_stock_sync';
const QCS_MAX_ATTEMPTS = 8;
const QCS_BACKOFF_MS = [30000, 120000, 600000, 1800000, 3600000, 7200000, 21600000];   // then failed (shown in the log, Retry button)
const QCS_EFFECTIVE = ['pending', 'done', 'failed'];   // statuses that count as "this piece is (being) moved"
const QCS_SETUP_MSG = 'Factory stock sync is OFF: the ledger table qc_stock_movements does not exist yet. Run the SQL from automation-35-report.md in Supabase (SQL editor) once, then switch it on.';
const QCS_DEFAULT = { enabled: false, ordersFrom: '', includeReadyMade: false, updatedAt: null, updatedBy: '' };
const QCS_STATUS_LABEL = { pending: 'queued', done: 'done', failed: 'FAILED', blocked: 'BLOCKED', excluded: 'excluded — not moved', skipped: 'skipped — nothing to move', cancelled: 'cancelled (switched off)' };

// ---- pure helpers (no network) ----
const qcsLineRef = rec => String(rec.id) + ':' + String(rec.order_no || '').trim() + ':' + String(rec.sku || '').trim();
const qcsIsSampleNo = no => String(no || '').startsWith(SAMPLE_PREFIX);
const qcsIsReadyMade = rec => /^Ready Made/i.test(String((rec && rec.fabric_status) || '')) || /^RM:/.test(String((rec && rec.fabric_source) || ''));
// wanted Factory pieces for this line: 1 while it is Done (QC passed / ready) and not closed by a data cleanup, else 0
function qcsDesired(rec, ctx) {
  if (ctx && (ctx.forceDesired === 0 || ctx.forceDesired === 1)) return ctx.forceDesired;
  return rec && rec.order_no && rec.is_done && !rec.cleanup_at ? 1 : 0;
}
// "2026-12-28T14:30" (Kuwait, from the settings card) or a full ISO time → ms, else NaN
function qcsParseFrom(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return Date.parse(s + ':00+03:00');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + 'T00:00:00+03:00');
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? Date.parse(s) : NaN;
}
// Decide what one hook call must do for one order line, from the line + its ledger rows. Never talks to Shopify.
//   → { action: 'none', why } | { action: 'insert', row }   (row.status 'pending' = a real movement, 'excluded' = logged only)
function qcsPlan(rec, rows, ctx, settings, jobId, nowIso) {
  ctx = ctx || {}; rows = rows || [];
  const desired = qcsDesired(rec, ctx);
  const seqRows = rows.filter(r => r.line_seq != null).sort((a, b) => a.line_seq - b.line_seq);
  const intent = seqRows.filter(r => QCS_EFFECTIVE.indexOf(r.status) !== -1).reduce((a, r) => a + (Number(r.delta) || 0), 0);
  if (desired === intent) return { action: 'none', why: desired ? 'already counted' : 'nothing to move' };
  if (intent < 0 || intent > 1) return { action: 'none', why: 'ledger shows ' + intent + ' for this piece — check it by hand' };
  const transition = desired > intent ? 'pass' : 'rework', delta = desired > intent ? 1 : -1;
  const last = seqRows[seqRows.length - 1];
  if (last && last.transition === transition && ['blocked', 'excluded', 'skipped'].indexOf(last.status) !== -1) return { action: 'none', why: 'already ' + last.status + ' — use Retry in the log' };
  const base = { line_ref: qcsLineRef(rec), order_row_id: rec.id != null ? rec.id : null, order_no: String(rec.order_no || ''), sku: String(rec.sku || ''),
    transition, delta, source: String(ctx.source || ''), actor: String(ctx.actor || ''), attempts: 0, flagged: false, created_at: nowIso, updated_at: nowIso };
  if (transition === 'pass') {
    const anchor = jobId ? String(jobId) : rec._noLine ? 'line-' + String(rec.order_no) + '-' + String(rec.sku) : 'row' + rec.id;
    const why = qcsIsSampleNo(rec.order_no) ? 'design sample — samples never move Factory stock'
      : rec._noLine ? 'QC job without a tracker order line — piece not linked, not moved'
      : (qcsIsReadyMade(rec) && !(settings && settings.includeReadyMade)) ? 'ready-made piece taken from existing stock — not new production (Atelier Settings → count ready-made is off)' : '';
    if (why) return { action: 'insert', row: Object.assign(base, { movement_key: anchor + ':pass:excluded', line_seq: null, job_id: jobId ? Number(jobId) || null : null, anchor, attempt: null, status: 'excluded', reason: why }) };
    const n = seqRows.filter(r => r.transition === 'pass').length + 1;
    return { action: 'insert', row: Object.assign(base, { movement_key: anchor + ':pass:' + n, line_seq: (last ? last.line_seq : 0) + 1, job_id: jobId ? Number(jobId) || null : null, anchor, attempt: n, status: 'pending', next_attempt_at: nowIso }) };
  }
  // reversal: keyed by the pass it undoes (same QC job id and number) — pass:2 is undone by rework:2
  const p = seqRows.filter(r => r.transition === 'pass' && QCS_EFFECTIVE.indexOf(r.status) !== -1).pop() || {};
  const anchor = p.anchor || 'row' + rec.id, n = p.attempt || 1;
  return { action: 'insert', row: Object.assign(base, { movement_key: anchor + ':rework:' + n, line_seq: (last ? last.line_seq : 0) + 1, job_id: p.job_id != null ? p.job_id : null, anchor, attempt: n, status: 'pending', next_attempt_at: nowIso }) };
}
// The Shopify order line(s) for this piece → variant / inventory item, or why not. Never guesses.
function qcsMatchLine(order, sku) {
  const want = qcNormSku(sku);
  const items = ((order.lineItems && order.lineItems.edges) || []).map(e => e.node).filter(li => qcNormSku(li.sku || (li.variant && li.variant.sku)) === want);
  if (!items.length) return { none: true };
  const vids = [...new Set(items.filter(li => li.variant && li.variant.id).map(li => li.variant.id))];
  const qty = items.reduce((a, li) => a + (li.currentQuantity != null ? Number(li.currentQuantity) : Number(li.quantity) || 0), 0);
  const left = items.reduce((a, li) => a + (Number(li.unfulfilledQuantity) || 0), 0);
  const out = { items, qty, left, lineItemId: items[0].id };
  if (vids.length > 1) return Object.assign(out, { ambiguous: 'SKU ' + sku + ' is on ' + vids.length + ' different variants in this order' });
  if (vids.length === 1) { const v = items.find(li => li.variant && li.variant.id === vids[0]).variant; return Object.assign(out, { variantId: v.id, inventoryItemId: v.inventoryItem && v.inventoryItem.id, via: 'order line variant' }); }
  return out;   // line has no variant (custom item / deleted variant) → catalogue fallback
}
// Fulfilled guard for a −1: only an order line with every piece still unfulfilled may be reversed.
function qcsFulfilGuard(m) {
  if (!(m.qty > 0)) return 'the Shopify order line was removed / refunded — check the Factory count by hand';
  if (m.left <= 0) return 'already fulfilled on Shopify — the piece left with the order, so the −1 was NOT made (flagged for Zeeshan)';
  if (m.left < m.qty) return (m.qty - m.left) + ' of ' + m.qty + ' already fulfilled — cannot tell which piece went back, −1 NOT made (flagged for Zeeshan)';
  return '';
}
function qcsAdjustVars(r, locationId) {
  return { idempotencyKey: r.movement_key, input: { reason: 'correction', name: 'available', referenceDocumentUri: 'gid://aeon/QCStock/' + r.movement_key,
    changes: [{ delta: Number(r.delta), inventoryItemId: r.inventory_item_id, locationId, changeFromQuantity: null }] } };
}
const QCS_ADJUST = `mutation qcStockAdjust($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup { id createdAt reason referenceDocumentUri changes { name delta } }
    userErrors { field message }
  }
}`;
const QCS_ORDER_Q = `query($q: String!) { orders(first: 5, query: $q) { edges { node { id name createdAt cancelledAt
  lineItems(first: 100) { edges { node { id sku quantity currentQuantity unfulfilledQuantity variant { id sku inventoryItem { id } } } } }
  fulfillmentOrders(first: 20) { edges { node { status assignedLocation { name location { id } } lineItems(first: 100) { edges { node { lineItem { id } } } } } } } } } } }`;
// Which locations Shopify assigned this piece's order line to (its fulfillment orders) → { ids, names }
function qcsAssigned(order, m) {
  const want = new Set((m.items || []).map(li => li.id)), ids = new Set(), names = new Set();
  ((order.fulfillmentOrders && order.fulfillmentOrders.edges) || []).map(e => e.node).forEach(fo => {
    if (!fo || /CANCELLED/i.test(fo.status || '')) return;
    const has = ((fo.lineItems && fo.lineItems.edges) || []).some(e => e.node && e.node.lineItem && want.has(e.node.lineItem.id));
    if (!has || !fo.assignedLocation) return;
    if (fo.assignedLocation.location && fo.assignedLocation.location.id) ids.add(fo.assignedLocation.location.id);
    names.add(fo.assignedLocation.name || (fo.assignedLocation.location && fo.assignedLocation.location.id) || 'unknown location');
  });
  return { ids: [...ids], names: [...names] };
}
const qcsBackoff = attempts => QCS_BACKOFF_MS[Math.min(Math.max(attempts, 1), QCS_BACKOFF_MS.length) - 1];
function qcsSlim(r) {
  const st = r.status || 'pending';
  return { id: r.id, key: r.movement_key || '', orderNo: r.order_no || 'no order no.', sku: r.sku || 'no SKU', delta: Number(r.delta) || 0,
    transition: r.transition === 'rework' ? 'back to rework' : r.transition === 'pass' ? 'QC passed' : (r.transition || 'unknown'),
    status: st, statusLabel: QCS_STATUS_LABEL[st] || st, problem: st === 'failed' || st === 'blocked' || !!r.flagged,
    note: r.error || r.reason || '', source: r.source || '', actor: r.actor || '', attempts: Number(r.attempts) || 0,
    at: r.updated_at || r.created_at || null, createdAt: r.created_at || null, groupId: r.adjustment_group_id || '' };
}

// ---- storage: settings in app_config (existing table), ledger in qc_stock_movements (new) ----
let qcsCache = null, qcsCacheAt = 0, qcsSetup = { at: 0, missing: null }, qcsWarnAt = 0;
async function qcsSettings(force) {
  if (!force && qcsCache && Date.now() - qcsCacheAt < 30000) return qcsCache;
  let v = null;
  try { v = await cfgGet(QCS_CFG_KEY); } catch (e) { console.error('QC stock: settings read failed:', e.message); if (qcsCache) return qcsCache; }
  qcsCache = Object.assign({}, QCS_DEFAULT, v || {}); qcsCacheAt = Date.now();
  return qcsCache;
}
async function qcsLedgerReady(force) {
  if (!force && qcsSetup.missing !== null && Date.now() - qcsSetup.at < 300000) return !qcsSetup.missing;
  try { await sbFetch('GET', QCS_TABLE + '?select=id&limit=1'); qcsSetup = { at: Date.now(), missing: false }; return true; }
  catch (e) {
    if (qcTableMissing(e)) { qcsSetup = { at: Date.now(), missing: true }; return false; }
    console.error('QC stock: ledger check failed:', e.message); return false;   // unknown error: not ready this time, not cached
  }
}
function qcsStore() {
  const want = QCS_STORE_NAME.toLowerCase();
  const hits = SHOP_STORES.filter(s => !isDsh(s) && s.domain && s.token && String(s.name || '').trim().toLowerCase() === want);
  return hits.length === 1 ? hits[0] : null;
}
// settings switched on + ledger exists → settings, else null (with one clear log line every 10 minutes when the table is missing)
async function qcsActive() {
  const s = await qcsSettings();
  if (!s.enabled) return null;
  if (!(await qcsLedgerReady())) {
    if (Date.now() - qcsWarnAt > 600000) { qcsWarnAt = Date.now(); console.warn(QCS_SETUP_MSG + ' (QC actions are not affected.)'); }
    return null;
  }
  return s;
}
const qcsDup = e => /\(409\)|23505|duplicate key/i.test(String((e && e.message) || e || ''));

// ---- THE central hook: every path that changes an order line's QC / Done state calls this. Never throws, never blocks. ----
//   target = order row id (the hook reads the line's CURRENT state) or a line snapshot { id, order_no, sku, ... } (delete / samples)
//   ctx    = { source, actor, jobId, forceDesired }
const QCS_LINE_Q = new Map(), QCS_INFLIGHT = new Set();
function qcStockHook(target, ctx) {
  const k = target && typeof target === 'object' ? (target.id != null ? 'row:' + target.id : 'line:' + (target.order_no || '') + ':' + (target.sku || '')) : 'row:' + target;
  const p = (QCS_LINE_Q.get(k) || Promise.resolve()).then(() => qcsEnqueue(target, ctx || {}))
    .catch(e => { console.error('QC stock: could not queue the Factory movement (the QC action itself is unaffected):', e && e.message); return { error: e && e.message }; });
  QCS_LINE_Q.set(k, p); QCS_INFLIGHT.add(p);
  p.then(() => { QCS_INFLIGHT.delete(p); if (QCS_LINE_Q.get(k) === p) QCS_LINE_Q.delete(k); });
  return p;
}
async function qcStockIdle() { while (QCS_INFLIGHT.size) await Promise.all([...QCS_INFLIGHT]); }
async function qcsEnqueue(target, ctx) {
  const s = await qcsActive(); if (!s) return { off: true };
  let rec = target && typeof target === 'object' ? target : null;
  if (!rec) {
    const id = parseInt(target, 10); if (!(id >= 0)) return { none: 'no order line' };
    rec = ((await sbFetch('GET', `orders?id=eq.${id}&select=id,order_no,sku,is_done,cleanup_at,fabric_status,fabric_source&limit=1`)) || [])[0];
  }
  if (!rec || !rec.order_no || !rec.sku) return { none: 'not an order line with an order no. and SKU' };
  if (rec.id == null) rec = Object.assign({}, rec, { id: 'x', _noLine: true });   // a sample / a QC job without an order row: logged as excluded, never moved
  const rows = (await sbFetch('GET', `${QCS_TABLE}?line_ref=eq.${encodeURIComponent(qcsLineRef(rec))}&select=id,movement_key,line_seq,transition,delta,status,anchor,attempt,job_id&order=id.asc`)) || [];
  let jobId = ctx.jobId || null;
  if (!jobId && qcsDesired(rec, ctx) === 1 && !qcsIsSampleNo(rec.order_no)) {   // name the pass after the QC job that passed the piece
    const j = (await sbFetch('GET', `atelier_jobs?order_no=eq.${encodeURIComponent(rec.order_no)}&sku=eq.${encodeURIComponent(rec.sku)}&status=eq.approved&select=id,approved_at&order=approved_at.desc&limit=1`)) || [];
    if (j[0]) jobId = j[0].id;
  }
  const plan = qcsPlan(rec, rows, ctx, s, jobId, new Date().toISOString());
  if (plan.action !== 'insert') return plan;
  try { await sbInsertOne(QCS_TABLE, plan.row); }
  catch (e) { if (qcsDup(e)) return { action: 'none', why: 'duplicate — already queued', key: plan.row.movement_key }; throw e; }
  if (plan.row.status === 'pending') qcsKick();
  return plan;
}

// ---- Shopify side (dedicated API version, 20 s timeout) ----
async function qcsGQL(store, query, variables) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(`https://${store.domain}/admin/api/${QCS_API_VERSION}/graphql.json`, { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': store.token }, body: JSON.stringify({ query, variables }) });
    const text = await res.text(); let j = null; try { j = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (!j) throw new Error('Shopify answered HTTP ' + res.status + ' without data');
    if (j.errors && j.errors.length) throw new Error('Shopify: ' + (Array.isArray(j.errors) ? j.errors.map(e => e.message || JSON.stringify(e)).join('; ') : JSON.stringify(j.errors)).slice(0, 300));
    if (!res.ok || !j.data) throw new Error('Shopify answered HTTP ' + res.status);
    return j.data;
  } catch (e) { if (e && e.name === 'AbortError') throw new Error('Shopify took too long to answer'); throw e; }
  finally { clearTimeout(timer); }
}
const QCS_LOC = {};   // store key → { id, at } (location resolved by NAME, never a hard-coded id)
async function qcsLocation(store) {
  const c = QCS_LOC[store.key]; if (c && Date.now() - c.at < 6 * 3600000) return { id: c.id };
  const d = await qcsGQL(store, `query { locations(first: 100) { edges { node { id name isActive } } } }`, {});
  const want = QCS_LOCATION_NAME.toLowerCase();
  const hits = ((d.locations && d.locations.edges) || []).map(e => e.node).filter(n => String(n.name || '').trim().toLowerCase() === want && n.isActive !== false);
  if (hits.length !== 1) return { error: hits.length ? 'more than one active location is called "' + QCS_LOCATION_NAME + '"' : 'no active location called "' + QCS_LOCATION_NAME + '" in ' + store.name };
  QCS_LOC[store.key] = { id: hits[0].id, at: Date.now() };
  return { id: hits[0].id };
}
// catalogue fallback when the order line carries no variant: exact SKU (unique only), then exact barcode (QUOTED search)
async function qcsCatalogVariant(store, sku) {
  const want = qcNormSku(sku), q = String(sku).replace(/["\\]/g, '');
  const look = async (field) => {
    const d = await qcsGQL(store, `query($q: String!) { productVariants(first: 5, query: $q) { edges { node { id sku barcode inventoryItem { id } } } } }`, { q: field + ':"' + q + '"' });
    return ((d.productVariants && d.productVariants.edges) || []).map(e => e.node).filter(v => qcNormSku(field === 'sku' ? v.sku : v.barcode) === want);
  };
  const bySku = await look('sku');
  if (bySku.length > 1) return { ambiguous: bySku.length + ' variants have SKU ' + sku };
  if (bySku.length === 1) return { variantId: bySku[0].id, inventoryItemId: bySku[0].inventoryItem && bySku[0].inventoryItem.id, via: 'catalogue SKU' };
  const byBar = await look('barcode');
  if (byBar.length > 1) return { ambiguous: byBar.length + ' variants have barcode ' + sku };
  if (byBar.length === 1) return { variantId: byBar[0].id, inventoryItemId: byBar[0].inventoryItem && byBar[0].inventoryItem.id, via: 'catalogue barcode' };
  return { none: 'no variant with SKU or barcode ' + sku };
}
// another shop with the same order number AND this piece (same SKU, or Dousideh's own link to this row) → cannot tell the shop apart
async function qcsOtherShops(store, clean, r) {
  const hits = [], unchecked = [];
  for (const st of SHOP_STORES) {
    if (st === store) continue;
    try {
      if (isDsh(st)) {
        const o = (await shopOrders(st)).find(x => String(x.no) === clean);
        if (o && ((o.items || []).some(i => qcNormSku(i.sku) === qcNormSku(r.sku)) || (o.trkRows || []).some(t => Number(t.row) - 2 === Number(r.order_row_id)))) hits.push(st.name);
      } else {
        const d = await shopGQL(st, `query($q: String!) { orders(first: 5, query: $q) { edges { node { name lineItems(first: 100) { edges { node { sku } } } } } } }`, { q: `name:${clean} OR name:#${clean}` });
        const o = ((d.orders && d.orders.edges) || []).map(e => e.node).find(n => String(n.name || '').replace(/^#/, '') === clean);
        if (o && o.lineItems.edges.some(e => qcNormSku(e.node.sku) === qcNormSku(r.sku))) hits.push(st.name);
      }
    } catch (e) { unchecked.push(st.name); }
  }
  return { hits, unchecked };
}
// Everything needed for one movement, or a final status. Throws on a Shopify / network failure (→ retry).
async function qcsResolve(store, r, s) {
  const clean = String(r.order_no || '').trim().replace(/^#/, '');
  const d = await qcsGQL(store, QCS_ORDER_Q, { q: `name:${clean} OR name:#${clean}` });
  const order = ((d.orders && d.orders.edges) || []).map(e => e.node).find(o => String(o.name || '').replace(/^#/, '') === clean);
  const others = await qcsOtherShops(store, clean, r);
  if (!order) {
    if (r.delta < 0) return { status: 'blocked', flagged: true, reason: 'order #' + clean + ' is no longer found in ' + store.name + ' — cannot check fulfilment, −1 NOT made' };
    return { status: 'excluded', reason: others.hits.length ? 'order #' + clean + ' belongs to ' + others.hits.join(' / ') + ' — only ' + store.name + ' orders move Factory stock'
      : 'no ' + store.name + ' Shopify order #' + clean + ' — piece not linked to a Shopify order line' };
  }
  if (others.hits.length) return { status: 'blocked', flagged: true, reason: 'order #' + clean + ' with SKU ' + r.sku + ' exists in ' + store.name + ' AND ' + others.hits.join(' / ') + ' — cannot tell the shop apart, not moved' };
  const from = qcsParseFrom(s.ordersFrom);
  if (r.delta > 0 && isFinite(from) && Date.parse(order.createdAt) < from) return { status: 'excluded', shopify_order_id: order.id, reason: 'order placed ' + order.createdAt + ', before the pre-load cut-off — its Factory stock was already pre-loaded' };
  const m = qcsMatchLine(order, r.sku);
  if (m.none) return { status: r.delta < 0 ? 'blocked' : 'excluded', flagged: r.delta < 0, shopify_order_id: order.id, reason: 'SKU ' + r.sku + ' is not on Shopify order #' + clean + ' — piece not linked to a Shopify order line' };
  const base = { shopify_order_id: order.id, shopify_line_item_id: m.lineItemId };
  if (m.ambiguous) return Object.assign(base, { status: 'blocked', reason: m.ambiguous + ' — not moved (never guessed)' });
  if (r.delta < 0) { const g = qcsFulfilGuard(m); if (g) return Object.assign(base, { status: 'blocked', flagged: true, reason: g }); }
  const loc = await qcsLocation(store);
  if (loc.error) return Object.assign(base, { status: 'blocked', flagged: true, reason: loc.error });
  if (r.delta > 0) {   // a +1 only where Shopify will fulfil this piece from: the Factory (an order routed to another location never consumes Factory stock)
    const as = qcsAssigned(order, m);
    if (!as.ids.length) return Object.assign(base, { status: 'blocked', flagged: true, reason: 'cannot see which location Shopify assigned this order line to — not moved' });
    if (as.ids.indexOf(loc.id) === -1) return Object.assign(base, { status: 'excluded', reason: 'Shopify assigned this order line to ' + as.names.join(' / ') + ', not ' + QCS_LOCATION_NAME + ' — Factory stock not touched' });
  }
  let v = m.variantId ? m : await qcsCatalogVariant(store, r.sku);
  if (v.ambiguous) return Object.assign(base, { status: 'blocked', reason: v.ambiguous + ' — not moved (never guessed)' });
  if (v.none || !v.variantId) return Object.assign(base, { status: 'blocked', reason: (v.none || 'no variant found') + ' — not moved' });
  if (!v.inventoryItemId) return Object.assign(base, { status: 'blocked', reason: 'variant ' + v.variantId + ' has no inventory item — not moved' });
  return Object.assign(base, { variant_id: v.variantId, inventory_item_id: v.inventoryItemId, location_id: loc.id, store_name: store.name,
    via: v.via + (others.unchecked.length ? ' (could not check ' + others.unchecked.join(' / ') + ' for the same order no.)' : '') });
}
async function qcsSave(r, patch) { await sbUpdate(QCS_TABLE, r.id, Object.assign({ updated_at: new Date().toISOString() }, patch)); }
async function qcsRetryLater(r, msg, flag) {
  const attempts = (Number(r.attempts) || 0) + 1;
  if (attempts >= QCS_MAX_ATTEMPTS) return qcsSave(r, { status: 'failed', attempts, error: String(msg).slice(0, 500), flagged: true, next_attempt_at: null });
  return qcsSave(r, { attempts, error: String(msg).slice(0, 500), flagged: !!flag || !!r.flagged, next_attempt_at: new Date(Date.now() + qcsBackoff(attempts)).toISOString() });
}
// One queued movement. Movements of one piece are applied strictly in order; the real Shopify total of this piece (sum of done
// rows) must stay 0 or 1, so a −1 whose +1 never reached Shopify is skipped instead of making the Factory go below the truth.
async function qcsProcess(r, s) {
  const line = (await sbFetch('GET', `${QCS_TABLE}?line_ref=eq.${encodeURIComponent(r.line_ref)}&line_seq=not.is.null&select=id,line_seq,status,delta&order=line_seq.asc`)) || [];
  const earlier = line.filter(x => x.line_seq < r.line_seq);
  if (earlier.some(x => x.status === 'pending' || x.status === 'failed')) {
    const why = earlier.some(x => x.status === 'failed') ? 'waiting: an earlier movement of this piece FAILED — retry that one first' : 'waiting for the earlier movement of this piece';
    return qcsSave(r, { error: why, next_attempt_at: new Date(Date.now() + 600000).toISOString() });
  }
  const applied = earlier.filter(x => x.status === 'done').reduce((a, x) => a + (Number(x.delta) || 0), 0);
  if (applied + Number(r.delta) < 0 || applied + Number(r.delta) > 1) return qcsSave(r, { status: 'skipped', next_attempt_at: null, error: null,
    reason: r.delta < 0 ? 'nothing to reverse — the earlier +1 was not made (excluded / blocked / cancelled)' : 'this piece is already counted' });
  const store = qcsStore();
  if (!store) return qcsSave(r, { status: 'blocked', flagged: true, next_attempt_at: null, reason: 'the "' + QCS_STORE_NAME + '" Shopify store connection is not configured on the server' });
  let got;
  if (r.inventory_item_id && r.location_id) got = { inventory_item_id: r.inventory_item_id, location_id: r.location_id, reuse: true };   // a retry sends exactly what the first try sent
  else {
    try { got = await qcsResolve(store, r, s); }
    catch (e) { return qcsRetryLater(r, (r.delta < 0 ? 'fulfilment check failed — NOT reversed, will retry: ' : 'Shopify lookup failed, will retry: ') + e.message, r.delta < 0); }
    if (got.status) return qcsSave(r, { status: got.status, flagged: !!got.flagged, reason: got.reason, next_attempt_at: null, error: null,
      shopify_order_id: got.shopify_order_id || null, shopify_line_item_id: got.shopify_line_item_id || null });
    await qcsSave(r, { shopify_order_id: got.shopify_order_id, shopify_line_item_id: got.shopify_line_item_id, variant_id: got.variant_id,
      inventory_item_id: got.inventory_item_id, location_id: got.location_id, store_name: got.store_name, reason: 'variant from ' + got.via });
  }
  if (r.delta < 0 && got.reuse) {   // re-check fulfilment before every −1 retry
    try {
      const d = await qcsGQL(store, QCS_ORDER_Q, { q: `name:${String(r.order_no).replace(/^#/, '')} OR name:#${String(r.order_no).replace(/^#/, '')}` });
      const order = ((d.orders && d.orders.edges) || []).map(e => e.node).find(o => String(o.name || '').replace(/^#/, '') === String(r.order_no).replace(/^#/, ''));
      const g = order ? qcsFulfilGuard(qcsMatchLine(order, r.sku)) : 'order no longer found — −1 NOT made';
      if (g) return qcsSave(r, { status: 'blocked', flagged: true, reason: g, next_attempt_at: null, error: null });
    } catch (e) { return qcsRetryLater(r, 'fulfilment check failed — NOT reversed, will retry: ' + e.message, true); }
  }
  const row = Object.assign({}, r, { inventory_item_id: got.inventory_item_id, location_id: got.location_id });
  try {
    const d = await qcsGQL(store, QCS_ADJUST, qcsAdjustVars(row, got.location_id));
    const res = d && d.inventoryAdjustQuantities;
    const ue = (res && res.userErrors) || [];
    if (ue.length) throw new Error('Shopify refused: ' + ue.map(u => u.message).join('; '));
    if (!res || !res.inventoryAdjustmentGroup) throw new Error('Shopify returned no adjustment');
    return qcsSave(r, { status: 'done', attempts: (Number(r.attempts) || 0) + 1, error: null, next_attempt_at: null, done_at: new Date().toISOString(),
      adjustment_group_id: res.inventoryAdjustmentGroup.id || res.inventoryAdjustmentGroup.createdAt || 'done' });
  } catch (e) { return qcsRetryLater(r, e.message, false); }
}
let qcsBusy = false, qcsKickTimer = null;
function qcsKick(ms) {
  if (qcsKickTimer) return;
  qcsKickTimer = setTimeout(() => { qcsKickTimer = null; qcsWork().catch(e => console.error('QC stock worker:', e.message)); }, ms == null ? 1500 : ms);
  if (qcsKickTimer && qcsKickTimer.unref) qcsKickTimer.unref();
}
async function qcsWork() {
  if (qcsBusy) return { busy: true };
  qcsBusy = true;
  try {
    const s = await qcsActive(); if (!s) return { off: true };
    const due = (await sbFetch('GET', `${QCS_TABLE}?status=eq.pending&next_attempt_at=lte.${encodeURIComponent(new Date().toISOString())}&select=*&order=id.asc&limit=25`)) || [];
    for (const r of due) { try { await qcsProcess(r, s); } catch (e) { console.error('QC stock: movement ' + r.movement_key + ' failed to process:', e.message); } }
    return { processed: due.length };
  } finally { qcsBusy = false; }
}

// ---- admin actions (Atelier Settings card; admin only — not in any role's permission list) ----
async function doQcStockGetSettings() {
  const s = await qcsSettings(true), ready = await qcsLedgerReady(true), store = qcsStore();
  let recent = [], counts = {};
  if (ready) {
    recent = ((await sbFetch('GET', `${QCS_TABLE}?select=*&order=id.desc&limit=60`)) || []).map(qcsSlim);
    const all = (await sbFetch('GET', `${QCS_TABLE}?select=status,flagged,delta&order=id.desc&limit=2000`)) || [];
    all.forEach(r => { counts[r.status] = (counts[r.status] || 0) + 1; if (r.flagged && r.status !== 'failed' && r.status !== 'blocked') counts.flagged = (counts.flagged || 0) + 1; });
    counts.net = all.filter(r => r.status === 'done').reduce((a, r) => a + (Number(r.delta) || 0), 0);
  }
  const from = qcsParseFrom(s.ordersFrom);
  return { success: true, setupNeeded: !ready, setupMessage: ready ? '' : QCS_SETUP_MSG, storeConfigured: !!store, storeName: QCS_STORE_NAME, locationName: QCS_LOCATION_NAME, apiVersion: QCS_API_VERSION,
    settings: { enabled: !!s.enabled && ready, enabledSaved: !!s.enabled, ordersFrom: isFinite(from) ? new Date(from).toISOString() : '', includeReadyMade: !!s.includeReadyMade, updatedAt: s.updatedAt || null, updatedBy: s.updatedBy || '' },
    counts, recent };
}
async function doQcStockSetSettings(params) {
  const cur = await qcsSettings(true), next = Object.assign({}, cur);
  const on = v => v === true || v === 'true' || v === 1 || v === '1';
  if (params.enabled !== undefined) next.enabled = on(params.enabled);
  if (params.includeReadyMade !== undefined) next.includeReadyMade = on(params.includeReadyMade);
  if (params.ordersFrom !== undefined) {
    const raw = String(params.ordersFrom || '').trim(), ms = qcsParseFrom(raw);
    if (raw && !isFinite(ms)) return { success: false, error: 'The cut-off must be a date and time (Kuwait), e.g. 2026-12-28 14:30.' };
    next.ordersFrom = raw ? new Date(ms).toISOString() : '';
  }
  if (next.enabled) {
    if (!(await qcsLedgerReady(true))) return { success: false, setupNeeded: true, error: QCS_SETUP_MSG };
    if (!qcsStore()) return { success: false, error: 'No Shopify store connection called "' + QCS_STORE_NAME + '" on the server — it cannot be switched on.' };
    if (!isFinite(qcsParseFrom(next.ordersFrom))) return { success: false, error: 'Enter the pre-load cut-off first: orders placed BEFORE it were pre-loaded and must never get a +1.' };
  }
  next.updatedAt = new Date().toISOString(); next.updatedBy = (params.authenticatedName || params.role || '').toString();
  await cfgSet(QCS_CFG_KEY, next);
  qcsCache = next; qcsCacheAt = Date.now();
  if (cur.enabled && !next.enabled && (await qcsLedgerReady())) {   // switching off: queued movements are cancelled (kept in the log), done ones stay
    try { await sbFetch('PATCH', `${QCS_TABLE}?status=eq.pending`, { status: 'cancelled', next_attempt_at: null, error: 'switched off by ' + next.updatedBy, updated_at: next.updatedAt }, { Prefer: 'return=minimal' }); }
    catch (e) { console.error('QC stock: cancelling queued movements failed:', e.message); }
  }
  if (next.enabled) qcsKick(500);
  return doQcStockGetSettings();
}
// Retry a FAILED or BLOCKED movement (e.g. after fixing a SKU): only the newest movement of its piece, and only while the
// piece is still in the state that movement is for — otherwise the next QC action will queue the right one by itself.
async function doQcStockRetry(params) {
  if (!(await qcsLedgerReady(true))) return { success: false, error: QCS_SETUP_MSG };
  if (!(await qcsSettings(true)).enabled) return { success: false, error: 'Switch Factory stock sync on first.' };
  const id = parseInt(params.id, 10); if (!id) return { success: false, error: 'Invalid movement.' };
  const r = ((await sbFetch('GET', `${QCS_TABLE}?id=eq.${id}&select=*&limit=1`)) || [])[0];
  if (!r) return { success: false, error: 'Movement not found.' };
  if (['failed', 'blocked'].indexOf(r.status) === -1 || r.line_seq == null) return { success: false, error: 'Only a failed or blocked movement can be retried.' };
  const newer = (await sbFetch('GET', `${QCS_TABLE}?line_ref=eq.${encodeURIComponent(r.line_ref)}&line_seq=not.is.null&select=id,line_seq&order=line_seq.desc&limit=1`)) || [];
  if (newer[0] && newer[0].id !== r.id) return { success: false, error: 'This piece has a newer movement — retry that one instead.' };
  const rec = r.order_row_id != null ? ((await sbFetch('GET', `orders?id=eq.${r.order_row_id}&select=id,order_no,sku,is_done,cleanup_at&limit=1`)) || [])[0] : null;
  const want = rec && qcsLineRef(rec) === r.line_ref ? qcsDesired(rec) : 0;
  if ((r.delta > 0 ? 1 : 0) !== want) return { success: false, error: 'The piece is no longer ' + (r.delta > 0 ? 'Done' : 'back in rework') + ' — nothing to retry.' };
  await qcsSave(r, { status: 'pending', attempts: 0, error: null, flagged: false, next_attempt_at: new Date().toISOString(), reason: 'retried by ' + (params.authenticatedName || params.role || 'admin') });
  qcsKick(200);
  return { success: true };
}
// === R131 QC STOCK END
if (require.main === module) {   // Release 131: the stock worker runs in the real server only (not when tests require this file)
  setTimeout(() => qcsWork().catch(e => console.error('QC stock worker:', e.message)), 15000);
  const _qcsTick = setInterval(() => qcsWork().catch(e => console.error('QC stock worker:', e.message)), 60000);
  if (_qcsTick.unref) _qcsTick.unref();
}

// ============================================================
// MCP SERVER — lets Claude (or any other MCP-compatible tool) work with
// this system directly in a conversation. Separate from the /api used by
// the browser app: these tools speak in plain order numbers and readable
// fields rather than row numbers and raw positional arrays.
// ============================================================

// Release 109: every stored code is recognised (SENT / READY / TRANSIT / BACK / AREC / MREC were read as "not started")
// and the working time carried along after Done (|doneStamp|totalMs) is shown.
const EMB_LABEL_CODES = ['NEED', 'RED', 'RCVD', 'WORK', 'PAUSE', 'DONE', 'GREEN', 'SKIP', 'SENT', 'READY', 'TRANSIT', 'BACK', 'AREC', 'MREC'];
function embLabel(raw) {
  const p = parseEmbValue(raw);
  if (EMB_LABEL_CODES.indexOf(p.code) === -1 || (raw || '').toString().indexOf('|') === -1) return 'not started';
  const took = p.totalMs ? ' (took ' + fmtWorkedMs(p.totalMs) + ')' : '';
  switch (p.code) {
    case 'SKIP': return 'not needed';
    case 'NEED': case 'RED': return 'needs embroidery';
    case 'SENT': case 'READY': return 'sent to embroidery — not started (' + p.stamp + ')';
    case 'TRANSIT': return 'on the way to embroidery' + (p.driver ? ' with ' + p.driver : '') + ' (' + p.stamp + ')';
    case 'RCVD': return 'received — not started (' + p.stamp + ')';
    case 'WORK': return 'working — started ' + p.stamp;
    case 'PAUSE': return 'paused — ' + (p.reason || 'no reason') ;
    case 'BACK': return 'done ' + (p.doneStamp || p.stamp) + took + ' — on the way back' + (p.driver ? ' with ' + p.driver : '') + ' (' + p.stamp + ')';
    case 'AREC': return 'done ' + (p.doneStamp || p.stamp) + took + ' — received by admin (' + p.stamp + ')';
    case 'MREC': return 'done ' + (p.doneStamp || p.stamp) + took + ' — received by master (' + p.stamp + ')';
    default: return 'done ' + (p.doneStamp || p.stamp) + took;   // DONE / GREEN
  }
}

function orderStatusLabel(rec) {
  if (rec.is_done) return 'Done';
  if (rec.tailor) return 'With tailor';
  if (rec.master) return 'In cutting';
  if (rec.fabric_status === 'Not Available') return 'No fabric';
  if (!rec.fabric_status) return 'Awaiting fabric check';
  return 'Fabric ready — not yet assigned';
}

function formatOrderForMcp(rec) {
  return {
    orderNo: rec.order_no,
    sku: rec.sku,
    garmentType: rec.garment_type,
    orderType: rec.order_type,
    status: orderStatusLabel(rec),
    fabricStatus: rec.fabric_status || 'not checked yet',
    fabricName: rec.fabric_name || null,
    fabricMadeIn: rec.fabric_made_in || null,
    machineEmbroidery: embLabel(rec.machine_emb),
    machEmbFabric: rec.mach_emb_fabric || null,
    machEmbMetersSent: rec.mach_emb_meters_sent,
    machEmbMetersReceived: rec.mach_emb_meters_received,
    handEmbroidery: embLabel(rec.hand_emb),
    master: rec.master || null,
    tailor: rec.tailor || null,
    urgent: !!rec.urgent,
    urgentDueDate: rec.urgent_due_date || null,
    createdAt: rec.created_at || null,
    doneAt: rec.done_at || null,
    notes: rec.notes || null
  };
}

async function findRowByOrderNo(orderNo) {
  const rows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(orderNo)}&select=id&limit=1`);
  return (rows && rows[0]) ? rows[0].id + 2 : null;
}

function mcpJson(obj, isError) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError: !!isError };
}

function buildMcpServer() {
  const server = new McpServer({ name: 'production-tracker', version: '1.0.0' });

  server.registerTool('search_orders', {
    title: 'Search Orders',
    description: 'Search production orders by order number/SKU text, and optionally filter by status, master, or tailor. Returns the most recent matches (default 20, max 50) with readable fields. Use this when you don\'t know the exact order number.',
    inputSchema: {
      query: z.string().optional().describe('Text to match against order number or SKU'),
      status: z.enum(['done', 'cutting', 'with_tailor', 'awaiting_fabric', 'no_fabric', 'fabric_ready']).optional(),
      master: z.string().optional().describe('Filter to orders currently assigned to this cutting master'),
      tailor: z.string().optional().describe('Filter to orders currently assigned to this tailor'),
      limit: z.number().min(1).max(50).optional()
    }
  }, async ({ query, status, master, tailor, limit }) => {
    const max = Math.min(limit || 20, 50);
    let qs = 'select=*&order=id.desc&limit=800';
    if (master) qs += `&master=eq.${encodeURIComponent(master)}`;
    if (tailor) qs += `&tailor=eq.${encodeURIComponent(tailor)}`;
    if (status === 'done') qs += '&is_done=eq.true';

    const rows = (await sbFetch('GET', `orders?${qs}`)) || [];
    const statusMap = {
      cutting: 'In cutting', with_tailor: 'With tailor',
      awaiting_fabric: 'Awaiting fabric check', no_fabric: 'No fabric',
      fabric_ready: 'Fabric ready — not yet assigned'
    };

    const results = rows.filter(rec => {
      if (query) {
        const hay = (String(rec.order_no || '') + ' ' + String(rec.sku || '')).toLowerCase();
        if (!hay.includes(query.toLowerCase())) return false;
      }
      if (status && status !== 'done') {
        if (orderStatusLabel(rec) !== statusMap[status]) return false;
      }
      return true;
    }).slice(0, max).map(formatOrderForMcp);

    return mcpJson({ count: results.length, note: 'Searched the 800 most recent orders — narrow with query/master/tailor for older ones.', orders: results });
  });

  server.registerTool('get_order', {
    title: 'Get Order',
    description: 'Get full details for one order by its exact order number.',
    inputSchema: { orderNo: z.string() }
  }, async ({ orderNo }) => {
    const rows = await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(orderNo)}&limit=1`);
    const rec = rows && rows[0];
    if (!rec) return mcpJson({ error: 'No order found with order number "' + orderNo + '".' }, true);
    return mcpJson(formatOrderForMcp(rec));
  });

  server.registerTool('add_order', {
    title: 'Add Order',
    description: 'Create a new production order. Automatically routes it to machine/hand embroidery (or skips both, for Simple) based on orderType, same as adding one from the app.',
    inputSchema: {
      orderNo: z.string(), sku: z.string(),
      garmentType: z.enum(['Abaya', 'Vest', 'Pant', 'Skirt', 'Dress', 'Bisht', 'Blouse']),
      orderType: z.enum(['Simple', 'Hand Embroidery', 'Machine Embroidery']),
      notes: z.string().optional(),
      chest: z.string().optional(), sleeve: z.string().optional(), shoulder: z.string().optional(),
      armfit: z.string().optional(), length: z.string().optional(), size: z.string().optional(),
      urgent: z.boolean().optional(), urgentDate: z.string().optional().describe('Required if urgent is true, format DD/MM/YYYY or similar')
    }
  }, async (p) => {
    const result = await doAddOrder({
      orderNo: p.orderNo, sku: p.sku, garmentType: p.garmentType, orderType: p.orderType,
      notes: p.notes || '', chest: p.chest || '', sleeve: p.sleeve || '', shoulder: p.shoulder || '',
      armfit: p.armfit || '', length: p.length || '', size: p.size || '',
      urgent: p.urgent ? 'Yes' : '', urgentDate: p.urgentDate || ''
    });
    if (!result.success) return mcpJson(result, true);

    const ts = new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    if (p.orderType === 'Hand Embroidery') {
      await doUpdateHandEmb({ row: result.row, value: 'NEED|' + ts });
      await doUpdateMachEmb({ row: result.row, value: 'SKIP|' + ts });
    } else if (p.orderType === 'Machine Embroidery') {
      await doUpdateMachEmb({ row: result.row, value: 'NEED|' + ts });
      await doUpdateHandEmb({ row: result.row, value: 'SKIP|' + ts });
    } else {
      await doUpdateMachEmb({ row: result.row, value: 'SKIP|' + ts });
      await doUpdateHandEmb({ row: result.row, value: 'SKIP|' + ts });
    }
    return mcpJson({ success: true, orderNo: p.orderNo });
  });

  server.registerTool('update_fabric', {
    title: 'Update Fabric Status',
    description: 'Mark an order\'s fabric as Available or Not Available.',
    inputSchema: { orderNo: z.string(), value: z.enum(['Available', 'Not Available']) }
  }, async ({ orderNo, value }) => {
    const row = await findRowByOrderNo(orderNo);
    if (!row) return mcpJson({ error: 'No order found with order number "' + orderNo + '".' }, true);
    return mcpJson(await doUpdateFabric({ row, value }));
  });

  server.registerTool('assign_master', {
    title: 'Assign Cutting Master',
    description: 'Assign (or reassign) which master is cutting an order. Pass an empty master to unassign.',
    inputSchema: { orderNo: z.string(), master: z.string() }
  }, async ({ orderNo, master }) => {
    const row = await findRowByOrderNo(orderNo);
    if (!row) return mcpJson({ error: 'No order found with order number "' + orderNo + '".' }, true);
    return mcpJson(await doUpdateMaster({ row, master }));
  });

  server.registerTool('assign_tailor', {
    title: 'Assign Tailor',
    description: 'Assign (or reassign) which tailor is sewing an order. Pass an empty tailor to unassign.',
    inputSchema: { orderNo: z.string(), tailor: z.string() }
  }, async ({ orderNo, tailor }) => {
    const row = await findRowByOrderNo(orderNo);
    if (!row) return mcpJson({ error: 'No order found with order number "' + orderNo + '".' }, true);
    return mcpJson(await doUpdateTailor({ row, tailor }));
  });

  server.registerTool('mark_order_done', {
    title: 'Mark Order Done',
    description: 'Mark an order as completed. Fails if no tailor has been assigned yet.',
    inputSchema: { orderNo: z.string() }
  }, async ({ orderNo }) => {
    const row = await findRowByOrderNo(orderNo);
    if (!row) return mcpJson({ error: 'No order found with order number "' + orderNo + '".' }, true);
    return mcpJson(await doMarkDone({ row }));
  });

  server.registerTool('undo_order_done', {
    title: 'Undo Order Done',
    description: 'Reopen an order that was accidentally marked Done, putting it back to in-progress.',
    inputSchema: { orderNo: z.string() }
  }, async ({ orderNo }) => {
    const row = await findRowByOrderNo(orderNo);
    if (!row) return mcpJson({ error: 'No order found with order number "' + orderNo + '".' }, true);
    return mcpJson(await doUndoMarkDone({ row }));
  });

  server.registerTool('get_production_summary', {
    title: 'Get Production Summary',
    description: 'Aggregate production stats: totals, how many are done/in-cutting/with-tailor/awaiting-fabric, and a per-master and per-tailor breakdown. Much cheaper than listing every order when you just need the numbers.',
    inputSchema: {}
  }, async () => {
    const rows = (await sbFetch('GET', 'orders?select=order_no,master,tailor,fabric_status,is_done&order=id.desc&limit=2000')) || [];
    const summary = { totalConsidered: rows.length, done: 0, withTailor: 0, inCutting: 0, awaitingFabric: 0, noFabric: 0, byMaster: {}, byTailor: {} };
    rows.forEach(rec => {
      if (rec.is_done) summary.done++;
      else if (rec.tailor) summary.withTailor++;
      else if (rec.master) summary.inCutting++;
      else if (rec.fabric_status === 'Not Available') summary.noFabric++;
      else if (!rec.fabric_status) summary.awaitingFabric++;

      if (rec.master && !rec.is_done) summary.byMaster[rec.master] = (summary.byMaster[rec.master] || 0) + 1;
      if (rec.tailor && !rec.is_done) summary.byTailor[rec.tailor] = (summary.byTailor[rec.tailor] || 0) + 1;
    });
    return mcpJson(summary);
  });

  server.registerTool('list_staff', {
    title: 'List Staff',
    description: 'List active masters, tailors, designers, or pattern masters.',
    inputSchema: { staffRole: z.enum(['master', 'tailor', 'designer', 'patternmaster']) }
  }, async ({ staffRole }) => {
    return mcpJson({ staffRole, names: await getActiveStaffNames(staffRole) });
  });

  return server;
}


// ============================================================
// OWNER DEV MCP — full access for the owner's Claude chat:
//   HostGator files (cPanel API), GitHub repo (server code → Render), Supabase (SQL), Render deploy status.
// Every file change is STAGED first (syntax-checked), the tracker page also gets a PREVIEW copy,
// and nothing goes live until the owner says "publish". Every publish keeps a backup → rollback.
// SQL: dry-run inside a transaction first; destructive SQL snapshots the table before running.
// Env: DEV_MCP_KEY
//   CPANEL_HOST, CPANEL_USER, CPANEL_TOKEN, CPANEL_TRACKER_DIR, [CPANEL_ROOT], [CPANEL_PREVIEW_DIR], [PREVIEW_URL], [LIVE_URL]
//   GITHUB_TOKEN, GITHUB_REPO, [GITHUB_BRANCH=main], [GITHUB_SERVER_PATH=server.js]
//   SUPABASE_ACCESS_TOKEN (sbp_...), [SUPABASE_PROJECT_REF — read from SUPABASE_URL if missing]
//   [RENDER_API_KEY, RENDER_SERVICE_ID], [BACKEND_URL]
// ============================================================
const vm = require('vm');
const DEV = {
  key: process.env.DEV_MCP_KEY || '',
  cpHost: (process.env.CPANEL_HOST || '').replace(/^https?:\/\//, '').replace(/[:/].*$/, ''),
  cpUser: process.env.CPANEL_USER || '', cpToken: process.env.CPANEL_TOKEN || '',
  liveDir: (process.env.CPANEL_TRACKER_DIR || '').replace(/\/$/, ''),
  root: (process.env.CPANEL_ROOT || '').replace(/\/$/, ''),
  previewDir: (process.env.CPANEL_PREVIEW_DIR || '').replace(/\/$/, ''),
  previewUrl: process.env.PREVIEW_URL || 'https://hakayah.com/tracker-preview/',
  liveUrl: process.env.LIVE_URL || 'https://hakayah.com/tracker/',
  ghToken: process.env.GITHUB_TOKEN || '', ghRepo: process.env.GITHUB_REPO || '',
  ghBranch: process.env.GITHUB_BRANCH || 'main', ghServer: process.env.GITHUB_SERVER_PATH || 'server.js',
  sbToken: process.env.SUPABASE_ACCESS_TOKEN || '',
  sbRef: process.env.SUPABASE_PROJECT_REF || (/^https:\/\/([a-z0-9]+)\.supabase\.co/.exec(process.env.SUPABASE_URL || '') || [])[1] || '',
  rdKey: process.env.RENDER_API_KEY || '', rdService: process.env.RENDER_SERVICE_ID || '',
  backend: process.env.BACKEND_URL || 'https://production-tracker-backend-1j2s.onrender.com'
};
if (!DEV.root && DEV.cpUser) DEV.root = '/home/' + DEV.cpUser + '/public_html';
if (!DEV.previewDir && DEV.liveDir) DEV.previewDir = DEV.liveDir.replace(/[^/]+$/, 'tracker-preview');
const DEV_BAK_ROOT = () => DEV.root + '/_tracker_backups';
const devSha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const devStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
// ---- paths ----
function hostAbs(p) {
  p = String(p || '').trim();
  if (p === 'page' || p === 'tracker' || p === 'index.html') return DEV.liveDir + '/index.html';
  if (p.indexOf('..') !== -1) throw new Error('Path may not contain ..');
  const abs = p.startsWith('/') ? p : DEV.root + '/' + p.replace(/^\.?\//, '');
  if (!abs.startsWith('/home/' + DEV.cpUser + '/')) throw new Error('Path must be inside your HostGator home folder.');
  if (/\/(\.ssh|etc|mail|\.cpanel)(\/|$)/.test(abs)) throw new Error('That folder is off-limits.');
  return abs;
}
const splitAbs = abs => ({ dir: abs.replace(/\/[^/]+$/, ''), file: abs.split('/').pop() });
function repoPath(p) { p = String(p || '').trim().replace(/^\/+/, ''); if (p === 'server') p = DEV.ghServer; if (!p || p.indexOf('..') !== -1) throw new Error('Bad repo path.'); return p; }
// ---- cPanel ----
const cpAuth = () => ({ Authorization: `cpanel ${DEV.cpUser}:${DEV.cpToken}` });
async function cpGet(fn, qs) {
  const r = await fetch(`https://${DEV.cpHost}:2083/execute/${fn}?` + new URLSearchParams(qs), { headers: cpAuth() });
  const j = await r.json().catch(() => ({}));
  if (!j || j.status !== 1) throw new Error('cPanel ' + fn + ': ' + ((j && j.errors && j.errors.join('; ')) || ('HTTP ' + r.status)));
  return j.data;
}
async function cpApi2(fn, qs) {
  const r = await fetch(`https://${DEV.cpHost}:2083/json-api/cpanel?` + new URLSearchParams(Object.assign({ cpanel_jsonapi_user: DEV.cpUser, cpanel_jsonapi_apiversion: '2', cpanel_jsonapi_module: 'Fileman', cpanel_jsonapi_func: fn }, qs)), { headers: cpAuth() });
  const j = await r.json().catch(() => ({}));
  const res = j && j.cpanelresult;
  if (!r.ok || !res || res.error) throw new Error('cPanel ' + fn + ': ' + ((res && res.error) || ('HTTP ' + r.status)));
  return res.data;
}
async function cpRead(abs) { const { dir, file } = splitAbs(abs); const d = await cpGet('Fileman/get_file_content', { dir, file, to_charset: 'UTF-8' }); return d.content; }
async function cpTryRead(abs) { try { return await cpRead(abs); } catch (e) { return null; } }
async function cpEnsureDir(full) {
  try { await cpGet('Fileman/list_files', { dir: full }); return; } catch (e) {}
  const parent = full.replace(/\/[^/]+$/, '');
  if (parent && parent !== full && parent.length > ('/home/' + DEV.cpUser).length) await cpEnsureDir(parent);
  await cpApi2('mkdir', { path: parent, name: full.split('/').pop() });
}
async function cpWrite(abs, content) {
  const { dir, file } = splitAbs(abs);
  await cpEnsureDir(dir);
  const fd = new FormData();
  fd.append('dir', dir); fd.append('overwrite', '1');
  fd.append('file-1', new Blob([content]), file);
  const r = await fetch(`https://${DEV.cpHost}:2083/execute/Fileman/upload_files`, { method: 'POST', headers: cpAuth(), body: fd });
  const j = await r.json().catch(() => ({}));
  if (!j || j.status !== 1 || (j.data && j.data.failed)) throw new Error('cPanel upload ' + file + ': ' + ((j && j.errors && j.errors.join('; ')) || (j && j.data && JSON.stringify(j.data.uploads)) || ('HTTP ' + r.status)));
}
async function cpDelete(abs) { await cpApi2('fileop', { op: 'trash', sourcefiles: abs, doubledecode: '0' }); }
// ---- GitHub ----
async function gh(method, path, body) {
  const r = await fetch('https://api.github.com/repos/' + DEV.ghRepo + path, { method, headers: { Authorization: 'Bearer ' + DEV.ghToken, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'aeon-tracker-dev' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('GitHub ' + r.status + ': ' + (j.message || ''));
  return j;
}
async function ghRead(path, ref) {
  try {
    const j = await gh('GET', `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref || DEV.ghBranch)}`);
    if (Array.isArray(j)) throw new Error('That is a folder.');
    if (j.content == null || (j.encoding !== 'base64')) { const b = await gh('GET', `/git/blobs/${j.sha}`); return { content: Buffer.from(b.content, 'base64').toString('utf8'), sha: j.sha }; }
    return { content: Buffer.from(j.content, 'base64').toString('utf8'), sha: j.sha };
  } catch (e) { if (/GitHub 404/.test(e.message)) return null; throw e; }
}
// One commit with every staged repo file (add / change / delete).
async function ghCommit(changes, message) {
  const ref = await gh('GET', `/git/ref/heads/${encodeURIComponent(DEV.ghBranch)}`);
  const head = ref.object.sha, hc = await gh('GET', `/git/commits/${head}`);
  const tree = [];
  for (const c of changes) {
    if (c.content == null) tree.push({ path: c.path, mode: '100644', type: 'blob', sha: null });
    else { const b = await gh('POST', '/git/blobs', { content: Buffer.from(c.content, 'utf8').toString('base64'), encoding: 'base64' }); tree.push({ path: c.path, mode: '100644', type: 'blob', sha: b.sha }); }
  }
  const t = await gh('POST', '/git/trees', { base_tree: hc.tree.sha, tree });
  const cm = await gh('POST', '/git/commits', { message, tree: t.sha, parents: [head] });
  await gh('PATCH', `/git/refs/heads/${encodeURIComponent(DEV.ghBranch)}`, { sha: cm.sha });
  return { commit: cm.sha, previous: head };
}
// ---- Supabase SQL (Management API) ----
async function sbSql(query) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${DEV.sbRef}/database/query`, { method: 'POST', headers: { Authorization: 'Bearer ' + DEV.sbToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = t; }
  if (!r.ok) throw new Error((j && j.message) || (typeof j === 'string' ? j.slice(0, 500) : 'HTTP ' + r.status));
  return j;
}
// ---- staging + log (app_config) ----
// Release 107: pieces that already moved on (BACK / AREC / MREC) lost their working time - rebuild it once from the
// order history (machine: started/resumed -> paused/finished events; hand: the parts table).
async function embTimesBackfill() {
  try {
    if (await cfgGet('emb_times_backfill_v2')) return;
    const recs = (await sbSelectAll('orders', 'id')).filter(r => !isBlankOrder_(r));
    const need = r => ['machine_emb', 'hand_emb'].filter(c => /^(BACK|AREC|MREC|GREEN|DONE)\|/.test(r[c] || '') && ((!/^DONE\|/.test(r[c]) && !embDoneTail(r[c])) || !r[c === 'machine_emb' ? 'mach_emb_person' : 'hand_emb_person']));
    const todo = recs.filter(r => need(r).length);
    const fmt = ms => new Date(ms).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    let fixed = 0;
    for (let i = 0; i < todo.length; i += 80) {
      const chunk = todo.slice(i, i + 80), ids = chunk.map(r => r.id).join(',');
      const ev = (await sbFetch('GET', `order_events?order_id=in.(${ids})&kind=eq.embroidery&select=order_id,at,text&order=at.asc&limit=20000`)) || [];
      let parts = []; try { parts = (await sbFetch('GET', `hand_emb_parts?order_id=in.(${ids})&select=order_id,person,started_at,finished_at,status`)) || []; } catch (e) {}
      for (const r of chunk) {
        const patch = {};
        for (const col of need(r)) {
          let total = 0, doneAt = 0, who = '';
          if (col === 'machine_emb') {
            let run = 0;
            ev.filter(e => e.order_id === r.id && /^Machine embroidery\b/.test(e.text || '')).forEach(e => {
              const t = Date.parse(e.at), x = e.text, wm = x.match(/^Machine embroidery \(([^)]+)\)/); if (wm) who = wm[1];
              if (/— (work started|resumed)/.test(x)) { if (!run) run = t; }
              else if (/— (paused|finished)/.test(x)) { if (run) { total += Math.max(0, t - run); run = 0; } if (/— finished/.test(x)) doneAt = t; }
            });
          } else {
            const ps = parts.filter(p => p.order_id === r.id && p.started_at);
            who = [...new Set(parts.filter(p => p.order_id === r.id && p.person).map(p => p.person))].join(' + ');
            if (ps.length && ps.every(p => p.status === 'done')) { const first = Math.min(...ps.map(p => Date.parse(p.started_at))); doneAt = Math.max(...ps.map(p => Date.parse(p.finished_at || p.started_at))); total = Math.max(0, doneAt - first); }
          }
          const pcol = col === 'machine_emb' ? 'mach_emb_person' : 'hand_emb_person';
          if (who && !r[pcol]) patch[pcol] = who;
          if (/^DONE\|/.test(r[col]) || embDoneTail(r[col]) || (!total && !doneAt)) continue;
          const pp = String(r[col]).split('|'), head = pp[0] === 'BACK' ? pp.slice(0, 3) : pp.slice(0, 2);
          while (head.length < (pp[0] === 'BACK' ? 3 : 2)) head.push('');
          patch[col] = head.join('|') + '|' + (doneAt ? fmt(doneAt) : '') + '|' + Math.round(total);
        }
        if (Object.keys(patch).length) { await sbUpdate('orders', r.id, patch); fixed++; }
      }
    }
    await cfgSet('emb_times_backfill_v2', { at: new Date().toISOString(), checked: todo.length, fixed });
    console.log('Embroidery times rebuilt for ' + fixed + ' of ' + todo.length + ' pieces');
  } catch (e) { console.error('Embroidery time backfill:', e.message); }
}
setTimeout(embTimesBackfill, 20000);
async function cfgGet(key) { const r = await sbFetch('GET', `app_config?key=eq.${encodeURIComponent(key)}&select=value&limit=1`); if (!r || !r[0]) return null; try { return JSON.parse(r[0].value); } catch (e) { return null; } }
async function cfgSet(key, val) { await sbFetch('POST', 'app_config', { key, value: JSON.stringify(val) }, { Prefer: 'resolution=merge-duplicates,return=minimal' }); }
async function cfgDel(key) { await sbFetch('DELETE', `app_config?key=eq.${encodeURIComponent(key)}`, undefined, { Prefer: 'return=minimal' }); }   // Release 112
async function devLog(entry) { const l = (await cfgGet('dev_log')) || []; l.unshift(Object.assign({ at: new Date().toISOString() }, entry)); await cfgSet('dev_log', l.slice(0, 80)); }
async function stageGet() { return (await cfgGet('dev_stage')) || { files: {} }; }
async function stageSet(s) { await cfgSet('dev_stage', s); }
const stKey = (target, path) => target + ':' + path;
// ---- checks (nothing is staged unless it passes) ----
function devCheck(path, text, original) {
  const ext = (path.split('.').pop() || '').toLowerCase(), errs = [], warn = [];
  if (ext === 'html' || ext === 'htm') {
    const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi; let m, i = 0;
    while ((m = re.exec(text))) { i++; if (/type=["'](?!text\/javascript)/i.test(m[1])) continue; try { new vm.Script(m[2], { filename: 'inline-script-' + i }); } catch (e) { errs.push('inline script #' + i + ': ' + e.message); } }
    if (original && /<\/html>\s*$/i.test(original.trim()) && !/<\/html>\s*$/i.test(text.trim())) errs.push('the file no longer ends with </html>');
  } else if (ext === 'js' || ext === 'cjs') {
    if (/^\s*(import|export)\s/m.test(text)) warn.push('ES module — not syntax-checked');
    else { try { new vm.Script('(function(require,module,exports,__dirname,__filename){' + text + '\n})', { filename: path }); } catch (e) { errs.push(e.message); } }
    if (path === DEV.ghServer) ["app.all('/api'", 'app.listen', 'function routeAction', 'function checkPermission', "app.post('/devmcp/"].forEach(x => { if (text.indexOf(x) === -1) errs.push('server.js would lose ' + x + ' — that would break the server or this connector'); });
  } else if (ext === 'json' || ext === 'webmanifest') {
    try { const o = JSON.parse(text); if (/(^|\/)package\.json$/.test(path) && (!o.dependencies || !o.dependencies.express)) errs.push('package.json must keep its dependencies (express is missing)'); } catch (e) { errs.push('JSON: ' + e.message); }
  } else if (ext === 'css') {
    if ((text.match(/{/g) || []).length !== (text.match(/}/g) || []).length) errs.push('CSS braces do not balance');
  } else if (ext === 'php') {
    if (!/^\s*<\?php/.test(text) && original && /^\s*<\?php/.test(original)) errs.push('PHP file lost its opening <?php');
    warn.push('PHP is not fully syntax-checked — test the page after publishing');
  }
  return { errs, warn };
}
const DEV_BANNER = '<div id="dev-preview-banner" style="position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#B42318;color:#fff;font:600 13px system-ui;padding:6px 12px;text-align:center">PREVIEW — not live yet. Actions here still change real orders.</div>';
const isTrackerPage = abs => abs === DEV.liveDir + '/index.html';
function devConfigured(target) {
  if (target === 'host' && !(DEV.cpHost && DEV.cpUser && DEV.cpToken && DEV.liveDir)) return 'HostGator is not configured (CPANEL_HOST, CPANEL_USER, CPANEL_TOKEN, CPANEL_TRACKER_DIR).';
  if (target === 'repo' && !(DEV.ghToken && DEV.ghRepo)) return 'GitHub is not configured (GITHUB_TOKEN, GITHUB_REPO).';
  if (target === 'db' && !(DEV.sbToken && DEV.sbRef)) return 'Supabase SQL is not configured (SUPABASE_ACCESS_TOKEN).';
  return null;
}
async function devLive(target, p) { return target === 'host' ? await cpTryRead(p) : ((await ghRead(p)) || {}).content || null; }
async function devCurrent(target, p, source) {
  const st = await stageGet(), s = st.files[stKey(target, p)];
  if (source !== 'live' && s) { if (s.content == null) throw new Error('This file is staged for deletion.'); return { content: s.content, from: 'staged' }; }
  const c = await devLive(target, p); if (c == null) throw new Error('File not found: ' + p);
  return { content: c, from: 'live' };
}
async function devStage(target, p, content, summary) {
  const st = await stageGet(), k = stKey(target, p);
  if (!st.files[k]) { const live = await devLive(target, p); st.files[k] = { target, path: p, base: live == null ? null : devSha(live), notes: [] }; }
  st.files[k].content = content; st.files[k].notes.push(summary); st.files[k].at = new Date().toISOString();
  await stageSet(st);
  if (target === 'host' && isTrackerPage(p) && content != null) await cpWrite(DEV.previewDir + '/index.html', content.replace(/<body([^>]*)>/i, m => m + DEV_BANNER));
  await devLog({ action: content == null ? 'stage-delete' : 'stage', target, path: p, summary });
}

function buildDevMcpServer() {
  const server = new McpServer({ name: 'aeon-tracker-dev', version: '2.0.0' }, { instructions:
    'You can change everything behind the Aeon Production Tracker: HostGator files (target "host"; "page" = the live tracker index.html), the GitHub backend repo (target "repo"; Render deploys it), and the Supabase database (SQL). ' +
    'Rules: 1) Look before you change: list/search/read. 2) Make small exact edits (edit_file) instead of rewriting files. 3) Changes are STAGED: tell the owner what changed and give the preview link for the tracker page. ' +
    '4) Call publish ONLY after the owner clearly says publish / go live. 5) After publishing repo changes, call render_status until the deploy is live; if it failed, say so and offer rollback. ' +
    '6) SQL: use db_query for reading; db_execute always does a dry run first and only runs for real with the owner\'s confirmation. Prefer additive changes (add column / table). ' +
    '7) If the server and the page must change together, stage both and publish both. 8) Never put secrets or tokens into files.' });
  const T = z.enum(['host', 'repo']).describe('"host" = HostGator file (path relative to public_html, or "page" for the tracker index.html); "repo" = GitHub backend repo file ("server" = server.js)');

  server.registerTool('dev_status', { title: 'Status', description: 'What is staged (not live yet), preview link, what is configured, and the recent change log.', inputSchema: {} }, async () => {
    const [st, log] = await Promise.all([stageGet(), cfgGet('dev_log')]);
    return mcpJson({ previewUrl: DEV.previewUrl, liveUrl: DEV.liveUrl, hostRoot: DEV.root, trackerDir: DEV.liveDir, repo: DEV.ghRepo + '@' + DEV.ghBranch,
      staged: Object.values(st.files).map(f => ({ target: f.target, path: f.path, change: f.content == null ? 'delete' : (f.base ? 'edit' : 'new file'), notes: f.notes })),
      configured: { host: devConfigured('host') || 'ok', repo: devConfigured('repo') || 'ok', db: devConfigured('db') || 'ok', render: DEV.rdKey && DEV.rdService ? 'ok' : 'health check only' },
      recent: (log || []).slice(0, 15) });
  });
  server.registerTool('list_files', { title: 'List folder', description: 'List a folder on HostGator (path relative to public_html) or in the GitHub repo.', inputSchema: { target: T, path: z.string().optional() } }, async ({ target, path }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    if (target === 'host') { const abs = path ? hostAbs(path) : DEV.root; const l = await cpGet('Fileman/list_files', { dir: abs }); return mcpJson({ dir: abs, items: (l || []).map(x => ({ name: x.file, type: x.type, size: x.size, modified: x.mtime ? new Date(x.mtime * 1000).toISOString() : '' })) }); }
    const j = await gh('GET', `/contents/${(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(DEV.ghBranch)}`);
    return mcpJson({ path: path || '/', items: (Array.isArray(j) ? j : [j]).map(x => ({ name: x.name, type: x.type, size: x.size })) });
  });
  server.registerTool('search_file', { title: 'Search in a file', description: 'Find text or /regex/ in one file; returns line numbers. Uses the staged copy if there is one.', inputSchema: { target: T, path: z.string(), pattern: z.string(), max: z.number().min(1).max(100).optional() } }, async ({ target, path, pattern, max }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    const p = target === 'host' ? hostAbs(path) : repoPath(path), cur = await devCurrent(target, p), lines = cur.content.split('\n'), out = [];
    let re = null; const m = /^\/(.+)\/([a-z]*)$/.exec(pattern); if (m) { try { re = new RegExp(m[1], m[2]); } catch (e) { return mcpJson({ error: 'Bad regex: ' + e.message }, true); } }
    for (let i = 0; i < lines.length && out.length < (max || 40); i++) if (re ? re.test(lines[i]) : lines[i].indexOf(pattern) !== -1) out.push({ line: i + 1, text: lines[i].length > 300 ? lines[i].slice(0, 300) + ' …' : lines[i] });
    return mcpJson({ path: p, from: cur.from, totalLines: lines.length, matches: out });
  });
  server.registerTool('read_file', { title: 'Read a file', description: 'Read lines (max 400 per call) with line numbers. Uses the staged copy unless source=live.', inputSchema: { target: T, path: z.string(), from_line: z.number().min(1).optional(), to_line: z.number().min(1).optional(), source: z.enum(['staged', 'live']).optional() } }, async ({ target, path, from_line, to_line, source }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    const p = target === 'host' ? hostAbs(path) : repoPath(path), cur = await devCurrent(target, p, source), lines = cur.content.split('\n');
    const a = Math.max(1, from_line || 1), b = Math.min(lines.length, Math.min(to_line || a + 199, a + 399));
    return { content: [{ type: 'text', text: `${p} (${cur.from}) lines ${a}-${b} of ${lines.length}\n` + lines.slice(a - 1, b).map((l, i) => (a + i) + '\t' + l).join('\n') }] };
  });
  server.registerTool('edit_file', { title: 'Edit a file (staged)', description: 'Exact text replacements; each old_text must appear exactly once. Syntax-checked, then STAGED (the tracker page also updates the preview). Not live until publish.',
    inputSchema: { target: T, path: z.string(), summary: z.string(), edits: z.array(z.object({ old_text: z.string().min(1), new_text: z.string() })).min(1).max(40) } }, async ({ target, path, summary, edits }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    const p = target === 'host' ? hostAbs(path) : repoPath(path), cur = await devCurrent(target, p); let text = cur.content;
    for (let i = 0; i < edits.length; i++) { const e = edits[i], n = text.split(e.old_text).length - 1; if (n !== 1) return mcpJson({ error: `Edit ${i + 1}: old_text found ${n} times (must be exactly once). Nothing was saved.`, old_text: e.old_text.slice(0, 200) }, true); text = text.replace(e.old_text, () => e.new_text); }
    const chk = devCheck(p, text, cur.content); if (chk.errs.length) return mcpJson({ error: 'Check failed — nothing was saved.', problems: chk.errs }, true);
    await devStage(target, p, text, summary);
    return mcpJson({ ok: true, staged: p, warnings: chk.warn, previewUrl: target === 'host' && isTrackerPage(p) ? DEV.previewUrl : null, next: 'Tell the owner what changed' + (target === 'host' && isTrackerPage(p) ? ' and to check the preview (Ctrl+F5)' : '') + '. Publish only when they say so.' });
  });
  server.registerTool('write_file', { title: 'Create / replace a file (staged)', description: 'Write a whole file (new files, or small files). For big existing files use edit_file. Checked, then staged.', inputSchema: { target: T, path: z.string(), content: z.string(), summary: z.string() } }, async ({ target, path, content, summary }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    const p = target === 'host' ? hostAbs(path) : repoPath(path);
    let orig = null; try { orig = (await devCurrent(target, p)).content; } catch (e) {}
    if (orig && orig.length > 20000 && content.length < orig.length * 0.6) return mcpJson({ error: 'This would replace a large file with something much smaller — use edit_file instead. Nothing was saved.' }, true);
    const chk = devCheck(p, content, orig); if (chk.errs.length) return mcpJson({ error: 'Check failed — nothing was saved.', problems: chk.errs }, true);
    await devStage(target, p, content, summary);
    return mcpJson({ ok: true, staged: p, newFile: !orig, warnings: chk.warn });
  });
  server.registerTool('delete_file', { title: 'Delete a file (staged)', description: 'Stage a file for deletion. Publish backs it up first.', inputSchema: { target: T, path: z.string(), summary: z.string() } }, async ({ target, path, summary }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    const p = target === 'host' ? hostAbs(path) : repoPath(path);
    if ((target === 'host' && isTrackerPage(p)) || (target === 'repo' && (p === DEV.ghServer || p === 'package.json'))) return mcpJson({ error: 'That file cannot be deleted — the tracker needs it.' }, true);
    await devStage(target, p, null, summary);
    return mcpJson({ ok: true, stagedDelete: p });
  });
  server.registerTool('discard', { title: 'Discard staged changes', description: 'Throw away staged (unpublished) changes — all, or one file.', inputSchema: { target: T.optional(), path: z.string().optional() } }, async ({ target, path }) => {
    const st = await stageGet();
    if (target && path) delete st.files[stKey(target, target === 'host' ? hostAbs(path) : repoPath(path))]; else st.files = {};
    await stageSet(st);
    if (!devConfigured('host')) { try { const live = await cpRead(DEV.liveDir + '/index.html'); const pg = st.files[stKey('host', DEV.liveDir + '/index.html')]; await cpWrite(DEV.previewDir + '/index.html', ((pg && pg.content) || live).replace(/<body([^>]*)>/i, m => m + DEV_BANNER)); } catch (e) {} }
    await devLog({ action: 'discard', target: target || 'all', path: path || '' });
    return mcpJson({ ok: true, stillStaged: Object.keys(st.files) });
  });
  server.registerTool('publish', { title: 'Publish (go live)', description: 'Make ALL staged changes live. ONLY after the owner explicitly says publish / go live. HostGator files are backed up first; repo files go in one GitHub commit (Render redeploys).',
    inputSchema: { confirmed_by_owner: z.literal(true), note: z.string().optional(), force: z.boolean().optional().describe('Overwrite files that someone else changed after they were staged') } }, async ({ note, force }) => {
    const st = await stageGet(), files = Object.values(st.files);
    if (!files.length) return mcpJson({ error: 'Nothing is staged.' }, true);
    // safety: nobody changed the live files since staging
    const conflicts = [];
    for (const f of files) { const live = await devLive(f.target, f.path); const now = live == null ? null : devSha(live); if (now !== f.base && !force) conflicts.push(f.target + ':' + f.path); }
    if (conflicts.length) return mcpJson({ error: 'These files were changed by someone else after staging (e.g. Zee uploaded a release): ' + conflicts.join(', ') + '. Discard and redo, or publish with force=true to overwrite them.' }, true);
    const out = { host: [], repo: null }, stamp = devStamp(), host = files.filter(f => f.target === 'host'), repo = files.filter(f => f.target === 'repo');
    const msg = 'Owner change: ' + (note || files.map(f => f.notes.join('; ')).join(' | ')).slice(0, 300);
    if (repo.length) {
      if (devConfigured('repo')) return mcpJson({ error: devConfigured('repo') }, true);
      out.repo = await ghCommit(repo.map(f => ({ path: f.path, content: f.content })), msg);
    }
    if (host.length) {
      if (devConfigured('host')) return mcpJson({ error: devConfigured('host') }, true);
      const bak = DEV_BAK_ROOT() + '/' + stamp, manifest = [];
      for (const f of host) {
        const live = await cpTryRead(f.path), name = f.path.replace(DEV.root + '/', '').replace(/\//g, '__');
        if (live != null) await cpWrite(bak + '/' + name, live);
        manifest.push({ path: f.path, backup: live != null ? name : null });
        if (f.content == null) await cpDelete(f.path); else await cpWrite(f.path, f.content);
        out.host.push({ path: f.path, done: f.content == null ? 'deleted' : 'uploaded' });
      }
      await cpWrite(bak + '/_manifest.json', JSON.stringify({ at: new Date().toISOString(), note: msg, files: manifest }, null, 2));
      out.hostBackup = stamp;
    }
    await stageSet({ files: {} });
    await devLog({ action: 'publish', summary: msg, hostBackup: out.hostBackup || null, commit: out.repo && out.repo.commit });
    return mcpJson(Object.assign(out, { tell: (host.length ? 'Website files are live — everyone presses Ctrl+F5 (phones: close and reopen). ' : '') + (repo.length ? 'Render is redeploying (1-3 min). Call render_status to confirm it is live.' : '') }));
  });
  server.registerTool('backups', { title: 'List backups', description: 'Earlier versions to roll back to: HostGator publish backups, or recent GitHub commits.', inputSchema: { target: T } }, async ({ target }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    if (target === 'host') { let l = []; try { l = await cpGet('Fileman/list_files', { dir: DEV_BAK_ROOT() }); } catch (e) {} return mcpJson({ backups: (l || []).filter(x => x.type === 'dir').map(x => x.file).sort().reverse().slice(0, 30) }); }
    const c = await gh('GET', `/commits?sha=${encodeURIComponent(DEV.ghBranch)}&per_page=20`);
    return mcpJson({ commits: c.map(x => ({ sha: x.sha, date: x.commit.author.date, message: x.commit.message.split('\n')[0] })) });
  });
  server.registerTool('rollback', { title: 'Roll back', description: 'Restore a HostGator backup (folder name from backups) or put the whole repo back to an earlier commit. Only when the owner asks.', inputSchema: { target: T, to: z.string(), confirmed_by_owner: z.literal(true) } }, async ({ target, to }) => {
    const nc = devConfigured(target); if (nc) return mcpJson({ error: nc }, true);
    if (target === 'host') {
      if (!/^[\w-]+$/.test(to)) return mcpJson({ error: 'Use a backup name from backups.' }, true);
      const dir = DEV_BAK_ROOT() + '/' + to, man = JSON.parse(await cpRead(dir + '/_manifest.json')), safe = DEV_BAK_ROOT() + '/' + devStamp() + '-before-rollback', done = [];
      for (const f of man.files) {
        const cur = await cpTryRead(f.path); if (cur != null) await cpWrite(safe + '/' + f.path.replace(DEV.root + '/', '').replace(/\//g, '__'), cur);
        if (f.backup) { await cpWrite(f.path, await cpRead(dir + '/' + f.backup)); done.push(f.path + ' restored'); }
        else if (cur != null) { await cpDelete(f.path); done.push(f.path + ' removed (it was new)'); }
      }
      await devLog({ action: 'rollback', target, ref: to });
      return mcpJson({ ok: true, done, currentSavedAs: safe.split('/').pop(), tell: 'Everyone presses Ctrl+F5.' });
    }
    const old = await gh('GET', `/git/commits/${encodeURIComponent(to)}`), ref = await gh('GET', `/git/ref/heads/${encodeURIComponent(DEV.ghBranch)}`);
    const cm = await gh('POST', '/git/commits', { message: 'Rollback to ' + to.slice(0, 7), tree: old.tree.sha, parents: [ref.object.sha] });
    await gh('PATCH', `/git/refs/heads/${encodeURIComponent(DEV.ghBranch)}`, { sha: cm.sha });
    await devLog({ action: 'rollback', target, ref: to });
    return mcpJson({ ok: true, commit: cm.sha, tell: 'Render is redeploying the earlier version. Call render_status.' });
  });
  server.registerTool('render_status', { title: 'Server deploy status', description: 'Is the backend up, and how did the latest Render deploy go.', inputSchema: {} }, async () => {
    const out = {};
    try { const r = await fetch(DEV.backend + '/health'); out.health = r.ok ? 'up' : 'HTTP ' + r.status; } catch (e) { out.health = 'down: ' + e.message; }
    if (DEV.rdKey && DEV.rdService) {
      try { const r = await fetch(`https://api.render.com/v1/services/${DEV.rdService}/deploys?limit=3`, { headers: { Authorization: 'Bearer ' + DEV.rdKey, Accept: 'application/json' } }); const j = await r.json(); out.deploys = (j || []).map(x => x.deploy || x).map(d => ({ status: d.status, commit: d.commit && d.commit.id && d.commit.id.slice(0, 7), message: d.commit && d.commit.message, started: d.createdAt, finished: d.finishedAt })); } catch (e) { out.deploys = 'Render API error: ' + e.message; }
    } else out.deploys = 'RENDER_API_KEY / RENDER_SERVICE_ID not set — only the health check is available.';
    out.note = 'This connector runs on the same server: while Render switches versions it can be unavailable for a minute.';
    return mcpJson(out);
  });
  server.registerTool('db_query', { title: 'Database: read', description: 'Run ONE read-only SQL statement (SELECT / WITH / EXPLAIN / SHOW) on Supabase. Max 200 rows returned — add LIMIT.', inputSchema: { sql: z.string() } }, async ({ sql }) => {
    const nc = devConfigured('db'); if (nc) return mcpJson({ error: nc }, true);
    const q = sql.trim().replace(/;\s*$/, '');
    if (q.indexOf(';') !== -1) return mcpJson({ error: 'One statement only.' }, true);
    if (!/^(select|with|explain|show)\b/i.test(q) || /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|comment|vacuum|copy)\b/i.test(q.replace(/'[^']*'/g, ''))) return mcpJson({ error: 'db_query is read-only. Use db_execute for changes.' }, true);
    const rows = await sbSql(q);
    return mcpJson({ rows: Array.isArray(rows) ? rows.slice(0, 200) : rows, truncated: Array.isArray(rows) && rows.length > 200 });
  });
  server.registerTool('db_execute', { title: 'Database: change', description: 'Change the database (add column, create table, update rows …). ALWAYS first call with run=false (dry run: executed inside a transaction and rolled back — shows errors without changing anything). ' +
    'Then show the owner the SQL and the dry-run result, and call again with run=true and confirmed_by_owner=true. DROP / TRUNCATE / DELETE / UPDATE first copy the affected table into a _bak_ table.',
    inputSchema: { sql: z.string(), summary: z.string(), run: z.boolean(), confirmed_by_owner: z.boolean().optional() } }, async ({ sql, summary, run, confirmed_by_owner }) => {
    const nc = devConfigured('db'); if (nc) return mcpJson({ error: nc }, true);
    const q = sql.trim().replace(/;\s*$/, ''), bare = q.replace(/'[^']*'/g, '');
    if (/\b(drop\s+(database|schema)|pg_terminate|alter\s+role|create\s+role|drop\s+role)\b/i.test(bare)) return mcpJson({ error: 'Not allowed from the chat (database / schema / roles).' }, true);
    if (/\b(begin|commit|rollback)\b\s*;/i.test(bare)) return mcpJson({ error: 'Do not include BEGIN/COMMIT — the tool wraps the SQL in a transaction itself.' }, true);
    if (/\bdelete\s+from\s+[\w."]+\s*(;|$)/i.test(bare) || /\bupdate\s+[\w."]+\s+set\b(?![\s\S]*\bwhere\b)/i.test(bare)) return mcpJson({ error: 'DELETE/UPDATE without WHERE would hit every row — add a WHERE clause.' }, true);
    try { await sbSql('begin;\n' + q + ';\nrollback;'); }
    catch (e) { return mcpJson({ dryRun: 'FAILED — nothing was changed', error: e.message }, true); }
    if (!run) return mcpJson({ dryRun: 'OK — the SQL runs without errors (nothing was changed).', next: 'Show the owner the SQL and ask to confirm, then call again with run=true and confirmed_by_owner=true.' });
    if (confirmed_by_owner !== true) return mcpJson({ error: 'confirmed_by_owner must be true for a real run.' }, true);
    const tables = [...new Set([...bare.matchAll(/\b(?:drop\s+table(?:\s+if\s+exists)?|truncate(?:\s+table)?|delete\s+from|update|alter\s+table(?:\s+if\s+exists)?)\s+("?[\w]+"?(?:\."?[\w]+"?)?)/gi)].map(m => m[1].replace(/"/g, '')))]
      .filter(t => /\b(drop|truncate|delete|update)\b/i.test(bare) || /drop\s+column/i.test(bare));
    const snaps = [];
    for (const t of tables) { const name = '_bak_' + t.replace(/^public\./, '').replace(/\W/g, '_') + '_' + devStamp().replace('-', '_'); try { await sbSql(`create table public.${name} as table ${t.includes('.') ? t : 'public.' + t};`); snaps.push(name); } catch (e) { return mcpJson({ error: 'Could not back up ' + t + ' first (' + e.message + ') — nothing was changed.' }, true); } }
    let res; try { res = await sbSql('begin;\n' + q + ';\ncommit;'); } catch (e) { return mcpJson({ error: 'Failed — the transaction was rolled back, nothing changed. ' + e.message, backups: snaps }, true); }
    await devLog({ action: 'sql', summary, sql: q.slice(0, 1000), backups: snaps });
    return mcpJson({ ok: true, result: Array.isArray(res) ? res.slice(0, 50) : res, backupTables: snaps, note: snaps.length ? 'Copies of the affected tables were saved as ' + snaps.join(', ') + ' — they can be dropped later once everything is fine.' : '' });
  });
  return server;
}
app.post('/devmcp/:key', async (req, res) => {
  if (!DEV.key || DEV.key.length < 24 || req.params.key !== DEV.key) return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => transport.close());
    const s = buildDevMcpServer();
    await s.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('Dev MCP error:', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error: ' + err.message }, id: null });
  }
});

app.post('/mcp/:apiKey', async (req, res) => {
  if (!API_KEY || req.params.apiKey !== API_KEY) {
    return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  }
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => transport.close());
    const mcpServer = buildMcpServer();
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP error:', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

// ============================================================
// Release 105: CEO connector (MCP) - Production Tracker + Fabric & SKU register + FUSS in one link.
// Add in Claude as a custom connector:  https://<render-app>/ceo-mcp/<CEO_MCP_KEY>
// Env on Render: CEO_MCP_KEY (24+ random letters/numbers). Reports read everything; three small actions:
// add an internal note to an order, set / clear urgent, confirm a SKU's fabrics in FUSS.
// ============================================================
const CEO_KEY = (process.env.CEO_MCP_KEY || '').trim();
const CEO_TZ = '+03:00';   // Kuwait
let _ceoCache = { at: 0, rows: null, info: null };
async function ceoOrders(force) {
  if (!force && _ceoCache.rows && Date.now() - _ceoCache.at < 60000) return _ceoCache;
  const recs = (await sbSelectAll('orders', 'id')).filter(r => !isBlankOrder_(r));
  let info = new Map(); try { info = await getAtelierLineInfoMap(); } catch (e) {}
  _ceoCache = { at: Date.now(), rows: recs, info };
  return _ceoCache;
}
function ceoDate(v) {
  if (!v) return null;
  const s = String(v).trim(), m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[,\s]+(\d{1,2}):(\d{2}))?/);
  if (m) return new Date(`${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}T${(m[4] || '0').padStart(2, '0')}:${m[5] || '00'}:00${CEO_TZ}`);
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00' + CEO_TZ : s); return isNaN(d) ? null : d;
}
const ceoKwDay = d => d ? new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10) : null;
const ceoDays = (a, b) => (a && b) ? Math.round((b - a) / 864e5 * 10) / 10 : null;
function ceoRange(from, to, defDays) {
  const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const t = ok(to) ? to : ceoKwDay(new Date()), f = ok(from) ? from : ceoKwDay(new Date(Date.now() - (defDays || 30) * 864e5));
  return { from: f, to: t, a: new Date(f + 'T00:00:00' + CEO_TZ), b: new Date(new Date(t + 'T00:00:00' + CEO_TZ).getTime() + 864e5) };
}
const ceoEmbRed = v => /^(RED|NEED|RCVD|WORK|PAUSE|SENT|READY|TRANSIT)[|:]/.test(v || '');
function ceoStage(r, inf) {
  if (r.cleanup_at) return 'Removed (cleanup)';
  if (r.is_done) return 'Done';
  if (/^Ready Made/i.test(r.fabric_status || '')) return 'Ready-made (awaiting supervisor)';
  if (inf && inf.qc) return 'In QC';
  if (ceoEmbRed(r.machine_emb)) return 'Machine embroidery';
  if (ceoEmbRed(r.hand_emb)) return 'Hand embroidery';
  if (r.tailor) return (inf && inf.paused) ? 'With tailor (paused)' : 'With tailor';
  if (r.master) return 'With master (cutting)';
  if (r.fabric_status === 'Not Available') return 'No fabric';
  if (!r.fabric_status) return 'Fabric not checked';
  return 'Fabric ready - waiting for master';
}
const CEO_STAGES = ['Fabric not checked', 'No fabric', 'Fabric ready - waiting for master', 'With master (cutting)', 'Machine embroidery', 'Hand embroidery', 'With tailor', 'With tailor (paused)', 'In QC', 'Ready-made (awaiting supervisor)', 'Done', 'Removed (cleanup)'];
function ceoLine(r, inf, full) {
  const created = ceoDate(r.created_at), done = ceoDate(r.done_at), now = new Date();
  const o = { orderNo: r.order_no, sku: r.sku, stage: ceoStage(r, inf), garment: r.garment_type || null, orderType: r.order_type || null,
    urgent: !!r.urgent, dueDate: r.urgent_due_date || null, master: r.master || null, tailor: r.tailor || null,
    machineEmbroidery: r.machine_emb ? embLabel(r.machine_emb) : null, handEmbroidery: r.hand_emb ? embLabel(r.hand_emb) : null,
    created: created ? created.toISOString() : null, done: done ? done.toISOString() : null,
    ageDays: created ? ceoDays(created, done || now) : null };
  if (inf && inf.ms) o.tailorWorkHours = Math.round(inf.ms / 36e5 * 10) / 10;
  if (r.urgent && r.urgent_due_date && !r.is_done && ceoKwDay(now) > r.urgent_due_date) o.overdue = true;
  if (full) Object.assign(o, { fabricStatus: r.fabric_status || null, fabricName: r.fabric_name || null, fabricSource: r.fabric_source || null,
    masterAssigned: r.master_assigned_at || null, tailorAssigned: r.tailor_assigned_at || null, machEmbPerson: r.mach_emb_person || null, handEmbPerson: r.hand_emb_person || null,
    size: r.size || null, notes: r.notes || null, reworkNote: r.rework_note || null, cleanupNote: r.cleanup_note || null });
  return o;
}
const ceoNorm = x => String(x || '').trim().toLowerCase().replace(/\s+/g, '').replace(/^#/, '');
const ceoBase = x => ceoNorm(x).split(/[-_\/]+/)[0];
async function ceoRegister() { const inv = await doGetFabricInventory(); if (!_fabRegRaw) throw new Error(inv.error || 'Could not read the Fabric & SKU register.'); return _fabRegRaw; }
function ceoFuss(reg, open) {
  const st = { approved: 0, pending: 0, ask: 0, none: 0, unchecked: 0 }, missing = [], updated = [];
  const bySku = {};
  (reg.skus || []).forEach(s => {
    const k = s.fabric_status === 'approved' || s.fabric_status === 'pending' || s.fabric_status === 'ask' || s.fabric_status === 'none' ? s.fabric_status : 'unchecked';
    st[k]++; bySku[ceoNorm(s.sku)] = s;
    if (s.fabric_missing) missing.push({ sku: s.sku, parts: String(s.fabric_missing).split(',').filter(Boolean) });
    if (s.ext_change_at) updated.push({ sku: s.sku, at: s.ext_change_at });
  });
  const res = { skuSheets: (reg.skus || []).length, status: { approved: st.approved, pending: st.pending, askKrishna: st.ask, noFabric: st.none, notChecked: st.unchecked },
    decided: st.approved + st.pending + st.ask + st.none, noBarcodeParts: missing.length, updatedInTrackerOrRegister: updated.length };
  if (open) {
    const block = {}; open.forEach(r => { if (r.master) return; const s = bySku[ceoNorm(r.sku)] || bySku[ceoBase(r.sku)]; const k = s ? (s.fabric_status || 'not checked') : 'no SKU sheet'; if (k !== 'approved') (block[k] = block[k] || []).push(r.order_no + ' / ' + r.sku); });
    res.openOrdersNotApprovedInFuss = Object.fromEntries(Object.entries(block).map(([k, v]) => [k, { lines: v.length, examples: v.slice(0, 15) }]));
  }
  return { summary: res, missing, updated };
}
function ceoText(obj) { return mcpJson(obj); }
function buildCeoMcpServer() {
  const server = new McpServer({ name: 'aeon-ceo', title: 'AEON - Production, Fabrics & FUSS', version: '1.0.0' }, {
    instructions: 'AEON Abaya operations for the CEO. Three systems in one: the Production Tracker (orders, stages, masters, tailors, embroidery, QC), the Fabric & SKU register (fabric stock, what was taken out, each SKU\'s fabrics) and FUSS (which SKUs have their fabrics approved). Start with business_overview. Dates are Kuwait time (YYYY-MM-DD). Answer in plain business language, never show internal ids unless asked. Actions (add_order_note, set_urgent, confirm_sku_fabrics) change live data: say exactly what will change and get a clear yes first.' });
  const RO = { readOnlyHint: true, openWorldHint: false };

  server.registerTool('business_overview', { title: 'Business overview', annotations: RO,
    description: 'One snapshot of the whole operation: open order lines by production stage, urgent and overdue lines, lines finished in the last 7 and 30 days, average days from order to done, the oldest open lines, FUSS fabric approval progress, open lines blocked because their SKU is not approved in FUSS, and fabric stock totals. Start here.',
    inputSchema: {} }, async () => {
    const { rows, info } = await ceoOrders();
    const now = new Date(), d7 = now - 7 * 864e5, d30 = now - 30 * 864e5;
    const open = rows.filter(r => !r.is_done && !r.cleanup_at), stages = {};
    rows.forEach(r => { const s = ceoStage(r, info.get((r.order_no || '') + '|' + (r.sku || ''))); if (s !== 'Done' && s !== 'Removed (cleanup)') stages[s] = (stages[s] || 0) + 1; });
    const done = rows.filter(r => r.is_done && !r.cleanup_at), done30 = done.filter(r => { const d = ceoDate(r.done_at); return d && d >= d30; });
    const leads = done30.map(r => ceoDays(ceoDate(r.created_at), ceoDate(r.done_at))).filter(x => x != null && x >= 0).sort((a, b) => a - b);
    const urgent = open.filter(r => r.urgent), overdue = urgent.filter(r => r.urgent_due_date && ceoKwDay(now) > r.urgent_due_date);
    const oldest = open.map(r => ({ r, c: ceoDate(r.created_at) })).filter(x => x.c).sort((a, b) => a.c - b.c).slice(0, 10)
      .map(x => ceoLine(x.r, info.get((x.r.order_no || '') + '|' + (x.r.sku || ''))));
    const out = { asOf: now.toISOString(), production: {
      openLines: open.length, byStage: Object.fromEntries(CEO_STAGES.filter(s => stages[s]).map(s => [s, stages[s]])),
      urgentOpen: urgent.length, urgentOverdue: overdue.map(r => ({ orderNo: r.order_no, sku: r.sku, dueDate: r.urgent_due_date, stage: ceoStage(r, info.get((r.order_no || '') + '|' + (r.sku || ''))) })),
      finishedLast7Days: done.filter(r => { const d = ceoDate(r.done_at); return d && d >= d7; }).length, finishedLast30Days: done30.length,
      averageDaysOrderToDoneLast30: leads.length ? Math.round(leads.reduce((a, b) => a + b, 0) / leads.length * 10) / 10 : null,
      medianDaysOrderToDoneLast30: leads.length ? leads[Math.floor(leads.length / 2)] : null, oldestOpenLines: oldest } };
    try {
      const reg = await ceoRegister();
      out.fuss = ceoFuss(reg, open).summary;
      const fabs = (reg.fabrics || []).filter(f => (f.category || 'fabric') === 'fabric');
      out.fabricStock = { stockItems: fabs.length, totalMetres: Math.round(fabs.reduce((n, f) => n + (Number(f.stock) || 0), 0)), itemsAtZero: fabs.filter(f => !(Number(f.stock) > 0)).length, itemsUnder5m: fabs.filter(f => Number(f.stock) > 0 && Number(f.stock) < 5).length };
    } catch (e) { out.registerError = e.message; }
    return ceoText(out);
  });

  server.registerTool('find_orders', { title: 'Find order lines', annotations: RO,
    description: 'List production order lines with filters: text (order number or SKU), stage, person (master, tailor or embroidery person), urgent only, overdue only, and created / finished date ranges. Open lines only unless include_done is true. Newest first.',
    inputSchema: { query: z.string().optional().describe('Part of an order number or SKU'), stage: z.enum(CEO_STAGES).optional(),
      person: z.string().optional().describe('Master, tailor or embroidery person name (part of the name is fine)'), urgent_only: z.boolean().optional(), overdue_only: z.boolean().optional(),
      include_done: z.boolean().optional(), created_from: z.string().optional().describe('YYYY-MM-DD'), created_to: z.string().optional(), done_from: z.string().optional(), done_to: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional() } }, async (p) => {
    const { rows, info } = await ceoOrders();
    const q = ceoNorm(p.query), who = String(p.person || '').trim().toLowerCase(), today = ceoKwDay(new Date());
    const cr = (p.created_from || p.created_to) ? ceoRange(p.created_from || '2000-01-01', p.created_to) : null, dr = (p.done_from || p.done_to) ? ceoRange(p.done_from || '2000-01-01', p.done_to) : null;
    const list = rows.filter(r => {
      const inf = info.get((r.order_no || '') + '|' + (r.sku || '')), st = ceoStage(r, inf);
      if (!p.include_done && !p.stage && !dr && (r.is_done || r.cleanup_at)) return false;
      if (p.stage && st !== p.stage) return false;
      if (q && !(ceoNorm(r.order_no).includes(q) || ceoNorm(r.sku).includes(q))) return false;
      if (who && ![r.master, r.tailor, r.mach_emb_person, r.hand_emb_person].some(x => String(x || '').toLowerCase().includes(who))) return false;
      if (p.urgent_only && !r.urgent) return false;
      if (p.overdue_only && !(r.urgent && r.urgent_due_date && !r.is_done && today > r.urgent_due_date)) return false;
      if (cr) { const d = ceoDate(r.created_at); if (!d || d < cr.a || d >= cr.b) return false; }
      if (dr) { const d = ceoDate(r.done_at); if (!d || d < dr.a || d >= dr.b || r.cleanup_at) return false; }
      return true;
    }).sort((a, b) => b.id - a.id);
    const max = p.limit || 50;
    return ceoText({ matches: list.length, shown: Math.min(max, list.length), lines: list.slice(0, max).map(r => ceoLine(r, info.get((r.order_no || '') + '|' + (r.sku || '')))) });
  });

  server.registerTool('order_details', { title: 'One order, everything', annotations: RO,
    description: 'Everything about one order number: every line with stage, people, dates and notes; the order timeline; each SKU\'s fabrics from the register (codes, metres per piece, stock, FUSS status); and the fabric actually taken out of stock for this order.',
    inputSchema: { order_no: z.string().describe('Order number, e.g. 17260') } }, async ({ order_no }) => {
    const no = String(order_no).trim().replace(/^#/, '');
    const recs = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(no)}&select=*&order=id.asc`)) || [];
    if (!recs.length) return ceoText({ found: false, orderNo: no, note: 'No line with this order number in the tracker.' });
    const info = new Map(); for (const r of recs) { try { info.set(r.sku, await getOrderLineInfo(r.order_no, r.sku)); } catch (e) {} }
    let events = []; try { events = (await sbFetch('GET', `order_events?order_no=eq.${encodeURIComponent(no)}&select=at,kind,text,actor,sku&order=at.asc&limit=300`)) || []; } catch (e) {}
    const skus = {}; for (const s of [...new Set(recs.map(r => r.sku).filter(Boolean))]) { try { const d = await doSkuFabrics({ sku: s }); skus[s] = d.found ? { fussStatus: d.status || 'not checked', noBarcode: d.missing, fabrics: d.lines.map(l => ({ part: l.part, code: l.code || null, qr: l.id, name: [l.name, l.color].filter(Boolean).join(' '), metresPerPiece: l.qty, unit: l.unit, inStock: l.stock })) } : { note: 'No SKU sheet in the register' }; } catch (e) { skus[s] = { error: e.message }; } }
    let taken = null; try { const j = await fabRegCall('GET', { resource: 'history', action: 'order_uses', orders: no }); taken = (j.uses || []).map(u => ({ at: u.at, sku: u.sku || null, fabric: (u.code ? u.code + ' ' : '') + u.name, metres: u.qty, unit: u.unit, note: u.note || null })); } catch (e) { taken = 'Needs register update 54'; }
    return ceoText({ found: true, orderNo: no, lines: recs.map(r => ceoLine(r, info.get(r.sku), true)), timeline: events.map(e => ({ at: e.at, what: e.text, by: e.actor || null, sku: e.sku || null })), skuFabrics: skus, fabricTakenOutOfStock: taken });
  });

  server.registerTool('staff_performance', { title: 'Masters, tailors and embroidery', annotations: RO,
    description: 'For a date range (default last 30 days): per cutting master the lines given to them; per tailor the lines finished and average tailor working hours per line; per embroidery person their open lines; plus what each person has open right now.',
    inputSchema: { from: z.string().optional().describe('YYYY-MM-DD'), to: z.string().optional().describe('YYYY-MM-DD') } }, async ({ from, to }) => {
    const { rows, info } = await ceoOrders(); const R = ceoRange(from, to, 30);
    const inR = v => { const d = ceoDate(v); return d && d >= R.a && d < R.b; };
    const masters = {}, tailors = {}, emb = {};
    const M = n => masters[n] = masters[n] || { assignedInRange: 0, openNow: 0 };
    const T = n => tailors[n] = tailors[n] || { finishedInRange: 0, workHours: 0, openNow: 0 };
    rows.forEach(r => {
      if (r.cleanup_at) return;
      const inf = info.get((r.order_no || '') + '|' + (r.sku || ''));
      if (r.master) { if (inR(r.master_assigned_at)) M(r.master).assignedInRange++; if (!r.is_done && !r.tailor) M(r.master).openNow++; }
      if (r.tailor) { if (r.is_done && inR(r.done_at)) { T(r.tailor).finishedInRange++; T(r.tailor).workHours += (inf && inf.ms || 0) / 36e5; } if (!r.is_done) T(r.tailor).openNow++; }
      [['machine', r.mach_emb_person, r.machine_emb], ['hand', r.hand_emb_person, r.hand_emb]].forEach(([k, who, v]) => { if (who && ceoEmbRed(v) && !r.is_done) { const e = emb[who] = emb[who] || { machineOpen: 0, handOpen: 0 }; e[k + 'Open']++; } });
    });
    Object.values(tailors).forEach(t => { t.avgHoursPerLine = t.finishedInRange ? Math.round(t.workHours / t.finishedInRange * 10) / 10 : null; t.workHours = Math.round(t.workHours * 10) / 10; });
    const sortBy = (o, k) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1][k] - a[1][k]));
    return ceoText({ from: R.from, to: R.to, masters: sortBy(masters, 'assignedInRange'), tailors: sortBy(tailors, 'finishedInRange'), embroidery: emb });
  });

  server.registerTool('fabric_stock', { title: 'Fabric stock and shortages', annotations: RO,
    description: 'Fabric & SKU register stock: search by name, code, type or colour; or list low items. Also shows how many metres the open, not-yet-cut tracker lines need of each item (from each SKU\'s fabrics) and flags shortages.',
    inputSchema: { search: z.string().optional().describe('Name, code, type or colour'), low_below: z.number().optional().describe('Only items with less than this many metres'), shortages_only: z.boolean().optional(), limit: z.number().int().min(1).max(300).optional() } }, async (p) => {
    const reg = await ceoRegister(), inv = await doGetFabricInventory(); const { rows } = await ceoOrders();
    const need = {}, lines = {};
    rows.filter(r => !r.is_done && !r.cleanup_at && !r.master).forEach(r => { const ls = inv.skus[ceoNorm(r.sku)] || inv.skus[ceoBase(r.sku)] || []; ls.forEach(l => { need[l.id] = (need[l.id] || 0) + l.need; lines[l.id] = (lines[l.id] || 0) + 1; }); });
    const q = String(p.search || '').toLowerCase();
    let list = (reg.fabrics || []).map(f => { const n = Math.round((need[f.id] || 0) * 100) / 100, s = Number(f.stock) || 0;
      return { code: f.code || null, qr: Number(f.id), name: f.name, colour: f.color_name || null, type: f.fabric_type || null, category: f.category || 'fabric', inStock: s, unit: f.unit || 'm', shelf: f.storage_location || null,
        neededByOpenUncutLines: n || 0, openLinesUsingIt: lines[f.id] || 0, short: n > s ? Math.round((n - s) * 100) / 100 : 0 }; });
    if (q) list = list.filter(f => [f.code, f.name, f.colour, f.type, String(f.qr)].some(x => String(x || '').toLowerCase().includes(q)));
    if (p.low_below != null) list = list.filter(f => f.inStock < p.low_below);
    if (p.shortages_only) list = list.filter(f => f.short > 0);
    list.sort((a, b) => b.short - a.short || b.neededByOpenUncutLines - a.neededByOpenUncutLines || a.inStock - b.inStock);
    const max = p.limit || 60;
    return ceoText({ items: list.length, shortages: list.filter(f => f.short > 0).length, shown: Math.min(max, list.length), stock: list.slice(0, max) });
  });

  server.registerTool('fabric_issued', { title: 'Fabric issued to masters', annotations: RO,
    description: 'For a date range (default last 30 days): every line given to a cutting master with the SKU\'s fabrics and metres, and the fabric taken out of stock in the register; with totals per master and per fabric.',
    inputSchema: { from: z.string().optional(), to: z.string().optional(), master: z.string().optional(), rows_limit: z.number().int().min(0).max(500).optional() } }, async (p) => {
    const R = ceoRange(p.from, p.to, 30);
    const d = await doIssuedReport({ from: R.from, to: R.to });
    if (!d.success) return ceoText({ error: d.error }, true);
    let rows = d.rows || []; if (p.master) rows = rows.filter(r => String(r.master || '').toLowerCase().includes(p.master.toLowerCase()));
    const byM = {}, byF = {};
    rows.forEach(r => { const m = byM[r.master || '-'] = byM[r.master || '-'] || { lines: 0, metresTakenOut: 0 }; m.lines++;
      (r.stock || r.uses || []).forEach(u => { const q = Number(u.qty || u.metres) || 0; m.metresTakenOut += q; const k = ((u.code ? u.code + ' ' : '') + (u.name || '')).trim() || '?'; byF[k] = Math.round(((byF[k] || 0) + q) * 100) / 100; }); });
    Object.values(byM).forEach(m => { m.metresTakenOut = Math.round(m.metresTakenOut * 100) / 100; });
    return ceoText({ from: R.from, to: R.to, lines: rows.length, perMaster: byM, metresPerFabric: Object.fromEntries(Object.entries(byF).sort((a, b) => b[1] - a[1])), rows: rows.slice(0, p.rows_limit == null ? 100 : p.rows_limit), note: d.regError || undefined });
  });

  server.registerTool('fuss_progress', { title: 'FUSS fabric approval progress', annotations: RO,
    description: 'FUSS (fabric selection for every SKU): how many SKU sheets are approved, pending, ask Krishna, no fabric or not checked; parts still without a barcode; SKUs changed in the tracker/register waiting for review; and open tracker lines not yet cut whose SKU is not approved.',
    inputSchema: { list: z.enum(['none', 'pending', 'ask', 'no_barcode', 'updated', 'not_checked']).optional().describe('Also list the SKUs in this group') } }, async ({ list }) => {
    const reg = await ceoRegister(); const { rows } = await ceoOrders();
    const f = ceoFuss(reg, rows.filter(r => !r.is_done && !r.cleanup_at));
    const out = Object.assign({}, f.summary);
    if (list === 'no_barcode') out.list = f.missing.slice(0, 300);
    else if (list === 'updated') out.list = f.updated.slice(0, 300);
    else if (list && list !== 'none') { const want = list === 'not_checked' ? '' : list; out.list = (reg.skus || []).filter(s => (s.fabric_status || '') === want).slice(0, 300).map(s => ({ sku: s.sku, name: s.name || null, note: s.fabric_note || null, at: s.fabric_checked_at || null })); }
    return ceoText(out);
  });

  server.registerTool('sku_fabrics', { title: 'One SKU\'s fabrics', annotations: RO,
    description: 'The fabrics of one SKU from the register (main, secondary, lining, piping, pleats...): code, metres per piece, stock now, alternatives, FUSS status and parts without a barcode.',
    inputSchema: { sku: z.string() } }, async ({ sku }) => ceoText(await doSkuFabrics({ sku })));

  server.registerTool('online_orders', { title: 'Online orders waiting', annotations: RO,
    description: 'Shop orders (Shopify / Dousideh) that are not fulfilled yet: count per store, how many are not in the production tracker, and the oldest ones.',
    inputSchema: { limit: z.number().int().min(1).max(100).optional() } }, async ({ limit }) => {
    const d = await doShopList({});
    if (!d.success) return ceoText({ error: d.error }, true);
    const open = (d.orders || []).filter(o => !o.cancelledAt && !o.closed && o.ful !== 'FULFILLED');
    const per = {}; open.forEach(o => { const s = per[o.storeName || o.store] = per[o.storeName || o.store] || { unfulfilled: 0, notInTracker: 0 }; s.unfulfilled++; if (!(o.trk || []).length) s.notInTracker++; });
    const oldest = open.slice().sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(0, limit || 20)
      .map(o => ({ order: o.name, store: o.storeName, created: o.createdAt, ageDays: ceoDays(new Date(o.createdAt), new Date()), inTracker: (o.trk || []).length ? ((o.trk.every(t => t.done) ? 'done' : 'in production')) : 'not in tracker', items: (o.items || []).filter(i => i.left > 0).map(i => (i.sku || i.title) + ' x' + i.left) }));
    return ceoText({ unfulfilledOrders: open.length, perStore: per, oldest, errors: d.errors && d.errors.length ? d.errors : undefined });
  });

  // ---------- actions ----------
  const ACT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  server.registerTool('add_order_note', { title: 'Add a note to an order', annotations: ACT,
    description: 'Add an internal note from the CEO to an order\'s timeline in the tracker (staff see it in the order history). Ask for a clear yes first.',
    inputSchema: { order_no: z.string(), note: z.string().min(2).max(1000), sku: z.string().optional() } }, async ({ order_no, note, sku }) => {
    const no = String(order_no).trim().replace(/^#/, '');
    const recs = (await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(no)}&select=id,order_no,sku&order=id.asc`)) || [];
    if (!recs.length) return ceoText({ error: 'No order ' + no + ' in the tracker.' }, true);
    const r = (sku && recs.find(x => ceoNorm(x.sku) === ceoNorm(sku))) || recs[0];
    await sbFetch('POST', 'order_events', { order_id: r.id, order_no: r.order_no, sku: sku ? r.sku : null, kind: 'note', text: 'CEO note: ' + note, actor: 'CEO (Claude)', at: new Date().toISOString() }, { Prefer: 'return=minimal' });
    return ceoText({ ok: true, orderNo: no, added: 'CEO note: ' + note });
  });
  server.registerTool('set_urgent', { title: 'Mark an order urgent / not urgent', annotations: ACT,
    description: 'Mark the open lines of an order (or one SKU of it) urgent with a "produce by" date, or remove urgent. Ask for a clear yes first.',
    inputSchema: { order_no: z.string(), urgent: z.boolean(), produce_by: z.string().optional().describe('YYYY-MM-DD, needed when urgent is true'), sku: z.string().optional() } }, async ({ order_no, urgent, produce_by, sku }) => {
    if (urgent && !/^\d{4}-\d{2}-\d{2}$/.test(String(produce_by || ''))) return ceoText({ error: 'Give the produce-by date as YYYY-MM-DD.' }, true);
    const no = String(order_no).trim().replace(/^#/, '');
    let recs = ((await sbFetch('GET', `orders?order_no=eq.${encodeURIComponent(no)}&select=id,order_no,sku,is_done&order=id.asc`)) || []).filter(r => !r.is_done);
    if (sku) recs = recs.filter(r => ceoNorm(r.sku) === ceoNorm(sku) || ceoBase(r.sku) === ceoBase(sku));
    if (!recs.length) return ceoText({ error: 'No open line for order ' + no + (sku ? ' / SKU ' + sku : '') + '.' }, true);
    for (const r of recs) {
      await sbUpdate('orders', r.id, { urgent: !!urgent, urgent_due_date: urgent ? produce_by : null });
      await sbFetch('POST', 'order_events', { order_id: r.id, order_no: r.order_no, sku: r.sku, kind: 'edited', text: urgent ? 'Marked urgent by the CEO - produce by ' + produce_by : 'Urgent removed by the CEO', actor: 'CEO (Claude)', at: new Date().toISOString() }, { Prefer: 'return=minimal' }).catch(() => {});
    }
    _ceoCache.at = 0;
    return ceoText({ ok: true, orderNo: no, lines: recs.map(r => r.sku), urgent: !!urgent, produceBy: urgent ? produce_by : null });
  });
  server.registerTool('confirm_sku_fabrics', { title: 'Confirm a SKU\'s fabrics in FUSS', annotations: ACT,
    description: 'Approve a SKU\'s fabrics in FUSS exactly as they are on the register sheet (or FUSS\'s pending choice). Use sku_fabrics first and show them, then ask for a clear yes.',
    inputSchema: { sku: z.string() } }, async ({ sku }) => {
    const d = await doSkuLineEdit('skuConfirm', { sku, authenticatedName: 'CEO' });
    return ceoText(d.success ? { ok: true, sku, note: 'Approved in FUSS' } : { error: d.error }, !d.success);
  });
  return server;
}
// Release 106: the key is accepted in the link (/ceo-mcp/<key>), as "Authorization: Bearer <key>", as an x-api-key header,
// or as ?key= / ?token= - for apps (e.g. Muse) that keep the token apart from the URL. Spaces, quotes and a pasted full link are tolerated.
function ceoKeyOf(req) {
  const clean = v => { let t = String(v || '').trim().replace(/^bearer\s+/i, '').trim().replace(/^["']+|["']+$/g, '').trim(); const m = t.match(/ceo-mcp\/([^\/?#\s]+)/); if (m) t = m[1]; return t; };
  const cands = [req.params.key, req.headers.authorization, req.headers['x-api-key'], req.headers['api-key'], req.headers['x-auth-token'], req.query.key, req.query.token, req.query.api_key].map(clean).filter(Boolean);
  return cands;
}
app.post(['/ceo-mcp', '/ceo-mcp/:key'], async (req, res) => {
  if (!CEO_KEY || CEO_KEY.length < 24) return res.status(503).json({ jsonrpc: '2.0', error: { code: -32001, message: 'The CEO connector is not set up: add CEO_MCP_KEY (24+ characters) on Render.' }, id: null });
  const b = Buffer.from(CEO_KEY);
  const ok = ceoKeyOf(req).some(k => { const a = Buffer.from(k); return a.length === b.length && crypto.timingSafeEqual(a, b); });
  if (!ok) { console.warn('CEO MCP: key rejected (sent in: ' + ['path', 'authorization', 'x-api-key', 'query'].filter((w, i) => [req.params.key, req.headers.authorization, req.headers['x-api-key'], req.query.key || req.query.token][i]).join(', ') + ')');
    return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized - send the CEO_MCP_KEY in the link (/ceo-mcp/<key>) or as Authorization: Bearer <key>.' }, id: null }); }
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => transport.close());
    const s = buildCeoMcpServer();
    await s.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('CEO MCP error:', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error: ' + err.message }, id: null });
  }
});
app.get(['/ceo-mcp', '/ceo-mcp/:key'], (req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST (MCP streamable HTTP).' }, id: null }));

// Release 112: when another script requires this file (the local tests in automations/automation6-tests) the server does
// not start and the order-slip bot's pure helpers are exposed instead. `node server.js` (Render) starts it as always.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Production Tracker backend listening on port ${PORT}`);
  });
} else {
  module.exports = { tgParseSku, slipParseQr, slipParseText, slipCb, slipParseCb, slipApplyEdit, slipCanTouch, slipLineState, slipBase, slipSkuMatch, slipDeductible,
    slipPromptText, slipPromptKeyboard, slipBarcodeText, slipBarcodeKeyboard, slipMasterText, slipMasterKeyboard, slipSummaryText, slipSummaryKeyboard, slipReceiptText,
    slipSheetSku, slipSheetRef, slipSheetHas, slipSheetNeeds, slipSheetChanges, slipSheetPayload, slipSheetPlan, slipSheetDone,   // Release 113
    slipDecodeImage, slipShrink, tgEsc, tgPlain, SLIP_TTL_MS,
    MACH_PEOPLE, embMachPersonOf, embPersonFix, embPersonArg, embFixText, embFixResult,   // Release 114 (automations/automation8-tests)
    qcKwNow, qcPrevDay, qcDayWindow, qcTickDecision, qcValidTime, qcValidEmail, qcNormSku, qcEsc, qcSubject, qcBucketJobs, qcMatchFulfilment, qcFulfilmentCheck, qcShopFromGql,
    qcSummary, qcReportHtml, qcReportText, qcMimeMessage, qcB64Url, qcGmailAdapter, qcSettingsPatch, buildQcReport };   // Release 116 (automations/automation10-tests)
}
