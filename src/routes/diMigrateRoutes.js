/**
 * One-time runner for migration 0002 (Decision Intelligence), for when the database is
 * only reachable from inside AWS. It executes ONLY the bundled migration file — never
 * arbitrary SQL — and needs the GHL webhook secret. The file is idempotent
 * (IF NOT EXISTS throughout), so calling it twice is harmless. Remove after launch.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { query } = require('../config/database');

router.post('/migrate-0002', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0002_decision_intelligence.sql'), 'utf8');
    await query(sql);
    const t = await query(`
      SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_name IN ('decision','decision_entry','decision_log','decision_room','room_member',
        'room_entry','credit_grant','credit_ledger','mentor_turn','mentor_instruction',
        'edna_session','terms_acceptance','auth_device','notification','guest_access')
    `);
    const cols = await query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'users' AND column_name IN ('first_name','last_name','photo_url','site')
    `);
    res.json({ applied: true, di_tables: t.rows[0].n, users_columns: cols.rows[0].n });
  } catch (e) {
    console.error('[DI] migration 0002 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

router.post('/migrate-0003', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0003_di_notifications_attachments.sql'), 'utf8');
    await query(sql);
    const t = await query(`
      SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_name IN ('ghl_outbox','ghl_inbound_event')
    `);
    const cols = await query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE (table_name = 'attachment' AND column_name IN ('file_data','filename'))
         OR (table_name = 'notification' AND column_name IN ('dedup','title','body'))
    `);
    res.json({ applied: true, new_tables: t.rows[0].n, new_columns: cols.rows[0].n });
  } catch (e) {
    console.error('[DI] migration 0003 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

router.post('/migrate-0004', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0004_credit_grant_assessment_source.sql'), 'utf8');
    await query(sql);
    const def = await query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'credit_grant_source_check'");
    res.json({ applied: true, constraint: def.rows[0] ? def.rows[0].def : null });
  } catch (e) {
    console.error('[DI] migration 0004 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

router.post('/migrate-0006', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0006_settings_profile.sql'), 'utf8');
    await query(sql);
    const cols = await query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'users' AND column_name IN ('phone','country','time_zone','business_name')
    `);
    res.json({ applied: true, users_columns: cols.rows[0].n });
  } catch (e) {
    console.error('[DI] migration 0006 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0007 — Settings · Subscription state (0007). Same key gate as above. */
router.post('/migrate-0007', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0007_subscription_state.sql'), 'utf8');
    await query(sql);
    const cols = await query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'users' AND column_name LIKE 'subscription_%'
    `);
    res.json({ applied: true, users_columns: cols.rows[0].n });
  } catch (e) {
    console.error('[DI] migration 0007 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0008 — Screen settings on the account; Delete my account. Same key gate. */
router.post('/migrate-0008', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0008_screen_and_deletion.sql'), 'utf8');
    await query(sql);
    const cols = await query(`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE (table_name = 'users' AND column_name IN ('screen_settings','delete_requested_at','delete_after'))
         OR (table_name = 'room_member' AND column_name = 'left_name')
    `);
    res.json({ applied: true, columns: cols.rows[0].n });
  } catch (e) {
    console.error('[DI] migration 0008 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0009 — the admin portal's invitations; support@ becomes the first super
 *  admin and is emailed a set-password link (once: only when it has no password yet). */
router.post('/migrate-0009', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  try {
    const sql = fs.readFileSync(path.join(__dirname, '../migrations/0009_admin_portal.sql'), 'utf8');
    await query(sql);
    const sup = (await query("SELECT id, email, name, password_hash FROM admin_users WHERE email = 'support@brandscaling.co.uk'")).rows[0];
    let invite = 'not needed';
    if (sup && !/^\$2[aby]\$/.test(sup.password_hash || '')) {
      const invites = require('../services/adminInvite');
      const inv = await invites.createInvite(sup.id, null);
      const mail = await invites.sendInviteEmail({ email: sup.email, name: sup.name, link: inv.link, invitedBy: null });
      invite = mail.sent ? 'emailed' : 'email failed: ' + mail.reason;
    }
    res.json({ applied: true, super_admin: sup ? sup.email : null, invite });
  } catch (e) {
    console.error('[DI] migration 0009 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0010 — admin permissions and the activity record. Same key gate. */
router.post('/migrate-0010', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) return res.status(401).json({ error: 'unauthorised' });
  try {
    await query(fs.readFileSync(path.join(__dirname, '../migrations/0010_admin_audit_permissions.sql'), 'utf8'));
    const t = await query("SELECT to_regclass('admin_audit') IS NOT NULL AS audit, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'admin_users' AND column_name = 'permissions') AS perms");
    res.json({ applied: true, ...t.rows[0] });
  } catch (e) {
    console.error('[DI] migration 0010 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0015 — Property Masters: affiliate id/name on each book. Same key gate. */
router.post('/migrate-0015', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) return res.status(401).json({ error: 'unauthorised' });
  try {
    await query(fs.readFileSync(path.join(__dirname, '../migrations/0015_pm_affiliate.sql'), 'utf8'));
    res.json({ applied: true });
  } catch (e) {
    console.error('[DI] migration 0015 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0014 — Property Masters book tracking (clicks, watch, purchases). Same key gate. */
router.post('/migrate-0014', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) return res.status(401).json({ error: 'unauthorised' });
  try {
    await query(fs.readFileSync(path.join(__dirname, '../migrations/0014_property_masters.sql'), 'utf8'));
    res.json({ applied: true });
  } catch (e) {
    console.error('[DI] migration 0014 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0013 — iap_purchase: App Store / Play Store purchases recorded by the app. Same key gate. */
router.post('/migrate-0013', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) return res.status(401).json({ error: 'unauthorised' });
  try {
    await query(fs.readFileSync(path.join(__dirname, '../migrations/0013_iap_purchase.sql'), 'utf8'));
    res.json({ applied: true });
  } catch (e) {
    console.error('[DI] migration 0013 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0012 — the two notification switches (quiet hours, group bundling). Same key gate. */
router.post('/migrate-0012', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) return res.status(401).json({ error: 'unauthorised' });
  try {
    await query(fs.readFileSync(path.join(__dirname, '../migrations/0012_notification_settings.sql'), 'utf8'));
    res.json({ applied: true });
  } catch (e) {
    console.error('[DI] migration 0012 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

/** POST /migrate-0011 — scheduled deletions (members and workbooks). Same key gate. */
router.post('/migrate-0011', async (req, res) => {
  const given = req.query.key || req.headers['x-webhook-key'] || '';
  const expected = process.env.GHL_WEBHOOK_SECRET || '';
  if (!expected || given !== expected) return res.status(401).json({ error: 'unauthorised' });
  try {
    await query(fs.readFileSync(path.join(__dirname, '../migrations/0011_scheduled_deletion.sql'), 'utf8'));
    const c = await query("SELECT count(*)::int AS n FROM information_schema.columns WHERE (table_name = 'users' AND column_name IN ('delete_by','delete_scheduled_by')) OR (table_name = 'workbooks' AND column_name IN ('delete_after','delete_scheduled_by'))");
    res.json({ applied: true, columns: c.rows[0].n });
  } catch (e) {
    console.error('[DI] migration 0011 failed:', e.message);
    res.status(500).json({ applied: false, message: e.message });
  }
});

module.exports = router;
