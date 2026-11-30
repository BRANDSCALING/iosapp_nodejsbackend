/**
 * Admin portal · what every member has done (30 Nov 2026, Munawar). The old admin pages read
 * only the first E-DNA's layer columns, so for the current (v2) assessment Part 6, Part 7 and
 * the loop were empty, and nothing from Decision Intelligence showed. These endpoints read the
 * records the website and the iOS app write today:
 *
 *   E-DNA       user_quiz_results (v2 result inside layer7_result.ednaV2; legacy runs from the
 *               layer columns), edna_progress (an assessment in progress, part by part)
 *   purchases   ghl_inbound_event order.completed, full_result_purchased, credit grants
 *   DI          decision, decision_log, room_member/decision_room, credit_grant/credit_ledger
 *   workbooks   workbook_instances + workbooks (workbook 1–3, part, subtype)
 *   account     users (profile, tier, subscription, deletion), auth_device, ghl_outbox
 *
 * Every section is read on its own, so a table a database does not have yet leaves that
 * section empty instead of failing the page.
 *
 * Current data only (Munawar, 30 Nov 2026): the new website, E-DNA and workbooks went live on
 * 17 Nov. Old-assessment results and older workbooks are left out (never deleted: they stay in
 * the database), and an account counts as a current member when it joined on or after 17 Nov
 * or has done anything on the new system since. Old accounts are hidden by default in the list.
 */
const CUTOVER = process.env.ADMIN_CURRENT_SINCE || '2026-11-17';
const { query, getClient } = require('../config/database');
const { ednaProgressOf } = require('../services/di/notificationService');
const credits = require('../services/di/creditService');
const { can, audit } = require('../services/adminAudit');

/* the answerable fields of a current workbook (questions, and tables members type into), so
   the portal can say how much is filled and how much is left */
function wbFields(structure) {
  let st = structure;
  for (let i = 0; i < 3 && typeof st === 'string'; i += 1) { try { st = JSON.parse(st); } catch (e) { return []; } }
  const keys = [];
  ((st && st.sections) || []).forEach((sec, si) => (sec.content || []).forEach((b, bi) => {
    if (b.type === 'question') keys.push(b.fieldKey || ('q-' + si + '-' + bi));
    else if (b.type === 'table' && b.fieldKey && b.tableConfig && b.tableConfig.columnInputs) keys.push(b.fieldKey);
  }));
  return keys;
}
const filled = (v) => v !== null && v !== undefined && String(v).trim() !== '' && String(v).trim() !== '[]';

const SUB_TXT = {
  MS: 'Master Strategist', SB: 'Systemised Builder', IA: 'Internal Analyser', UA: 'The Ultimate Architect',
  VO: 'Visionary Oracle', MP: 'Magnetic Perfectionist', EE: 'Energetic Empath', UAl: 'The Ultimate Alchemist',
};
const PART_NAMES = ['Core Type · Decision Intelligence Loop', 'Subtype', 'Alternate Loop Awareness',
  'Learning Style Preferences', 'Neurodiversity & Accessibility', 'Mindset & Personality', 'Meta-Beliefs & Values'];
const LOOP = { architect: 'Logic → Feeling → Logic', alchemist: 'Feeling → Logic → Feeling' };

const safe = async (fn, fallback) => { try { return await fn(); } catch (e) { return fallback; } };
const rows = (sql, params) => safe(async () => (await query(sql, params)).rows, []);
const one = (sql, params) => safe(async () => (await query(sql, params)).rows[0] || null, null);

function parseJson(v) {
  let x = v;
  for (let i = 0; i < 3 && typeof x === 'string'; i += 1) { try { x = JSON.parse(x); } catch (e) { return null; } }
  return x;
}
const v2Of = (row) => {
  const env = row ? parseJson(row.layer7_result) : null;
  return env && env.ednaV2 && env.ednaV2.result ? env.ednaV2 : null;
};
const pct = (v) => (typeof v === 'number' ? Math.round(v) + '%' : '');

/** The v2 result, part by part, as label · value lines the portal prints as they are. */
function summariseV2(r) {
  const parts = [];
  const p1 = r.p1 || {};
  const core = p1.core || '';
  const lean = p1.lean && p1.lean !== 'none' ? p1.lean : null;
  const dom = core === 'mixed' ? (lean ? LOOP[lean] + ' (leaning)' : 'Not yet confirmed') : (LOOP[core] || '');
  parts.push({ part: 1, name: PART_NAMES[0], lines: [
    ['Core type', p1.result || core || '—'],
    ['Leaning', lean ? lean.charAt(0).toUpperCase() + lean.slice(1) : '—'],
    ['Dominant loop', dom || '—'],
    ['Switches under stress', p1.fullSwitch ? 'Yes' : (Array.isArray(p1.switched) && p1.switched.length ? 'In ' + p1.switched.length + ' scenario(s)' : 'No')],
    ['Unstable scenarios', p1.unstable != null ? String(p1.unstable) : '—'],
  ] });
  const p2 = r.p2 || {};
  const subKey = p2.result || p2.likely || (p2.pair && p2.pair[0]);
  parts.push({ part: 2, name: PART_NAMES[1], lines: [
    ['Subtype', subKey ? (SUB_TXT[subKey] || subKey) : '—'],
    ['Scores', p2.scores ? Object.keys(p2.scores).map((k) => (SUB_TXT[k] || k) + ' ' + p2.scores[k]).join(' · ') : '—'],
  ] });
  parts.push({ part: 3, name: PART_NAMES[2], lines: ((r.p3 && r.p3.results) || []).map((x) => [x.k, (x.level || '') + (x.v != null ? ' · ' + pct(x.v) : '')]) });
  parts.push({ part: 4, name: PART_NAMES[3], lines: ((r.p4 && r.p4.domains) || []).map((x) => [x.dom, x.r + (x.clear === false ? ' (not clear)' : '')]) });
  const p5 = r.p5 || {};
  parts.push({ part: 5, name: PART_NAMES[4], lines: [
    ['Style', p5.style || '—'],
    ...((p5.domains || []).map((x) => [x.dom, (x.level || '') + (x.score != null ? ' · ' + x.score : '')])),
    ['Comparison consent', p5.consent === true ? 'Given' : p5.consent === false ? 'Not given' : '—'],
  ] });
  parts.push({ part: 6, name: PART_NAMES[5], lines: (r.p6 || []).map((x) => [x.dom, x.result + (x.score != null ? ' · ' + x.score : '')]) });
  const p7 = r.p7 || {};
  parts.push({ part: 7, name: PART_NAMES[6], lines: [
    ...((p7.beliefs || []).map((x) => [x.belief, x.result === 'Both' ? (x.both || 'Both') : x.result])),
    ['Override', p7.override || '—'],
  ] });
  return parts;
}

/* one place for "what has this person done with the E-DNA" */
function ednaStatus(latest, progressRow) {
  if (latest) {
    const v2 = v2Of(latest);
    return { status: 'completed', version: v2 ? 'current' : 'old', completed_at: latest.completed_at || latest.created_at,
      core: (v2 && v2.result.p1 && (v2.result.p1.result || v2.result.p1.core)) || latest.layer1_core_type || null,
      advanced: !!latest.full_result_purchased };
  }
  if (progressRow) {
    let snap = parseJson(progressRow.snapshot) || {};
    const pr = ednaProgressOf(snap.answers || {});
    return { status: 'in_progress', parts_done: pr.parts_in, part_now: pr.resume_part || null,
      part_now_name: pr.resume_part_name || null, question_now: pr.resume_question || null, saved_at: progressRow.updated_at };
  }
  return { status: 'not_started' };
}

const ORDERS = (email, id) => rows(`
  SELECT received_at, payload->>'product' AS product, payload->>'pack' AS pack, payload->>'amount' AS amount,
         payload->>'currency' AS currency, payload->>'site' AS site, payload->>'coupon' AS coupon, payload->>'invoice_url' AS invoice_url
  FROM ghl_inbound_event
  WHERE event = 'order.completed' AND (UPPER(payload->>'bs_user_id') = UPPER($1) OR LOWER(payload->>'email') = LOWER($2))
  ORDER BY received_at
`, [id, email || '']);

/** GET /api/admin/insights/stats */
exports.stats = async (req, res) => {
  try {
    const n = async (sql, p) => Number(((await one(sql, p)) || {}).n || 0);
    /* every Brandscaling account (Munawar, 30 Nov: show all users); old results and old
       workbooks are still left out of the E-DNA and workbook numbers */
    const all = await memberRows();
    const mem = all;
    const ago = (days) => Date.now() - days * 86400000;
    const done = mem.filter((m) => m.edna.status === 'completed');
    const types = {}; done.forEach((m) => { const t = String(m.edna.core || 'unknown').toLowerCase(); types[t] = (types[t] || 0) + 1; });
    const tiers = {}; mem.forEach((m) => { const t = m.tier || 'free'; tiers[t] = (tiers[t] || 0) + 1; });
    res.json({ success: true, stats: {
      users: mem.length, joined_since_new_site: mem.filter((m) => new Date(m.created_at) >= new Date(CUTOVER)).length,
      old_data: mem.filter((m) => m.old_data).length,
      new_7d: mem.filter((m) => new Date(m.created_at).getTime() > ago(7)).length,
      new_30d: mem.filter((m) => new Date(m.created_at).getTime() > ago(30)).length,
      active_7d: mem.filter((m) => m.last_active_at && new Date(m.last_active_at).getTime() > ago(7)).length,
      edna_completed: done.length,
      edna_in_progress: mem.filter((m) => m.edna.status === 'in_progress').length,
      edna_not_started: mem.filter((m) => m.edna.status === 'not_started').length,
      types, advanced_reports: done.filter((m) => m.edna.advanced).length,
      orders: await rows(`SELECT COALESCE(payload->>'product', 'unknown') AS product, count(*)::int AS n
        FROM ghl_inbound_event WHERE event = 'order.completed' GROUP BY 1 ORDER BY 2 DESC`),
      tiers: Object.keys(tiers).map((t) => ({ tier: t, n: tiers[t] })).sort((a, b) => b.n - a.n),
      decisions: await n('SELECT count(*)::int AS n FROM decision'),
      decisions_checked: await n("SELECT count(*)::int AS n FROM decision WHERE checked_at IS NOT NULL"),
      deciders: await n('SELECT count(DISTINCT UPPER(user_id::text))::int AS n FROM decision'),
      log_rows: await n('SELECT count(*)::int AS n FROM decision_log'),
      rooms: await n('SELECT count(*)::int AS n FROM decision_room'),
      rooms_open: await n("SELECT count(*)::int AS n FROM decision_room WHERE status NOT IN ('decided','reviewed','closed')"),
      credits_used: await n('SELECT COALESCE(sum(amount), 0)::int AS n FROM credit_ledger'),
      workbooks_started: mem.reduce((a, m) => a + m.workbooks.started, 0),
      workbooks_completed: mem.reduce((a, m) => a + m.workbooks.completed, 0),
      deletions_pending: await n('SELECT count(*)::int AS n FROM users WHERE delete_after IS NOT NULL'),
      payment_failed: await n("SELECT count(*)::int AS n FROM users WHERE subscription_state = 'payment_failed'"),
    } });
  } catch (e) {
    console.error('[Admin] insights stats failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not load the numbers.' });
  }
};

/** every account with its E-DNA, purchases, DI and workbooks, and whether it is a current member */
async function memberRows() {
  {
    const us = await rows(`
      SELECT id, email, first_name, last_name, name, tier, type_id, site, user_type, created_at, updated_at FROM users
      ORDER BY created_at DESC LIMIT 2000
    `);
    const key = (x) => String(x || '').toUpperCase();
    const by = async (sql) => { const m = {}; (await rows(sql)).forEach((r) => { m[key(r.uid)] = r; }); return m; };
    const latest = await by(`SELECT DISTINCT ON (UPPER(user_id::text)) UPPER(user_id::text) AS uid, layer1_core_type, layer7_result,
      full_result_purchased, completed_at, created_at FROM user_quiz_results WHERE layer7_result::text LIKE '%ednaV2%' ORDER BY UPPER(user_id::text), completed_at DESC NULLS LAST`);
    const prog = await by('SELECT UPPER(user_id::text) AS uid, snapshot, updated_at FROM edna_progress');
    const extra = await by(`SELECT UPPER(id::text) AS uid, * FROM users`);
    const orders = await by(`SELECT UPPER(COALESCE(payload->>'bs_user_id', '')) AS uid, count(*)::int AS n, min(received_at) AS first_at,
      string_agg(DISTINCT COALESCE(payload->>'product', '?'), ', ') AS products FROM ghl_inbound_event WHERE event = 'order.completed' GROUP BY 1`);
    const ordersByEmail = {}; (await rows(`SELECT LOWER(payload->>'email') AS em, count(*)::int AS n, min(received_at) AS first_at,
      string_agg(DISTINCT COALESCE(payload->>'product', '?'), ', ') AS products FROM ghl_inbound_event WHERE event = 'order.completed' GROUP BY 1`))
      .forEach((r) => { ordersByEmail[r.em] = r; });
    const dec = await by(`SELECT UPPER(user_id::text) AS uid, count(*)::int AS n, count(checked_at)::int AS checked, max(updated_at) AS last_at FROM decision GROUP BY 1`);
    const rooms = await by(`SELECT UPPER(user_id::text) AS uid, count(*)::int AS n FROM room_member WHERE user_id IS NOT NULL GROUP BY 1`);
    const grants = await by(`SELECT UPPER(user_id::text) AS uid, COALESCE(sum(amount), 0)::int AS n FROM credit_grant GROUP BY 1`);
    const used = await by(`SELECT UPPER(user_id::text) AS uid, COALESCE(sum(amount), 0)::int AS n FROM credit_ledger GROUP BY 1`);
    const wb = await by(`SELECT UPPER(wi.user_id::text) AS uid, count(*)::int AS n,
      count(*) FILTER (WHERE COALESCE((wi.data->>'completed')::boolean, false))::int AS done, max(wi.last_saved_at) AS last_at
      FROM workbook_instances wi JOIN workbooks w ON w.id = wi.workbook_id AND w.workbook IS NOT NULL GROUP BY 1`);
    const seen = await by(`SELECT UPPER(user_id::text) AS uid, max(last_seen_at) AS last_at FROM auth_device GROUP BY 1`);
    /* old data still on the account: an old-quiz result, or progress in an older workbook */
    const oldRes = await by(`SELECT UPPER(user_id::text) AS uid, count(*)::int AS n, max(COALESCE(completed_at, created_at)) AS last_at
      FROM user_quiz_results WHERE NOT (layer7_result::text LIKE '%ednaV2%') OR layer7_result IS NULL GROUP BY 1`);
    const oldWb = await by(`SELECT UPPER(wi.user_id::text) AS uid, count(*)::int AS n FROM workbook_instances wi
      JOIN workbooks w ON w.id = wi.workbook_id AND w.workbook IS NULL GROUP BY 1`);
    const out = us.map((u) => {
      const k = key(u.id);
      const o = orders[k] || ordersByEmail[String(u.email || '').toLowerCase()] || null;
      const last = [seen[k] && seen[k].last_at, dec[k] && dec[k].last_at, wb[k] && wb[k].last_at, prog[k] && prog[k].updated_at, latest[k] && latest[k].completed_at]
        .filter(Boolean).map((d) => new Date(d).getTime());
      const since = new Date(CUTOVER).getTime();
      const current = new Date(u.created_at).getTime() >= since || !!latest[k] || !!prog[k] || !!dec[k] || !!rooms[k]
        || !!wb[k] || !!seen[k] || !!(o && o.first_at && new Date(o.first_at).getTime() >= since);
      return {
        id: u.id, email: u.email, current,
        name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.name || null,
        tier: u.tier || 'free', site: u.site || 'uk', created_at: u.created_at,
        organisation: String(u.user_type || '').toUpperCase() === 'UCWS' ? 'UCWS' : 'Brandscaling',
        edna: ednaStatus(latest[k], prog[k]),
        purchases: o ? { n: o.n, first_at: o.first_at, products: o.products } : null,
        decisions: dec[k] ? dec[k].n : 0, decisions_checked: dec[k] ? dec[k].checked : 0,
        rooms: rooms[k] ? rooms[k].n : 0,
        credits_left: (grants[k] ? grants[k].n : 0) - (used[k] ? used[k].n : 0),
        workbooks: wb[k] ? { started: wb[k].n, completed: wb[k].done } : { started: 0, completed: 0 },
        subscription_state: extra[k] ? extra[k].subscription_state : null,
        delete_after: extra[k] ? extra[k].delete_after : null,
        delete_by: extra[k] ? extra[k].delete_by || null : null,
        last_active_at: last.length ? new Date(Math.max.apply(null, last)).toISOString() : null,
        old_data: oldRes[k] || oldWb[k] ? { edna_taken_at: oldRes[k] ? oldRes[k].last_at : null, workbooks: oldWb[k] ? oldWb[k].n : 0 } : null,
      };
    });
    /* Brandscaling members only: UCWS accounts belong to the Universal Credit app (30 Nov 2026) */
    return out.filter((m) => m.organisation === 'Brandscaling');
  }
}

/** GET /api/admin/insights/users — every account; the list shows current members by default */
exports.users = async (req, res) => {
  try {
    res.json({ success: true, users: await memberRows(), current_since: CUTOVER });
  } catch (e) {
    console.error('[Admin] insights users failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not load the members.' });
  }
};

/** GET /api/admin/insights/users/:id — one member, everything */
exports.user = async (req, res) => {
  try {
    const id = req.params.id;
    const u = await one('SELECT * FROM users WHERE UPPER(id::text) = UPPER($1)', [id]);
    if (!u) return res.status(404).json({ success: false, message: 'That member was not found.' });
    const allResults = await rows(`SELECT * FROM user_quiz_results WHERE UPPER(user_id::text) = UPPER($1) ORDER BY completed_at DESC NULLS LAST`, [id]);
    const results = allResults.filter((r) => v2Of(r)); /* the current E-DNA only; old-assessment rows stay until reset */
    const oldResults = allResults.filter((r) => !v2Of(r));
    const oldWorkbooks = await rows(`SELECT w.title, w.name, wi.last_saved_at FROM workbook_instances wi JOIN workbooks w ON w.id = wi.workbook_id
      WHERE UPPER(wi.user_id::text) = UPPER($1) AND w.workbook IS NULL ORDER BY wi.last_saved_at DESC NULLS LAST`, [id]);
    const progress = await one('SELECT snapshot, updated_at FROM edna_progress WHERE UPPER(user_id::text) = UPPER($1)', [id]);
    const latest = results[0] || null;
    const v2 = v2Of(latest);
    const orders = await ORDERS(u.email, u.id);
    const grantRows = await rows('SELECT source, amount, granted_at, expires_at FROM credit_grant WHERE UPPER(user_id::text) = UPPER($1) ORDER BY granted_at', [id]);
    const ledger = await rows(`SELECT l.amount, l.created_at, d.text AS decision FROM credit_ledger l LEFT JOIN decision d ON d.id = l.decision_id
      WHERE UPPER(l.user_id::text) = UPPER($1) ORDER BY l.created_at DESC LIMIT 100`, [id]);
    const decisions = await rows(`SELECT id, text, kind, "order", status, rounds, opened_at, checked_at, room_id FROM decision
      WHERE UPPER(user_id::text) = UPPER($1) ORDER BY opened_at DESC LIMIT 200`, [id]);
    const log = await rows(`SELECT date, text, decided_text, context, "order", review_date, outcome, written_by FROM decision_log
      WHERE UPPER(user_id::text) = UPPER($1) ORDER BY date DESC, id LIMIT 200`, [id]);
    const rooms = await rows(`SELECT r.id, r.decision_text, r.status, r.created_at, m.role, m.joined_at, m.left_at
      FROM room_member m JOIN decision_room r ON r.id = m.room_id WHERE UPPER(m.user_id::text) = UPPER($1) ORDER BY m.joined_at DESC NULLS LAST`, [id]);
    const workbooks = await rows(`SELECT wi.id AS instance_id, w.id AS workbook_id, w.name, w.title, w.workbook, w.part, w.subtype, w.json_structure,
      wi.created_at AS started_at, wi.last_saved_at, COALESCE((wi.data->>'completed')::boolean, false) AS completed
      FROM workbook_instances wi JOIN workbooks w ON w.id = wi.workbook_id AND w.workbook IS NOT NULL WHERE UPPER(wi.user_id::text) = UPPER($1) ORDER BY w.workbook NULLS LAST, w.part NULLS LAST, wi.created_at`, [id]);
    for (const w of workbooks) {
      const keys = wbFields(w.json_structure);
      const ans = await rows('SELECT field_key, value FROM workbook_answers WHERE instance_id = $1', [w.instance_id]);
      const done = new Set(ans.filter((a) => filled(a.value)).map((a) => a.field_key));
      w.fields_total = keys.length;
      w.fields_answered = keys.filter((k) => done.has(k)).length;
      delete w.json_structure;
    }
    const devices = await rows('SELECT device_name, platform, first_seen_at, last_seen_at FROM auth_device WHERE UPPER(user_id::text) = UPPER($1) ORDER BY last_seen_at DESC', [id]);
    const emails = await rows(`SELECT event, status, created_at FROM ghl_outbox WHERE UPPER(user_id::text) = UPPER($1) ORDER BY created_at DESC LIMIT 50`, [id]);
    const balance = await safe(() => credits.balance(u.id), null);

    const timeline = [];
    const add = (at, what) => { if (at) timeline.push({ at, what }); };
    add(u.created_at, 'Account created');
    if (progress && !latest) add(progress.updated_at, 'E-DNA progress saved');
    results.slice().reverse().forEach((r, i) => add(r.completed_at || r.created_at, i ? 'E-DNA retaken' : 'E-DNA completed'));
    orders.forEach((o) => add(o.received_at, 'Purchase · ' + (o.product || 'order') + (o.amount ? ' · ' + o.amount + ' ' + (o.currency || '') : '')));
    grantRows.filter((g) => g.source !== 'purchase_99' && g.source !== 'pack').forEach((g) => add(g.granted_at, 'Credits granted · ' + g.amount + ' (' + g.source + ')'));
    if (decisions.length) add(decisions[decisions.length - 1].opened_at, 'First decision started');
    workbooks.forEach((w) => add(w.started_at, 'Workbook started · ' + (w.title || w.name)));
    rooms.forEach((r) => add(r.joined_at || r.created_at, (r.role === 'decision_owner' ? 'Opened room · ' : 'Joined room · ') + r.decision_text));
    if (u.subscription_state) add(u.subscription_state_at, 'Subscription · ' + u.subscription_state.replace('_', ' '));
    if (u.delete_after) add(u.delete_requested_at, 'Asked to delete the account (deletion on ' + String(u.delete_after).slice(0, 10) + ')');
    timeline.sort((a, b) => new Date(b.at) - new Date(a.at));

    res.json({ success: true, member: {
      profile: {
        id: u.id, email: u.email, first_name: u.first_name || null, last_name: u.last_name || null, name: u.name || null,
        tier: u.tier || 'free', site: u.site || 'uk', phone: u.phone || null, country: u.country || null,
        time_zone: u.time_zone || null, business_name: u.business_name || null, created_at: u.created_at, updated_at: u.updated_at,
        subscription: u.subscription_state ? { state: u.subscription_state, since: u.subscription_state_at, ends_at: u.subscription_ends_at, next_retry: u.subscription_next_retry } : null,
        delete_after: u.delete_after || null, delete_by: u.delete_by || null, screen: u.screen_settings || null,
      },
      edna: {
        ...ednaStatus(latest, progress),
        in_progress: progress && !latest ? ednaStatus(null, progress) : null,
        attempts: results.map((r) => ({ completed_at: r.completed_at || r.created_at, version: v2Of(r) ? 'current' : 'old', retake_available_at: r.retake_available_at || null })),
        basic: v2 ? summariseV2(v2.result) : null,
        advanced_unlocked: latest ? !!latest.full_result_purchased : false,
        advanced_unlocked_at: (orders.find((o) => !/pack/i.test(o.product || '')) || {}).received_at
          || (grantRows.find((g) => g.source === 'purchase_99' || g.source === 'report_purchase') || {}).granted_at || null,
        answers_saved_at: v2 ? v2.savedAt || null : null,
      },
      purchases: orders,
      credits: { balance, grants: grantRows, used: ledger },
      decisions, log, rooms, workbooks, devices, emails, timeline,
      old_data: oldResults.length || oldWorkbooks.length ? {
        edna: oldResults.map((r) => ({ taken_at: r.completed_at || r.created_at, core: r.layer1_core_type || null, advanced: !!r.full_result_purchased })),
        workbooks: oldWorkbooks.map((w) => ({ title: w.title || w.name, last_saved_at: w.last_saved_at })),
      } : null,
    } });
  } catch (e) {
    console.error('[Admin] insights user failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not load this member.' });
  }
};


/**
 * POST /api/admin/insights/users/:id/reset-old — start the member afresh on the current E-DNA
 * and workbooks (Munawar, 30 Nov 2026). Removes ONLY what came from the old system: old-quiz
 * results with their quiz sessions and answers, the old profile record and type, and progress
 * in older workbooks. Keeps the account and sign-in, every current-system record (current E-DNA,
 * progress in it, decisions, rooms, credits, current workbooks) and purchases: an Advanced
 * Report bought on an old result is held (ghl_pending_purchases) and applied to the next result,
 * the way a purchase made before the assessment already is (ednaV2Controller).
 */
exports.resetOld = async (req, res) => {
  const id = req.params.id;
  if (!can(req.admin, 'members_reset')) return res.status(403).json({ success: false, message: 'You do not have permission to reset members. Ask a super admin.' });
  const client = await getClient();
  try {
    const u = (await client.query('SELECT id, email FROM users WHERE UPPER(id::text) = UPPER($1)', [id])).rows[0];
    if (!u) return res.status(404).json({ success: false, message: 'That member was not found.' }); /* released in finally */
    const all = (await client.query('SELECT id, session_id, layer7_result, full_result_purchased FROM user_quiz_results WHERE UPPER(user_id::text) = UPPER($1)', [u.id])).rows;
    const oldRows = all.filter((r) => !v2Of(r));
    const keepSessions = all.filter((r) => v2Of(r)).map((r) => String(r.session_id)).filter((x) => x && x !== 'null');
    const hasCurrent = keepSessions.length > 0 || all.some((r) => v2Of(r));
    const paid = oldRows.some((r) => r.full_result_purchased);
    await client.query('BEGIN');
    const step = async (sql, params) => {
      await client.query('SAVEPOINT s');
      try { const r = await client.query(sql, params); await client.query('RELEASE SAVEPOINT s'); return r.rowCount || 0; } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT s'); if (e.code === '42P01' || e.code === '42703') return 0; throw e;
      }
    };
    const out = {};
    out.old_results = oldRows.length ? await step('DELETE FROM user_quiz_results WHERE id = ANY($1)', [oldRows.map((r) => r.id)]) : 0;
    /* old quiz sessions (and their answers, by cascade) — never a session a current result uses */
    out.old_sessions = await step(`DELETE FROM quiz_sessions WHERE UPPER(user_id::text) = UPPER($1) AND NOT (id::text = ANY($2::text[]))`, [u.id, keepSessions]);
    if (!hasCurrent) {
      out.old_profile = await step('DELETE FROM edna_profiles WHERE UPPER(user_id::text) = UPPER($1)', [u.id]);
      await step('UPDATE users SET type_id = NULL WHERE UPPER(id::text) = UPPER($1)', [u.id]);
      await step('UPDATE users SET has_completed_quiz = false WHERE UPPER(id::text) = UPPER($1)', [u.id]);
    }
    out.old_workbooks = await step(`DELETE FROM workbook_instances wi USING workbooks w
      WHERE w.id = wi.workbook_id AND w.workbook IS NULL AND UPPER(wi.user_id::text) = UPPER($1)`, [u.id]);
    if (paid && u.email && !all.some((r) => v2Of(r) && r.full_result_purchased)) {
      await step('INSERT INTO ghl_pending_purchases (email) VALUES ($1) ON CONFLICT (email) DO NOTHING', [String(u.email).trim().toLowerCase()]);
      out.advanced_report_kept = true;
    }
    await client.query('COMMIT');
    console.log(`♻️ [Admin] ${req.admin ? req.admin.email : 'admin'} reset old data for ${u.id}:`, JSON.stringify(out));
    await audit(req.admin, 'member_reset', { type: 'member', id: u.id, label: u.email }, out);
    res.json({ success: true, removed: out });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Admin] reset old data failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not reset this member. Nothing was changed.' });
  } finally {
    client.release();
  }
};

/** POST /api/admin/insights/users/bulk-delete {ids} — the full deletion for each, recorded one by one */
exports.bulkDelete = async (req, res) => {
  try {
    if (!can(req.admin, 'members_delete')) return res.status(403).json({ success: false, message: 'You do not have permission to delete members. Ask a super admin.' });
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 200) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'Choose at least one member.' });
    const del = require('../services/di/accountDeletion');
    const done = []; const failed = [];
    for (const id of ids) {
      const u = await one('SELECT id, email FROM users WHERE UPPER(id::text) = UPPER($1)', [id]);
      if (!u) { failed.push(id); continue; }
      if (await del.deleteNow(u.id)) {
        done.push(u.email);
        await audit(req.admin, 'member_deleted', { type: 'member', id: u.id, label: u.email }, { bulk: true });
      } else failed.push(u.email || id);
    }
    res.json({ success: true, deleted: done.length, failed });
  } catch (e) {
    console.error('[Admin] bulk member delete failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not delete the members.' });
  }
};

/** GET /api/admin/audit — the activity record, newest first (super admins) */
exports.audit = async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const r = await rows(`SELECT id, admin_email, action, target_type, target_id, target_label, details, created_at
      FROM admin_audit ORDER BY created_at DESC LIMIT $1`, [limit]);
    res.json({ success: true, entries: r });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not load the activity.' });
  }
};

/**
 * GET /api/admin/insights/users/:id/workbooks/:instanceId — one member's workbook exactly as
 * the website gives it to them: the same file with the same words filled in from their E-DNA
 * result (substitutePlaceholders, as GET /api/user/workbooks/:id/instance does), their answers,
 * the two dashboard counts the workbook screen shows, and how much is filled. Read-only.
 */
exports.workbookView = async (req, res) => {
  try {
    const { id, instanceId } = req.params;
    const inst = await one(`SELECT wi.id, wi.data, wi.last_saved_at, w.id AS workbook_id, w.name, w.title, w.workbook, w.part, w.json_structure
      FROM workbook_instances wi JOIN workbooks w ON w.id = wi.workbook_id
      WHERE wi.id::text = $2 AND UPPER(wi.user_id::text) = UPPER($1)`, [id, instanceId]);
    if (!inst) return res.status(404).json({ success: false, message: 'That workbook was not found for this member.' });
    const u = await one('SELECT first_name, last_name, name, email FROM users WHERE UPPER(id::text) = UPPER($1)', [id]);
    const latest = await one('SELECT layer7_result FROM user_quiz_results WHERE UPPER(user_id::text) = UPPER($1) ORDER BY completed_at DESC LIMIT 1', [id]);
    const v2 = v2Of(latest);
    let structure = inst.json_structure;
    for (let i = 0; i < 3 && typeof structure === 'string'; i += 1) { try { structure = JSON.parse(structure); } catch (e) { break; } }
    if (inst.workbook && v2) {
      try { structure = require('../services/edna/placeholders').substitutePlaceholders(structure, v2).structure; } catch (e) { /* show the file unfilled */ }
    }
    const answers = {};
    (await rows('SELECT field_key, value FROM workbook_answers WHERE instance_id = $1', [inst.id])).forEach((a) => { answers[a.field_key] = a.value; });
    const keys = wbFields(structure);
    const summary = (await one(`SELECT count(*)::int AS decisions,
        count(*) FILTER (WHERE switched = false AND finished_loop IS NOT NULL)::int AS held
      FROM decision_log WHERE UPPER(user_id::text) = UPPER($1) AND date >= CURRENT_DATE - 30`, [id])) || {};
    let typeKey = null;
    try { typeKey = v2 ? require('../services/edna/workbookSelect').fiveWayKey(v2.result) : null; } catch (e) { typeKey = null; }
    res.json({ success: true, view: {
      member: (u && ([u.first_name, u.last_name].filter(Boolean).join(' ') || u.name || u.email)) || 'Member',
      type_key: typeKey,
      workbook: { title: inst.title, name: inst.name, workbook: inst.workbook, part: inst.part, structure },
      answers, answerCount: Object.keys(answers).length,
      isCompleted: !!(inst.data && inst.data.completed), last_saved_at: inst.last_saved_at,
      progress: { total: keys.length, answered: keys.filter((k) => filled(answers[k])).length },
      summary: { decisions: summary.decisions || 0, held: summary.held || 0 },
    } });
  } catch (e) {
    console.error('[Admin] workbook view failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not open this workbook.' });
  }
};

/** GET /api/admin/workbooks/:id/members — who has this workbook open, and how far each is */
exports.workbookMembers = async (req, res) => {
  try {
    const w = await one('SELECT id, name, title, json_structure FROM workbooks WHERE id::text = $1', [req.params.id]);
    if (!w) return res.status(404).json({ success: false, message: 'That workbook was not found.' });
    const keys = wbFields(w.json_structure);
    const inst = await rows(`SELECT wi.id AS instance_id, wi.user_id, wi.created_at AS started_at, wi.last_saved_at,
        COALESCE((wi.data->>'completed')::boolean, false) AS completed, u.email, u.first_name, u.last_name, u.name
      FROM workbook_instances wi LEFT JOIN users u ON UPPER(u.id::text) = UPPER(wi.user_id::text)
      WHERE wi.workbook_id = $1 ORDER BY wi.last_saved_at DESC NULLS LAST`, [w.id]);
    const out = [];
    for (const i of inst) {
      const ans = await rows('SELECT field_key, value FROM workbook_answers WHERE instance_id = $1', [i.instance_id]);
      const done = new Set(ans.filter((a) => filled(a.value)).map((a) => a.field_key));
      out.push({ user_id: i.user_id, instance_id: i.instance_id, email: i.email,
        name: [i.first_name, i.last_name].filter(Boolean).join(' ') || i.name || null,
        started_at: i.started_at, last_saved_at: i.last_saved_at, completed: i.completed,
        answered: keys.filter((k) => done.has(k)).length, total: keys.length });
    }
    res.json({ success: true, workbook: { name: w.name, title: w.title }, members: out });
  } catch (e) {
    console.error('[Admin] workbook members failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not load the members.' });
  }
};

/**
 * GET /api/admin/insights/users/:id/edna-report — the member's E-DNA as stored in the database:
 * the saved answers of their latest current-format result (the same record the website and the
 * iOS app restore the report from), for the portal to show the basic and Advanced reports
 * exactly as the member sees them. Read-only.
 */
exports.ednaReport = async (req, res) => {
  try {
    const id = req.params.id;
    const u = await one('SELECT first_name, last_name, name, email FROM users WHERE UPPER(id::text) = UPPER($1)', [id]);
    if (!u) return res.status(404).json({ success: false, message: 'That member was not found.' });
    const latest = await one(`SELECT layer7_result, full_result_purchased, completed_at FROM user_quiz_results
      WHERE UPPER(user_id::text) = UPPER($1) ORDER BY completed_at DESC NULLS LAST LIMIT 1`, [id]);
    const v2 = v2Of(latest);
    if (!v2 || !v2.answers) return res.status(404).json({ success: false, message: 'This member has no result from the current E-DNA.' });
    res.json({ success: true, report: {
      member: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.name || u.email,
      answers: v2.answers, savedAt: v2.savedAt || null, completed_at: latest.completed_at,
      purchased: !!latest.full_result_purchased,
    } });
  } catch (e) {
    console.error('[Admin] edna report failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not load the report.' });
  }
};

/** POST /api/admin/insights/users/schedule-delete {ids, days} — the full deletion after N days, cancellable until then */
exports.scheduleDelete = async (req, res) => {
  try {
    if (!can(req.admin, 'members_delete')) return res.status(403).json({ success: false, message: 'You do not have permission to delete members. Ask a super admin.' });
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 200) : [];
    const days = Math.round(Number(req.body && req.body.days));
    if (!ids.length) return res.status(400).json({ success: false, message: 'Choose at least one member.' });
    if (!(days >= 1 && days <= 90)) return res.status(400).json({ success: false, message: 'Choose between 1 and 90 days.' });
    let n = 0; let on = null;
    for (const id of ids) {
      const r = await one(`UPDATE users SET delete_requested_at = now(), delete_after = now() + ($2 || ' days')::interval,
          delete_by = 'admin', delete_scheduled_by = $3 WHERE UPPER(id::text) = UPPER($1) RETURNING email, delete_after`, [id, String(days), req.admin.id]);
      if (!r) continue;
      n += 1; on = r.delete_after;
      await audit(req.admin, 'member_delete_scheduled', { type: 'member', id, label: r.email }, { days, on: r.delete_after });
    }
    res.json({ success: true, scheduled: n, delete_after: on });
  } catch (e) {
    console.error('[Admin] schedule delete failed:', e.message);
    res.status(500).json({ success: false, message: 'Could not schedule the deletion.' });
  }
};

/** POST /api/admin/insights/users/cancel-delete {ids} — undo a pending deletion (admin- or member-requested) */
exports.cancelDelete = async (req, res) => {
  try {
    if (!can(req.admin, 'members_delete')) return res.status(403).json({ success: false, message: 'You do not have permission to change deletions. Ask a super admin.' });
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 200) : [];
    let n = 0;
    for (const id of ids) {
      const r = await one(`UPDATE users SET delete_requested_at = NULL, delete_after = NULL, delete_by = NULL, delete_scheduled_by = NULL
        WHERE UPPER(id::text) = UPPER($1) AND delete_after IS NOT NULL RETURNING email`, [id]);
      if (r) { n += 1; await audit(req.admin, 'member_delete_cancelled', { type: 'member', id, label: r.email }); }
    }
    res.json({ success: true, cancelled: n });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not cancel the deletion.' });
  }
};
