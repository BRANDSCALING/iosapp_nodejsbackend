/**
 * Decision Intelligence — the Decision service and the Log service.
 * BS-AI-004 §3.1 and §3.2 (approved 19 Nov 2026), build-order steps 1–2: create, fill,
 * save, reopen and list decisions, and the Decision Log with its filters, summary and
 * review fields. The mentor endpoints (§4), credits (§5) and rooms (§6) are later steps;
 * nothing here calls a model or charges a credit.
 *
 * BS-AI-004 is written for row-level security; this backend runs as one database role,
 * so every ownership and box rule the policies would enforce is enforced here instead.
 */
const express = require('express');
const router = express.Router();
const { query } = require('../config/database');
const { getAuthMode, verifyBearer } = require('../middleware/cognitoVerify');
const { fiveWayKey } = require('../services/edna/workbookSelect');
const { legacyResult } = require('../services/edna/legacyResult');
const { mentorTurn, serverLogLine } = require('../services/di/mentorService');
const credits = require('../services/di/creditService');
const attachments = require('../services/di/attachmentService');
const { notify, queueGhl } = require('../services/di/notificationService');
const { guestState, guestGate, guestSpend } = require('../services/di/guestService');
const accountDeletion = require('../services/di/accountDeletion');

/* same contract as workbooks.js: verified Bearer first, x-user-id fallback in legacy mode */
const requireAuth = async (req, res, next) => {
  const payload = await verifyBearer(req);
  if (payload && payload.sub) { req.userId = payload.sub; req.authVerified = true; return next(); }
  if (getAuthMode() === 'verify') {
    return res.status(401).json({ error: 'auth', message: 'Sign in to continue.' });
  }
  const userId = req.user?.id || req.headers['x-user-id'] || req.query.userId;
  if (!userId) return res.status(401).json({ error: 'auth', message: 'Sign in to continue.' });
  req.userId = userId;
  next();
};
router.use(requireAuth);

const BOXES = ['decision', 'box1', 'box2', 'box3', 'end', 'box4'];
const CONTEXTS = ['money', 'time', 'people', 'conflict', 'personal'];

function unwrapLayer7(raw) {
  let v = raw;
  for (let i = 0; i < 3; i++) {
    if (v && typeof v === 'object') return v;
    if (typeof v !== 'string') return null;
    try { v = JSON.parse(v); } catch (e) { return null; }
  }
  return typeof v === 'object' ? v : null;
}

/** The person's result record and five-way Part 1 key, or nulls: the v2 envelope when
 *  the run wrote one, else the legacy synthesis (most member accounts, 21 Nov 2026). */
async function loadEdna(userId) {
  const r = await query(`
    SELECT layer7_result, layer1_core_type, layer2_subtype FROM user_quiz_results
    WHERE UPPER(user_id::text) = UPPER($1)
    ORDER BY completed_at DESC LIMIT 1
  `, [userId]);
  if (r.rows.length === 0) return { typeKey: null, result: null };
  const latest = unwrapLayer7(r.rows[0].layer7_result);
  if (latest && latest.ednaV2 && latest.ednaV2.result) {
    return { typeKey: fiveWayKey(latest.ednaV2.result), result: latest.ednaV2.result };
  }
  const legacy = legacyResult(r.rows[0]);
  if (!legacy) return { typeKey: null, result: null };
  return { typeKey: fiveWayKey(legacy), result: legacy };
}
async function loadTypeKey(userId) { return (await loadEdna(userId)).typeKey; }

/** The order a type begins with (BS-AI-001 §2). Null = Mixed, must choose per decision. */
function defaultOrder(typeKey) {
  if (typeKey === 'architect' || typeKey === 'architect-leaning') return 'logic_first';
  if (typeKey === 'alchemist' || typeKey === 'alchemist-leaning') return 'feeling_first';
  return null;
}

async function ownDecision(req, res) {
  const r = await query('SELECT * FROM decision WHERE id = $1', [req.params.id]);
  if (r.rows.length === 0 || String(r.rows[0].user_id).toUpperCase() !== String(req.userId).toUpperCase()) {
    res.status(404).json({ error: 'not_found', message: 'That decision was not found.' });
    return null;
  }
  return r.rows[0];
}

/* ------------------------------------------------- §3.1 Decisions and the Frame */

/** POST /decisions — {text, kind, order?, urgent?, awareness_practice?} */
router.post('/decisions', async (req, res) => {
  try {
    const { text, kind = 'new', order, urgent = false, awareness_practice = false } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'validation', message: 'Write the decision in your own words.' });
    }
    if (!['new', 'started', 'made'].includes(kind)) {
      return res.status(400).json({ error: 'validation', message: 'kind must be new, started or made.' });
    }
    if (order && !['logic_first', 'feeling_first'].includes(order)) {
      return res.status(400).json({ error: 'validation', message: 'order must be logic_first or feeling_first.' });
    }

    const typeKey = await loadTypeKey(req.userId);
    const preset = defaultOrder(typeKey);
    let chosen = order || preset;
    if (!chosen) {
      /* Mixed with no order sent (BS-AI-001 §2: Mixed must choose one) */
      return res.status(400).json({ error: 'order_required', message: 'Choose the order to begin with: Logic first or Feeling first.' });
    }
    /* A core type may take the other order only as awareness practice (BS-AI-001 §2). */
    if ((typeKey === 'architect' || typeKey === 'alchemist') && order && order !== preset && !awareness_practice) {
      return res.status(400).json({
        error: 'awareness_practice',
        message: 'That is your other loop. Tick awareness practice to begin with it.',
      });
    }

    const gate = await guestGate(req.userId);
    if (gate) return res.status(gate.status).json(gate.body);

    const r = await query(`
      INSERT INTO decision (user_id, kind, "order", awareness_practice, urgent, text)
      VALUES ($1::uuid, $2, $3, $4, $5, $6) RETURNING *
    `, [req.userId, kind, chosen, !!awareness_practice, !!urgent, String(text).trim()]);
    await guestSpend(req.userId);
    res.status(201).json({ decision: r.rows[0], type_key: typeKey });
  } catch (e) {
    console.error('[DI] create decision failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side. Nothing you wrote is lost. Try again, or come back in a few minutes.' });
  }
});

/** GET /decisions — the caller's decisions, newest first */
router.get('/decisions', async (req, res) => {
  try {
    const r = await query(`
      SELECT * FROM decision WHERE UPPER(user_id::text) = UPPER($1)
      ORDER BY opened_at DESC LIMIT 100
    `, [req.userId]);
    res.json({ decisions: r.rows });
  } catch (e) {
    console.error('[DI] list decisions failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** GET /decisions/:id — the decision, every box entry by round, readiness, log row */
router.get('/decisions/:id', async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    const entries = await query(
      'SELECT * FROM decision_entry WHERE decision_id = $1 ORDER BY round, created_at', [d.id]);
    const log = await query(
      'SELECT * FROM decision_log WHERE decision_id = $1 LIMIT 1', [d.id]);
    res.json({ decision: d, entries: entries.rows, log: log.rows[0] || null });
  } catch (e) {
    console.error('[DI] get decision failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * PUT /decisions/:id/boxes/:box — write or replace the person's entry for round r.
 * Body: {text, round?, loop?}. Box 4 is rejected until Boxes 2 and 3 have an entry
 * (BS-AI-001 §4; BS-AI-004 §3.1). The first Send opens the Decision Log row,
 * status "in the Frame" (BS-AI-003 §4.7).
 */
router.put('/decisions/:id/boxes/:box', async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    const box = req.params.box;
    if (!BOXES.includes(box)) {
      return res.status(400).json({ error: 'validation', message: 'Unknown box.' });
    }
    if (d.status === 'checked' || d.status === 'reviewed') {
      return res.status(409).json({ error: 'checked', message: 'This decision has been checked. Open it in your log.' });
    }
    const { text, round = d.rounds, loop = null } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'validation', message: 'Write something in the box first.' });
    }
    if (box === 'box4') {
      const have = await query(`
        SELECT DISTINCT box FROM decision_entry WHERE decision_id = $1 AND box IN ('box2','box3')
      `, [d.id]);
      if (have.rows.length < 2) {
        return res.status(409).json({
          error: 'box4_early',
          message: 'Fill both checking boxes before your decision. The loop needs its round.',
        });
      }
    }

    /* replace the person's entry for that box and round, else insert */
    const existing = await query(`
      SELECT id FROM decision_entry
      WHERE decision_id = $1 AND box = $2 AND round = $3 AND UPPER(author_user_id::text) = UPPER($4)
    `, [d.id, box, round, req.userId]);
    let entry;
    if (existing.rows.length) {
      entry = (await query(
        'UPDATE decision_entry SET text = $1, loop = $2, updated_at = now() WHERE id = $3 RETURNING *',
        [String(text).trim(), loop, existing.rows[0].id])).rows[0];
    } else {
      entry = (await query(`
        INSERT INTO decision_entry (decision_id, box, round, loop, text, author_user_id)
        VALUES ($1, $2, $3, $4, $5, $6::uuid) RETURNING *
      `, [d.id, box, round, loop, String(text).trim(), req.userId])).rows[0];
    }
    await query('UPDATE decision SET status = $2, updated_at = now() WHERE id = $1', [d.id, 'in_frame']);

    /* the log row from the first Send, updated at every step */
    const began = d.order === 'logic_first' ? 'logic' : 'feeling';
    await query(`
      INSERT INTO decision_log (user_id, decision_id, text, "order", began_loop, rounds, urgent, written_by)
      SELECT $1::uuid, $2, $3, $4, $5, $6, $7, 'mentor'
      WHERE NOT EXISTS (SELECT 1 FROM decision_log WHERE decision_id = $2)
    `, [req.userId, d.id, d.text, d.order, began, d.rounds, d.urgent]);
    await query(
      'UPDATE decision_log SET rounds = $2, updated_at = now() WHERE decision_id = $1',
      [d.id, d.rounds]);

    res.json({ entry });
  } catch (e) {
    console.error('[DI] box write failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side. Nothing you wrote is lost.' });
  }
});

/** POST /decisions/:id/rounds — go round again: opens Box 2 and 3 for round r+1 */
router.post('/decisions/:id/rounds', async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    const r = await query(
      'UPDATE decision SET rounds = rounds + 1, updated_at = now() WHERE id = $1 RETURNING *', [d.id]);
    await query('UPDATE decision_log SET rounds = $2, updated_at = now() WHERE decision_id = $1',
      [d.id, r.rows[0].rounds]);
    res.json({ decision: r.rows[0] });
  } catch (e) {
    console.error('[DI] round failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** POST /decisions/:id/save and /reopen — turns count on from where they stopped */
router.post('/decisions/:id/save', async (req, res) => {
  const d = await ownDecision(req, res); if (!d) return;
  const r = await query("UPDATE decision SET status = 'saved', updated_at = now() WHERE id = $1 RETURNING *", [d.id]);
  res.json({ decision: r.rows[0] });
});
router.post('/decisions/:id/reopen', async (req, res) => {
  /* a checked decision may be reopened; the second Check is not charged again unless
     15 further turns have passed (BS-AI-007 §3) — the charge rule lives in /check */
  const d = await ownDecision(req, res); if (!d) return;
  const r = await query("UPDATE decision SET status = 'in_frame', updated_at = now() WHERE id = $1 RETURNING *", [d.id]);
  res.json({ decision: r.rows[0] });
});

/* ------------------------------------------------- §3.1 the mentor and Check (BS-AI-004 §4) */

/**
 * POST /decisions/:id/mentor — one mentor turn: {event, text?, mentor?}.
 * The other mentor's read: {event:'other_read', mentor:'architect'|'alchemist'} —
 * allowed once per decision, never charged (BS-AI-005 §6).
 */
router.post('/decisions/:id/mentor', async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    const { event = 'replied', text = null, mentor = null } = req.body || {};
    if (event === 'other_read') {
      const prior = await query(
        "SELECT count(*)::int AS n FROM mentor_turn WHERE decision_id = $1 AND event = 'other_read'", [d.id]);
      if (prior.rows[0].n >= 1) {
        return res.status(409).json({ error: 'other_read_used', message: 'The other mentor has already read this decision once.' });
      }
    }
    /* turn 15 → the app must confirm a further credit before turn 16 (BS-AI-004 §4 step 3) */
    if (d.turn_count >= 15 && d.turn_count % 15 === 0 && !req.body.confirm_further_credit) {
      return res.status(402).json({
        error: 'further_credit',
        message: 'This decision has used 15 mentor turns. Carrying on will use a second credit at Check.',
      });
    }
    const entries = (await query(
      'SELECT * FROM decision_entry WHERE decision_id = $1 ORDER BY round, created_at', [d.id])).rows;
    const { typeKey, result } = await loadEdna(req.userId);
    const out = await mentorTurn({
      userId: req.userId, decision: d, entries, typeKey, result, event,
      personText: text, mentorOverride: mentor,
    });
    res.json({ mentor: out.mentor, response: out.json, turn: d.turn_count + 1 });
  } catch (e) {
    if (e.code === 'unavailable') {
      return res.status(503).json({ error: 'mentor_unavailable', message: 'Your mentor is not available right now. Your boxes are saved.' });
    }
    console.error('[DI] mentor turn failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side. Nothing you wrote is lost.' });
  }
});

/**
 * POST /decisions/:id/check — the mentor turn with event:check: the readiness read and
 * the log line; charges one credit; writes the log row and the review date.
 */
router.post('/decisions/:id/check', async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    if (d.status === 'checked' || d.status === 'reviewed') {
      return res.status(409).json({ error: 'checked', message: 'This decision has been checked. Open it in your log.' });
    }
    /* credit state before the model is called (BS-AI-004 §4 step 3) */
    if (process.env.DI_OPEN_ALL !== 'true' && (await credits.balance(req.userId)) <= 0) {
      return res.status(402).json({ error: 'out_of_credits', message: 'You have used your decisions. Top up to carry on. Your log, saved decisions and reviews stay open.' });
    }
    if ((await credits.checksToday(req.userId)) >= 10) {
      return res.status(429).json({ error: 'daily_cap', message: 'You have checked 10 decisions today. The cap resets at midnight.' });
    }
    const entries = (await query(
      'SELECT * FROM decision_entry WHERE decision_id = $1 ORDER BY round, created_at', [d.id])).rows;
    const have = new Set(entries.map((e) => e.box));
    if (!have.has('box4')) {
      return res.status(409).json({ error: 'box4_missing', message: 'Write your decision in the last box first.' });
    }
    const { typeKey, result } = await loadEdna(req.userId);
    const out = await mentorTurn({ userId: req.userId, decision: d, entries, typeKey, result, event: 'check' });
    const j = out.json;
    if (j.kind === 'harm_self' || j.kind === 'harm_others') {
      /* the safety process: not logged, not charged (BS-AI-004 §4 step 7) */
      return res.json({ mentor: out.mentor, response: j, charged: false });
    }

    /* the log row: readiness, decided text, loops, switch, review date, time to decide */
    const loops = { logic_first: { began: 'logic', end: 'logic' }, feeling_first: { began: 'feeling', end: 'feeling' } }[d.order];
    const endEntry = entries.filter((e) => e.box === 'end').pop();
    const box4 = entries.filter((e) => e.box === 'box4').pop();
    const finished = (box4 && box4.loop) || (endEntry && endEntry.loop) || loops.end;
    const readMap = { Ready: 'ready', 'One more round': 'one_more_round', 'Not yet': 'not_yet' };
    const readKey = j.readiness ? (readMap[Object.keys(readMap).find((k) => j.readiness.read.startsWith(k))] || null) : null;
    const notYet = readKey === 'not_yet';
    const reviewDate = (req.body && req.body.review_date) || null; /* default three months (BS-AI-004 §10.3) */
    /* dates come from the backend, never the model (BS-AI-005 v1.1 DATES; glue per
       Fariza, 24 Nov): the model writes the tokens {today} and {review} in log_line and
       they are replaced here. A log line without tokens or missing entirely falls back
       to the server-composed line, so every Check still ends with a dated log line. */
    const revShown = reviewDate ? new Date(reviewDate) : (function (x) { x.setMonth(x.getMonth() + 3); return x; })(new Date());
    const todayIso = new Date().toISOString().slice(0, 10);
    const revIso = revShown.toISOString().slice(0, 10);
    /* the model may also repeat the log line (tokens included) inside the reply it shows */
    if (typeof j.reply === 'string') {
      j.reply = j.reply.split('{today}').join(todayIso).split('{review}').join(revIso);
    }
    if (j.log_line && typeof j.log_line === 'string') {
      j.log_line = j.log_line.split('{today}').join(todayIso).split('{review}').join(revIso);
    } else {
      j.log_line = serverLogLine({
        decisionText: d.text, order: d.order, rounds: d.rounds, warning: j.warning,
        decidedText: box4 ? box4.text : null, restsOn: j.readiness ? j.readiness.rests_on : null,
        reviewDate: revShown,
      });
    }
    await query(`
      UPDATE decision_log SET
        began_loop = $2, finished_loop = $3, switched = $4, rounds = $5,
        readiness = $6, rests_on = $7, decided_text = $8, warnings = $9::jsonb,
        review_date = COALESCE($10::date, (CURRENT_DATE + interval '3 months')::date),
        time_to_decide = now() - $11::timestamptz, written_by = 'mentor', updated_at = now()
      WHERE decision_id = $1
    `, [d.id, loops.began, finished, loops.began !== finished, d.rounds,
      readKey, j.readiness ? j.readiness.rests_on : null, notYet ? null : (box4 ? box4.text : null),
      JSON.stringify(j.warning ? [j.warning] : []), reviewDate, d.opened_at]);
    if (notYet) {
      /* 'Not yet' (BS-AI-005: "Not yet: Box X is empty") means the Frame is not finished: the
         decision is not logged as decided and has no review date; it stays In the Frame with the
         read beside it, to fill the box and Check again (Munawar, 24 Nov: a 'Decided' row with a
         'Not yet' read showed no real decision) */
      await query('UPDATE decision_log SET review_date = NULL, updated_at = now() WHERE decision_id = $1', [d.id]);
    }

    /* one credit at the first Check; a re-check after reopening charges again only per
       further 15 turns (BS-AI-007 §3) */
    const prior = await query(
      "SELECT count(*)::int AS n FROM credit_ledger WHERE decision_id = $1 AND reason IN ('check','further_turns')", [d.id]);
    const owed = 1 + Math.floor(Math.max(0, d.turn_count - 15) / 15);
    let ledger = null;
    if (process.env.DI_OPEN_ALL === 'true') { /* open day: nothing charged */ }
    else if (prior.rows[0].n < owed || prior.rows[0].n === 0) {
      ledger = await credits.charge(req.userId, {
        decisionId: d.id, mentorTurnId: out.turnRow.id,
        reason: prior.rows[0].n === 0 ? 'check' : 'further_turns',
      });
      await query('UPDATE mentor_turn SET charged = true WHERE id = $1', [out.turnRow.id]);
    }
    if (!notYet) await query("UPDATE decision SET status = 'checked', checked_at = now(), updated_at = now() WHERE id = $1", [d.id]);
    const log = await query('SELECT * FROM decision_log WHERE decision_id = $1', [d.id]);

    /* N9 (balance under 20 %, in-app only) and N10 (zero: one email) — BS-AI-009 */
    if (ledger) {
      const left = await credits.balance(req.userId);
      const granted = (await query(
        'SELECT COALESCE(sum(amount),0)::int AS n FROM credit_grant WHERE UPPER(user_id::text) = UPPER($1) AND (expires_at IS NULL OR expires_at > now())',
        [req.userId])).rows[0].n;
      if (left === 0) {
        notify({ userId: req.userId, event: 'N10', title: 'You have used your decisions', body: 'Your log, saved decisions and reviews stay open', dedup: 'n10:' + req.userId + ':' + new Date().toISOString().slice(0, 10) })
          .then((fresh) => fresh && queueGhl({ userId: req.userId, event: 'N10', dedup: 'n10:' + req.userId + ':' + new Date().toISOString().slice(0, 10), extra: {} }))
          .catch(() => {});
      } else if (granted > 0 && left / granted < 0.2) {
        notify({ userId: req.userId, event: 'N9', title: left + (left === 1 ? ' decision' : ' decisions') + ' left', body: 'Your allowance is getting low', dedup: 'n9:' + req.userId + ':' + granted }).catch(() => {});
      }
    }
    res.json({ mentor: out.mentor, response: j, charged: !!ledger, ledger_id: ledger ? ledger.id : null, log: log.rows[0], still_open: notYet });
  } catch (e) {
    if (e.code === 'out_of_credits') {
      return res.status(402).json({ error: 'out_of_credits', message: 'You have used your decisions. Top up to carry on.' });
    }
    if (e.code === 'unavailable') {
      return res.status(503).json({ error: 'mentor_unavailable', message: 'Your mentor is not available right now. Your boxes are saved.' });
    }
    console.error('[DI] check failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side. Nothing you wrote is lost.' });
  }
});

/**
 * GET /profile — what the app shell needs to draw the chrome: the five-way type key,
 * the person's name, the credit balance and whether any log row exists (first open).
 */
router.get('/profile', async (req, res) => {
  try {
    const { typeKey } = await loadEdna(req.userId);
    const u = await query(
      'SELECT first_name, last_name, name, email, tier, photo_url FROM users WHERE UPPER(id::text) = UPPER($1)', [req.userId]);
    const logN = await query(
      'SELECT count(*)::int AS n FROM decision_log WHERE UPPER(user_id::text) = UPPER($1)', [req.userId]);
    const row = u.rows[0] || {};
    const first = row.first_name || (row.name ? String(row.name).split(/\s+/)[0] : null) || null;
    const purchased = (await query(
      'SELECT 1 FROM user_quiz_results WHERE UPPER(user_id::text) = UPPER($1) AND full_result_purchased = true LIMIT 1',
      [req.userId])).rows.length > 0;
    /* the app's tier states (BS-AI-003): free · di (£99) · entry (membership: rooms open) */
    const rawTier = (row.tier || '').toLowerCase();
    const member = rawTier && ['free', 'none', ''].indexOf(rawTier) === -1;
    const guest = member || purchased ? null : await guestState(req.userId);
    /* the Settings profile fields (0006); a separate read so /profile keeps working on a
       database the migration has not reached yet */
    let extra = {};
    try {
      extra = (await query(
        'SELECT phone, country, time_zone, business_name FROM users WHERE UPPER(id::text) = UPPER($1)',
        [req.userId])).rows[0] || {};
    } catch (e) { extra = {}; }
    /* the subscription state GHL last reported (0007), read on its own for the same reason */
    let sub = {};
    try {
      sub = (await query(
        'SELECT subscription_state, subscription_state_at, subscription_ends_at, subscription_next_retry FROM users WHERE UPPER(id::text) = UPPER($1)',
        [req.userId])).rows[0] || {};
    } catch (e) { sub = {}; }
    /* Screen settings kept on the account (0008) and a pending deletion; signing in again
       during the 14 days cancels the deletion (BS-AI-003 §9.2) */
    let acct = {};
    try {
      acct = (await query('SELECT screen_settings FROM users WHERE UPPER(id::text) = UPPER($1)', [req.userId])).rows[0] || {};
    } catch (e) { acct = {}; }
    let deletion = { pending: null, cancelled: false };
    try { deletion = await accountDeletion.cancelOnSignIn(req.userId, await verifyBearer(req)); } catch (e) { /* 0008 not applied yet */ }
    res.json({
      screen: acct.screen_settings || null,
      deletion_after: deletion.pending || null,
      deletion_cancelled: deletion.cancelled || undefined,
      subscription: sub.subscription_state ? {
        state: sub.subscription_state,
        since: sub.subscription_state_at || null,
        ends_at: sub.subscription_ends_at || null,
        next_retry: sub.subscription_next_retry || null,
      } : null,
      type_key: typeKey,
      phone: extra.phone || null,
      country: extra.country || null,
      time_zone: extra.time_zone || null,
      business_name: extra.business_name || null,
      /* what the member actually holds, for Settings; `tier` below is the app's gate and
         reads 'entry' for everyone while DI_OPEN_ALL is on */
      membership: member ? rawTier : purchased ? 'di' : 'free',
      first_name: first,
      last_name: row.last_name || null,
      email: row.email || null,
      credits: await credits.balance(req.userId),
      photo_url: row.photo_url || null,
      first_open: logN.rows[0].n === 0,
      purchased,
      tier: process.env.DI_OPEN_ALL === 'true' ? 'entry' : member ? 'entry' : purchased ? 'di' : 'free',
      guest: guest && !guest.ended
        ? { days_left: guest.days_left, decisions_left: guest.decisions_left, ends_at: guest.ends_at }
        : guest ? { ended: true } : null,
    });
  } catch (e) {
    console.error('[DI] profile failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * GET /edna — the result record in words for the My E-DNA screen (BS-AI-004 §3.4;
 * BS-DI-005 §9 fields the basic report uses). Words only, no raw scores on screen.
 */
router.get('/edna', async (req, res) => {
  try {
    const { CONTENT } = require('../services/edna/scoring');
    const r = await query(`
      SELECT layer7_result, layer1_core_type, layer2_subtype, full_result_purchased, completed_at
      FROM user_quiz_results
      WHERE UPPER(user_id::text) = UPPER($1) ORDER BY completed_at DESC
    `, [req.userId]);
    const envs = r.rows.map((row) => {
      const env = unwrapLayer7(row.layer7_result);
      if (env && env.ednaV2 && env.ednaV2.result) return { env, row };
      const legacy = legacyResult(row);
      return legacy ? { env: { ednaV2: { result: legacy } }, row } : null;
    }).filter(Boolean);
    if (!envs.length) return res.json({ taken: false });
    const R = envs[0].env.ednaV2.result;
    const purchased = r.rows.some((row) => row.full_result_purchased);
    const p1 = R.p1 || {}; const p2 = R.p2 || {}; const p3 = R.p3 || {};
    const p4 = R.p4 || {}; const p5 = R.p5 || {}; const p6 = R.p6 || []; const p7 = R.p7 || {};
    const SUB = CONTENT.SUBTYPES || {};

    const core = p1.core;
    /* BS-DI-003 §3.9: Part 2 can set or REVERSE the leaning — result.p2.lean is the final
       one. /profile (fiveWayKey) already applies this; the report said the raw Part 1 lean,
       so the two endpoints could disagree about the same person (seen 22 Dec: profile
       architect-leaning, report "Mixed (Alchemist-leaning)"). One rule everywhere now. */
    const lean = (core === 'mixed' ? ((R.p2 && R.p2.lean) || p1.lean) : p1.lean) || null;
    const first = core === 'architect' ? 'logic' : core === 'alchemist' ? 'feeling'
      : lean === 'architect' ? 'logic' : lean === 'alchemist' ? 'feeling' : null;
    const switched = p1.switched || [];
    /* v1 never measured stress switching: say so rather than claim the loop held */
    const stress = R.legacy
      ? 'Stress switching was not part of your earlier assessment. Retake the E-DNA to measure it.'
      : switched.length
        ? 'Under stress you switched in ' + switched.length + ' context' + (switched.length > 1 ? 's' : '') + ' (' +
          switched.map((s) => s.ctx + ', ' + s.kind + ' switch').join('; ') + '); your loop held everywhere else.'
        : 'Under stress your loop held in every context.';

    let p2result = null; let p2second = null;
    if (p2.result) { p2result = SUB[p2.result] || p2.result; p2second = p2.second ? (SUB[p2.second] || p2.second) : null; }
    else if (p2.likely) p2result = 'Likely subtype: ' + (SUB[p2.likely] || p2.likely);
    else if (p2.pair) p2result = 'Likely mirror pair: ' + p2.pair.map((k) => SUB[k] || k).join(' or ');

    const mixedType = core === 'mixed';
    let retake;
    if (!mixedType) retake = 'Retake available: a retake is a new assessment; the earlier report stays.';
    else {
      const lg = await query(`
        SELECT count(*)::int AS logged,
               count(*) FILTER (WHERE switched = false AND finished_loop IS NOT NULL)::int AS held
        FROM decision_log WHERE UPPER(user_id::text) = UPPER($1)
      `, [req.userId]);
      retake = 'Retake Parts 1 to 3 after Workbook 1 and 10 logged decisions, 8 of them held in the loop they began with. Your log: ' +
        lg.rows[0].logged + ' logged · ' + lg.rows[0].held + ' held.';
    }

    res.json({
      taken: true,
      purchased,
      name: core === 'mixed' && lean
        ? 'Mixed (' + (lean === 'architect' ? 'Architect' : 'Alchemist') + '-leaning)'
        : p1.result || (core === 'architect' ? 'Architect' : core === 'alchemist' ? 'Alchemist' : 'Mixed'),
      first,
      light: mixedType,
      stress,
      p2: { result: p2result, second: p2second },
      p3: (p3.results || []).map((x) => ({ k: x.k, level: x.level, loop: x.loop })),
      p4: (p4.domains || []).map((d) => ({ dom: d.dom, r: d.r })),
      p5: {
        consent: !!p5.consent,
        style: p5.style || null,
        patterns: (p5.patterns && p5.patterns.length) ? p5.patterns.join(' · ') : 'No specific pattern was found.',
        strength: (p5.strengths && p5.strengths[0]) ? p5.strengths[0].n : null,
      },
      p6: (p6 || []).map((d) => ({ dom: d.dom, result: d.result })),
      p7: ((p7.beliefs) || []).map((b) => ({ belief: b.belief, result: b.none ? 'No single answer' : b.result })),
      retake,
      assessments: envs.map((x) => {
        /* the same final-lean rule as the headline (BS-DI-003 §3.9): the history row
           said the raw Part 1 lean and disagreed with the name above it (seen 22 Dec) */
        const xr = x.env.ednaV2.result; const xp1 = xr.p1 || {};
        const xlean = (xp1.core === 'mixed' ? ((xr.p2 && xr.p2.lean) || xp1.lean) : xp1.lean) || null;
        return {
          date: x.row.completed_at,
          name: xp1.core === 'mixed' && xlean
            ? 'Mixed (' + (xlean === 'architect' ? 'Architect' : 'Alchemist') + '-leaning)'
            : xp1.result || '',
          purchased: !!x.row.full_result_purchased,
        };
      }),
    });
  } catch (e) {
    console.error('[DI] edna failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** PUT /profile — first and last name (BS-AI-003 §9.1 Profile; photo upload comes later) */
router.put('/profile', async (req, res) => {
  try {
    const { first_name = null, last_name = null } = req.body || {};
    if (!first_name || !String(first_name).trim()) {
      return res.status(400).json({ error: 'validation', message: 'Your first name is needed for the room circles.' });
    }
    await query(
      'UPDATE users SET first_name = $2, last_name = $3 WHERE UPPER(id::text) = UPPER($1)',
      [req.userId, String(first_name).trim(), last_name ? String(last_name).trim() : null]);
    /* Settings · Profile (0006): only the fields the client sent, so the older clients that
       send names alone leave the rest as they are */
    const b = req.body || {};
    const clean = (v, n) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
    const sets = []; const vals = [req.userId];
    if ('phone' in b) {
      const ph = clean(b.phone, 32);
      if (ph && !/^\+?[0-9 ()-]{6,32}$/.test(ph)) {
        return res.status(400).json({ error: 'validation', message: 'Write the phone number with digits only, for example +44 7700 900000.' });
      }
      vals.push(ph); sets.push('phone = $' + vals.length);
    }
    if ('country' in b) { vals.push(clean(b.country, 64)); sets.push('country = $' + vals.length); }
    if ('time_zone' in b) {
      const tz = clean(b.time_zone, 64);
      if (tz) { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); } catch (e) { return res.status(400).json({ error: 'validation', message: 'Choose a time zone from the list.' }); } }
      vals.push(tz); sets.push('time_zone = $' + vals.length);
    }
    if ('business_name' in b) { vals.push(clean(b.business_name, 120)); sets.push('business_name = $' + vals.length); }
    if (sets.length) {
      await query('UPDATE users SET ' + sets.join(', ') + ' WHERE UPPER(id::text) = UPPER($1)', vals);
    }
    res.json({ saved: true });
  } catch (e) {
    console.error('[DI] profile save failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * PUT /profile/photo — the room-circle photo (BS-AI-003 §7.3: square crop, JPEG or PNG).
 * The client downscales to ~256px before sending; the image is stored inline on the user
 * row as a data URL and served back through /profile and the room members, so no file
 * store is needed for a small avatar. Cap 400 KB after encoding.
 */
router.put('/profile/photo', express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const { data = null, mime = 'image/jpeg' } = req.body || {};
    if (data === null) {
      await query("UPDATE users SET photo_url = NULL WHERE UPPER(id::text) = UPPER($1)", [req.userId]);
      return res.json({ saved: true, removed: true });
    }
    if (!['image/jpeg', 'image/png'].includes(mime)) {
      return res.status(400).json({ error: 'type', message: 'JPEG or PNG, square crop.' });
    }
    if (String(data).length > 400 * 1024) {
      return res.status(400).json({ error: 'size', message: 'That photo is too large. A square crop around 256 px works best.' });
    }
    await query('UPDATE users SET photo_url = $2 WHERE UPPER(id::text) = UPPER($1)',
      [req.userId, 'data:' + mime + ';base64,' + String(data)]);
    res.json({ saved: true });
  } catch (e) {
    console.error('[DI] photo save failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** GET /credits — balance, grants, expiry, the ledger (BS-AI-007 §7) */
router.get('/credits', async (req, res) => {
  try {
    res.json(await credits.statement(req.userId));
  } catch (e) {
    console.error('[DI] credits failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/* ------------------------------------------------- §3.2 The log and the review */

/** GET /log?view=mine|room&context=&stress=&loop=&workbook=&status=&page= */
router.get('/log', async (req, res) => {
  try {
    const { view = 'mine', context, stress, loop, workbook, status } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const conds = ['UPPER(user_id::text) = UPPER($1)'];
    const args = [req.userId];
    conds.push(view === 'room' ? 'room_id IS NOT NULL' : 'room_id IS NULL');
    if (context && CONTEXTS.includes(context)) { args.push(context); conds.push(`context = $${args.length}`); }
    if (stress === 'true') conds.push('urgent = true');
    if (loop === 'logic' || loop === 'feeling') { args.push(loop); conds.push(`began_loop = $${args.length}`); }
    if (workbook) { args.push(workbook); conds.push(`workbook_id = $${args.length}::uuid`); }
    if (status === 'in_frame') conds.push('readiness IS NULL AND decided_text IS NULL');
    if (status === 'decided') conds.push('decided_text IS NOT NULL');
    if (status === 'review_due') conds.push('review_date <= CURRENT_DATE AND outcome IS NULL');
    if (status === 'reviewed') conds.push('outcome IS NOT NULL');
    const r = await query(`
      SELECT * FROM decision_log WHERE ${conds.join(' AND ')}
      ORDER BY date DESC, created_at DESC LIMIT 50 OFFSET ${(page - 1) * 50}
    `, args);
    const total = await query(`SELECT count(*)::int AS n FROM decision_log WHERE ${conds.join(' AND ')}`, args);
    res.json({ rows: r.rows, total: total.rows[0].n, page });
  } catch (e) {
    console.error('[DI] log list failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** POST /log/manual — a hand-written row (written_by = person; plain, not shaded) */
router.post('/log/manual', async (req, res) => {
  try {
    const { text, context = null, date = null, decided_text = null } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'validation', message: 'Write the decision in your own words.' });
    }
    if (context && !CONTEXTS.includes(context)) {
      return res.status(400).json({ error: 'validation', message: 'Unknown context.' });
    }
    const r = await query(`
      INSERT INTO decision_log (user_id, text, context, decided_text, date, written_by)
      VALUES ($1::uuid, $2, $3, $4, COALESCE($5::date, CURRENT_DATE), 'person') RETURNING *
    `, [req.userId, String(text).trim(), context, decided_text, date]);
    res.status(201).json({ row: r.rows[0] });
  } catch (e) {
    console.error('[DI] manual row failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** GET /log/summary — the counters and "How you decide" (BS-AI-003 §3, last 30 days) */
router.get('/log/summary', async (req, res) => {
  try {
    const r = await query(`
      SELECT
        count(*)::int                                                   AS decisions,
        count(*) FILTER (WHERE decided_text IS NOT NULL)::int           AS decided,
        count(*) FILTER (WHERE decided_text IS NULL AND outcome IS NULL)::int AS in_frame,
        count(*) FILTER (WHERE switched = true)::int                    AS switched,
        count(*) FILTER (WHERE began_loop = 'logic')::int               AS began_logic,
        count(*) FILTER (WHERE began_loop = 'feeling')::int             AS began_feeling,
        count(*) FILTER (WHERE switched = false AND finished_loop IS NOT NULL)::int AS held,
        count(*) FILTER (WHERE finished_loop IS NOT NULL)::int          AS finished,
        count(*) FILTER (WHERE outcome = 'held')::int                   AS reviews_held,
        count(*) FILTER (WHERE outcome = 'changed_direction')::int      AS reviews_changed,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM time_to_decide)) AS median_seconds,
        min(extract(epoch FROM time_to_decide))                         AS fastest_seconds
      FROM decision_log
      WHERE UPPER(user_id::text) = UPPER($1) AND date >= CURRENT_DATE - 30
    `, [req.userId]);
    const ctx = await query(`
      SELECT context, count(*)::int AS n FROM decision_log
      WHERE UPPER(user_id::text) = UPPER($1) AND date >= CURRENT_DATE - 30 AND switched = true
        AND context IS NOT NULL
      GROUP BY context ORDER BY n DESC
    `, [req.userId]);
    res.json({ summary: r.rows[0], switched_contexts: ctx.rows });
  } catch (e) {
    console.error('[DI] summary failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** POST /log/:id/review — {q1, q2, q3, outcome}; the mentor turns come with step 3 */
router.post('/log/:id/review', async (req, res) => {
  try {
    const { q1 = null, q2 = null, q3 = null, outcome } = req.body || {};
    if (!['held', 'held_in_part', 'changed_direction', 'reopened'].includes(outcome)) {
      return res.status(400).json({ error: 'validation', message: 'Pick an outcome: held, held in part, changed direction or reopened.' });
    }
    const r = await query(`
      UPDATE decision_log SET outcome = $2, review_answers = $3::jsonb, updated_at = now()
      WHERE id = $1 AND UPPER(user_id::text) = UPPER($4) RETURNING *
    `, [req.params.id, outcome, JSON.stringify({ q1, q2, q3 }), req.userId]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'not_found', message: 'That row was not found.' });
    if (r.rows[0].decision_id) {
      await query("UPDATE decision SET status = 'reviewed', updated_at = now() WHERE id = $1", [r.rows[0].decision_id]);
    }
    res.json({ row: r.rows[0] });
  } catch (e) {
    console.error('[DI] review failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/* ------------------------------------------------- §3.1 Attachments (BS-AI-004 step 5)
   The adopted default (BS-AI-012 §6 item 19): PDF, Word, text, images; 10 MB; five per
   decision. The extract enters the box only on confirm (BS-AI-007 §5). The file arrives
   as JSON base64 ({filename, mime, data}); 10 MB of file is ~13.7 MB of base64. */

const attachmentBody = express.json({ limit: '15mb' });

/** POST /decisions/:id/attachments — {box, filename, mime, data (base64)} */
router.post('/decisions/:id/attachments', attachmentBody, async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    const { box = 'box1', filename, mime, data } = req.body || {};
    if (!filename || !mime || !data) {
      return res.status(400).json({ error: 'validation', message: 'Send the file name, its type and its content.' });
    }
    if (!BOXES.includes(box)) return res.status(400).json({ error: 'validation', message: 'Not a box of the Frame.' });
    let buffer;
    try { buffer = Buffer.from(String(data), 'base64'); } catch (e) { buffer = null; }
    if (!buffer || !buffer.length) return res.status(400).json({ error: 'validation', message: 'That file could not be read.' });
    const a = await attachments.createAttachment({
      userId: req.userId, decisionId: d.id, box, filename: String(filename).slice(0, 200), mime, buffer,
    });
    res.status(201).json({ attachment: a });
  } catch (e) {
    if (['type', 'size', 'cap', 'unreadable'].includes(e.code)) {
      return res.status(400).json({ error: e.code, message: e.message });
    }
    if (e.code === 'unavailable') {
      return res.status(503).json({ error: 'mentor_unavailable', message: 'The extract could not be made right now. Your file was not kept; try again in a few minutes.' });
    }
    console.error('[DI] attach failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** GET /decisions/:id/attachments — the decision's live attachments, without the bytes */
router.get('/decisions/:id/attachments', async (req, res) => {
  try {
    const d = await ownDecision(req, res); if (!d) return;
    const r = await query(`
      SELECT id, box, filename, mime, size, extract, confirmed_at, created_at
      FROM attachment WHERE decision_id = $1 AND deleted_at IS NULL ORDER BY created_at
    `, [d.id]);
    res.json({ attachments: r.rows });
  } catch (e) {
    console.error('[DI] attachments list failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** POST /attachments/:id/confirm — the extract enters the box */
router.post('/attachments/:id/confirm', async (req, res) => {
  try {
    const a = await attachments.confirmAttachment({ id: req.params.id, userId: req.userId });
    if (!a) return res.status(404).json({ error: 'not_found', message: 'That attachment was not found.' });
    res.json({ attachment: { id: a.id, confirmed_at: a.confirmed_at } });
  } catch (e) {
    console.error('[DI] attach confirm failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** DELETE /attachments/:id */
router.delete('/attachments/:id', async (req, res) => {
  try {
    const gone = await attachments.deleteAttachment({ id: req.params.id, userId: req.userId });
    if (!gone) return res.status(404).json({ error: 'not_found', message: 'That attachment was not found.' });
    res.json({ removed: true });
  } catch (e) {
    console.error('[DI] attach delete failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** GET /attachments/:id/file — the stored bytes back to their owner */
router.get('/attachments/:id/file', async (req, res) => {
  try {
    const a = (await query(
      'SELECT filename, mime, file_data FROM attachment WHERE id = $1 AND UPPER(user_id::text) = UPPER($2) AND deleted_at IS NULL',
      [req.params.id, req.userId])).rows[0];
    if (!a || !a.file_data) return res.status(404).json({ error: 'not_found', message: 'That attachment was not found.' });
    res.setHeader('content-type', a.mime || 'application/octet-stream');
    res.setHeader('content-disposition', 'attachment; filename="' + String(a.filename || 'file').replace(/"/g, '') + '"');
    res.send(a.file_data);
  } catch (e) {
    console.error('[DI] attach file failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/** GET /log/reviews/due — rows whose review date has come (Needs you) */
/**
 * Settings · Profile · Change email (25 Nov): after Cognito has confirmed the new address
 * (the member typed the code it emailed), the client calls this with its refreshed ID
 * token. Only a VERIFIED Cognito ID token is accepted — never x-user-id — and only an
 * email Cognito marks verified is copied to the member's row. The account id (the Cognito
 * sub) does not change, so results, decisions, rooms and credits stay exactly as they are.
 */
router.post('/account/email-sync', async (req, res) => {
  try {
    const p = await verifyBearer(req);
    if (!p || p.token_use !== 'id' || !p.sub) {
      return res.status(401).json({ error: 'verified_token_required', message: 'Sign in again, then try once more.' });
    }
    const email = String(p.email || '').trim().toLowerCase();
    if (!email || (p.email_verified !== true && p.email_verified !== 'true')) {
      return res.status(409).json({ error: 'not_verified', message: 'The new address is not confirmed yet. Enter the code from the email.' });
    }
    const taken = await query(
      'SELECT 1 FROM users WHERE LOWER(email) = $1 AND UPPER(id::text) <> UPPER($2) LIMIT 1', [email, p.sub]);
    if (taken.rows.length) {
      return res.status(409).json({ error: 'email_in_use', message: 'Another account already uses that email.' });
    }
    const r = await query('UPDATE users SET email = $2 WHERE UPPER(id::text) = UPPER($1) RETURNING email', [p.sub, email]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found', message: 'Your account was not found.' });
    console.log(`✉️ [DI] email changed for ${p.sub}`);
    res.json({ saved: true, email });
  } catch (e) {
    console.error('[DI] email sync failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/* Settings · Screen (25 Nov): the six settings, kept on the account so they follow the person
   to every browser and the iOS app. Only the known keys and values are stored. */
const SCREEN_VALUES = {
  font: ['inter', 'verdana', 'arial'], size: [100, 125, 150, 200], spacing: ['standard', 'extra'],
  motion: ['standard', 'reduced'], theme: ['light', 'dark', 'contrast'], transparency: ['standard', 'reduced'],
};
router.put('/profile/screen', async (req, res) => {
  try {
    const given = (req.body && req.body.screen) || {};
    const clean = {};
    Object.keys(SCREEN_VALUES).forEach((k) => {
      const v = k === 'size' ? Number(given[k]) : given[k];
      if (SCREEN_VALUES[k].indexOf(v) >= 0) clean[k] = v;
    });
    await query('UPDATE users SET screen_settings = $2::jsonb WHERE UPPER(id::text) = UPPER($1)', [req.userId, JSON.stringify(clean)]);
    res.json({ saved: true, screen: clean });
  } catch (e) {
    console.error('[DI] screen save failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * Settings · Account · Delete my account (BS-AI-004 §3.4): a verified sign-in, the password
 * (checked by Cognito in the app before this call) and the word DELETE; then 14 days in which
 * signing in cancels it. POST /account/delete/cancel cancels it from the app.
 */
router.post('/account/delete', async (req, res) => {
  try {
    const p = await verifyBearer(req);
    if (!p || !p.sub) return res.status(401).json({ error: 'verified_token_required', message: 'Sign in again, then try once more.' });
    if (String((req.body && req.body.confirm) || '') !== 'DELETE') {
      return res.status(400).json({ error: 'validation', message: 'Type DELETE to confirm.' });
    }
    const after = await accountDeletion.request(p.sub);
    if (!after) return res.status(404).json({ error: 'not_found', message: 'Your account was not found.' });
    console.log(`🗑️ [DI] deletion requested for ${p.sub}, on ${new Date(after).toISOString().slice(0, 10)}`);
    res.json({ requested: true, deletion_after: after });
  } catch (e) {
    console.error('[DI] deletion request failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});
router.post('/account/delete/cancel', async (req, res) => {
  try {
    res.json({ cancelled: await accountDeletion.cancel(req.userId) });
  } catch (e) {
    console.error('[DI] deletion cancel failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * POST /edna/consent — Settings · Consent and sharing · Part 5 comparison (22 Dec 2026).
 * Withdrawing DELETES the stored comparison (style, patterns, strengths) from every stored
 * result and sets consent false — "it is not hidden" (the settings page's own words). The
 * button existed on the website and in the apps with nothing behind it; this is the first
 * wiring. Only {consent:false} is accepted: consent is granted in the assessment itself,
 * and a retake regenerates the comparison.
 */
router.post('/edna/consent', async (req, res) => {
  try {
    if ((req.body || {}).consent !== false) {
      return res.status(400).json({ error: 'validation', message: 'Consent is given in the assessment; here it can only be withdrawn.' });
    }
    const r = await query(
      'SELECT id, layer7_result FROM user_quiz_results WHERE UPPER(user_id::text) = UPPER($1)',
      [req.userId]);
    let changed = 0;
    for (const row of r.rows) {
      const env = unwrapLayer7(row.layer7_result);
      const p5 = env && env.ednaV2 && env.ednaV2.result && env.ednaV2.result.p5;
      if (!p5 || (p5.consent === false && !p5.style && !p5.patterns && !p5.strengths)) continue;
      p5.consent = false;
      delete p5.style; delete p5.patterns; delete p5.strengths;
      await query('UPDATE user_quiz_results SET layer7_result = $2 WHERE id = $1',
        [row.id, JSON.stringify(env)]);
      changed += 1;
    }
    res.json({ withdrawn: true, results_updated: changed });
  } catch (e) {
    console.error('[DI] consent withdraw failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * GET /account/export — Settings · Take a copy · "Download my data" (the person's right
 * under the Privacy Policy): everything held on the account, one JSON document. Verified
 * sign-in required, like deletion — an x-user-id header alone must not export an account.
 */
router.get('/account/export', async (req, res) => {
  try {
    const p = await verifyBearer(req);
    if (!p || !p.sub) return res.status(401).json({ error: 'verified_token_required', message: 'Sign in again, then try once more.' });
    const uid = p.sub;
    const one = async (sql) => (await query(sql, [uid])).rows;
    const user = (await query(`
      SELECT id, email, name, first_name, last_name, phone, country, time_zone, business_name,
             tier, created_at, notify_quiet_hours, notify_group_bundle,
             delete_requested_at, delete_after
      FROM users WHERE UPPER(id::text) = UPPER($1)`, [uid])).rows[0] || null;
    const results = (await query(`
      SELECT layer7_result, layer1_core_type, layer2_subtype, full_result_purchased, completed_at
      FROM user_quiz_results WHERE UPPER(user_id::text) = UPPER($1) ORDER BY completed_at DESC`, [uid]))
      .rows.map((row) => ({
        completed_at: row.completed_at,
        purchased: !!row.full_result_purchased,
        result: (unwrapLayer7(row.layer7_result) || {}).ednaV2
          || { core_type: row.layer1_core_type, subtype: row.layer2_subtype },
      }));
    const out = {
      exported_at: new Date().toISOString(),
      account: user,
      edna_results: results,
      decisions: await one('SELECT * FROM decision WHERE UPPER(user_id::text) = UPPER($1) ORDER BY created_at'),
      decision_entries: await one(
        'SELECT e.* FROM decision_entry e JOIN decision d ON d.id = e.decision_id WHERE UPPER(d.user_id::text) = UPPER($1) ORDER BY e.created_at'),
      decision_log: await one('SELECT * FROM decision_log WHERE UPPER(user_id::text) = UPPER($1) ORDER BY date'),
      rooms: await one(`
        SELECT r.*, m.role AS my_role, m.consent_at AS my_consent_at
        FROM decision_room r JOIN room_member m ON m.room_id = r.id
        WHERE UPPER(m.user_id::text) = UPPER($1) ORDER BY r.created_at`),
      room_entries: await one(`
        SELECT e.* FROM room_entry e JOIN room_member m ON m.id = e.member_id
        WHERE UPPER(m.user_id::text) = UPPER($1) ORDER BY e.created_at`),
      credits: await one('SELECT * FROM credit_ledger WHERE UPPER(user_id::text) = UPPER($1) ORDER BY created_at'),
      notification_prefs: await one('SELECT event, push, email FROM notification_pref WHERE UPPER(user_id::text) = UPPER($1)'),
      devices: await one('SELECT device_name, platform, first_seen_at, last_seen_at FROM auth_device WHERE UPPER(user_id::text) = UPPER($1)'),
    };
    res.setHeader('Content-Disposition', 'attachment; filename="brandscaling-my-data.json"');
    res.json(out);
  } catch (e) {
    console.error('[DI] export failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * POST /edna/purchase/confirm — the app reports a completed App Store / Play Store purchase
 * of the Advanced Report (23 Dec 2026). Verified sign-in required: this grants paid content,
 * so a legacy x-user-id header alone must never reach it. The raw store proof is stored in
 * iap_purchase (iOS: StoreKit 2 signed-transaction JWS; Android: Play purchase token) for
 * server-side re-verification once store API credentials exist; until then the UNIQUE
 * transaction_id stops one receipt from unlocking a second account. Does what the RevenueCat
 * webhook does, but immediately: full_result_purchased, the 10 decisions, the purchase email —
 * each idempotent across both paths (credits dedup on source='purchase_99' per account, the
 * email on the same GHL dedup key the webhook uses).
 */
const IAP_PRODUCTS = ['com.brandscaling.app.edna.fullreport', 'com.brandscaling.edna.full_report'];
router.post('/edna/purchase/confirm', async (req, res) => {
  try {
    const p = await verifyBearer(req);
    if (!p || !p.sub) return res.status(401).json({ error: 'verified_token_required', message: 'Sign in again, then try once more.' });
    const uid = p.sub;
    const b = req.body || {};
    const platform = b.platform;
    const productId = b.product_id;
    const transactionId = typeof b.transaction_id === 'string' ? b.transaction_id.trim() : '';
    if (!['ios', 'android'].includes(platform) || !IAP_PRODUCTS.includes(productId) ||
        !transactionId || transactionId.length > 200) {
      return res.status(400).json({ error: 'validation', message: 'platform, product_id and transaction_id are required.' });
    }
    const existing = await query('SELECT user_id FROM iap_purchase WHERE transaction_id = $1', [transactionId]);
    if (existing.rows.length > 0 && String(existing.rows[0].user_id).toUpperCase() !== String(uid).toUpperCase()) {
      return res.status(409).json({ error: 'claimed', message: 'This purchase is already attached to another account.' });
    }
    if (existing.rows.length === 0) {
      await query(`
        INSERT INTO iap_purchase (user_id, platform, product_id, transaction_id, receipt)
        VALUES ($1::uuid, $2, $3, $4, $5) ON CONFLICT (transaction_id) DO NOTHING
      `, [uid, platform, productId, transactionId,
          typeof b.receipt === 'string' ? b.receipt.slice(0, 20000) : null]);
    }
    const updated = await query(
      'UPDATE user_quiz_results SET full_result_purchased = true WHERE UPPER(user_id::text) = UPPER($1)', [uid]);
    // The same 10 decisions as the web £99 (BS-AI-007) — once per account, whichever path lands first.
    let creditsGranted = false;
    const dup = await query(
      `SELECT 1 FROM credit_grant WHERE UPPER(user_id::text) = UPPER($1) AND source = 'purchase_99' LIMIT 1`, [uid]);
    if (dup.rows.length === 0) {
      await credits.grant(uid, 'purchase_99', 10, { stripeEventId: `iap:${platform}:${transactionId}`.slice(0, 200) });
      creditsGranted = true;
    }
    queueGhl({
      userId: uid,
      event: 'purchase.completed',
      extra: { product: 'detailed_report', source: platform === 'ios' ? 'app_store' : 'play_store' },
      dedup: `purchase.completed:detailed_report:${String(uid).toUpperCase()}`,
    }).catch(() => {});
    res.json({ purchased: true, results_updated: updated.rowCount, credits_granted: creditsGranted });
  } catch (e) {
    console.error('[DI] purchase confirm failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * Settings · Security (25 Nov): the devices this person signs in from. The web app reports
 * itself once per load; the list is what auth_device has seen, newest first.
 */
router.post('/devices/seen', async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || 'Browser').slice(0, 80);
    const platform = String((req.body && req.body.platform) || 'web').slice(0, 20);
    const up = await query(`
      UPDATE auth_device SET last_seen_at = now()
      WHERE UPPER(user_id::text) = UPPER($1) AND device_name = $2 AND platform = $3 RETURNING id
    `, [req.userId, name, platform]);
    if (!up.rows.length) {
      await query('INSERT INTO auth_device (user_id, device_name, platform) VALUES ($1::uuid, $2, $3)', [req.userId, name, platform]);
    }
    res.json({ saved: true });
  } catch (e) {
    console.error('[DI] device seen failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});
router.get('/devices', async (req, res) => {
  try {
    const r = await query(`
      SELECT device_name, platform, first_seen_at, last_seen_at FROM auth_device
      WHERE UPPER(user_id::text) = UPPER($1) ORDER BY last_seen_at DESC LIMIT 10
    `, [req.userId]);
    res.json({ devices: r.rows });
  } catch (e) {
    console.error('[DI] devices failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

/**
 * Settings · Subscription (25 Nov): the person's completed orders, as GHL reported them
 * (order.completed on /api/ghl/di, stored in ghl_inbound_event). Product and date only —
 * card details are held by the checkout, never here.
 */
router.get('/purchases', async (req, res) => {
  try {
    const u = (await query('SELECT email FROM users WHERE UPPER(id::text) = UPPER($1)', [req.userId])).rows[0] || {};
    const r = await query(`
      SELECT payload->>'product' AS product, payload->>'pack' AS pack, received_at
      FROM ghl_inbound_event
      WHERE event = 'order.completed'
        AND (UPPER(payload->>'bs_user_id') = UPPER($1) OR (payload->>'email' IS NOT NULL AND LOWER(payload->>'email') = LOWER($2)))
      ORDER BY received_at DESC LIMIT 20
    `, [req.userId, u.email || '']);
    res.json({ purchases: r.rows });
  } catch (e) {
    console.error('[DI] purchases failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

router.get('/log/reviews/due', async (req, res) => {
  try {
    const r = await query(`
      SELECT * FROM decision_log
      WHERE UPPER(user_id::text) = UPPER($1) AND review_date <= CURRENT_DATE AND outcome IS NULL
      ORDER BY review_date
    `, [req.userId]);
    res.json({ rows: r.rows });
  } catch (e) {
    console.error('[DI] reviews due failed:', e.message);
    res.status(500).json({ error: 'server', message: 'Something went wrong on our side.' });
  }
});

module.exports = router;
