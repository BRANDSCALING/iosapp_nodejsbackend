/**
 * Admin portal · Admins (30 Nov 2026, Munawar). Super admins list, add, re-invite, deactivate
 * and promote admins; every new admin sets their own password from an emailed link
 * (services/adminInvite.js). Nobody can deactivate or demote themselves, and the last active
 * super admin always stays.
 */
const { query } = require('../config/database');
const invites = require('../services/adminInvite');
const { audit, cleanPerms, PERMS } = require('../services/adminAudit');

const ROLES = ['admin', 'super_admin'];
const bad = (res, code, message) => res.status(code).json({ success: false, error: message, message });

/** middleware: only super admins */
function superOnly(req, res, next) {
  if (req.admin && req.admin.role === 'super_admin') return next();
  return bad(res, 403, 'Only a super admin can manage admins.');
}

async function listAdmins(req, res) {
  try {
    const r = await query(`
      SELECT a.id, a.email, a.name, a.role, a.is_active, a.created_at, a.password_set_at, a.last_login_at, a.permissions,
             (a.password_hash LIKE '$2%') AS has_password,
             (SELECT max(i.expires_at) FROM admin_invite i WHERE i.admin_id = a.id AND i.used_at IS NULL AND i.expires_at > now()) AS invite_expires_at,
             b.email AS invited_by_email
      FROM admin_users a LEFT JOIN admin_users b ON b.id = a.invited_by
      ORDER BY a.is_active DESC, a.role DESC, a.created_at
    `);
    res.json({ success: true, admins: r.rows, me: req.admin.id, permissions: PERMS });
  } catch (e) {
    console.error('[Admin] list admins failed:', e.message);
    bad(res, 500, 'Could not load the admins.');
  }
}

async function addAdmin(req, res) {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const name = String((req.body && req.body.name) || '').trim().slice(0, 120) || null;
    const role = ROLES.includes(req.body && req.body.role) ? req.body.role : 'admin';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(res, 400, 'Enter a full email address.');
    /* the invitation greets the new admin by name (Munawar, 30 Nov: "Hi [name]", not a company) */
    if (!name) return bad(res, 400, 'Enter the admin\'s name: the invitation email greets them by it.');
    const exists = await query('SELECT id, is_active FROM admin_users WHERE LOWER(email) = $1', [email]);
    if (exists.rows.length) return bad(res, 409, 'That email is already an admin. Use "Send the link again" on their row.');
    const perms = cleanPerms(req.body && req.body.permissions);
    const a = (await query(
      "INSERT INTO admin_users (email, password_hash, name, role, is_active, invited_by, permissions) VALUES ($1, '!unset', $2, $3, TRUE, $4, $5::jsonb) RETURNING id, email, name, role",
      [email, name, role, req.admin.id, JSON.stringify(perms)])).rows[0];
    await audit(req.admin, 'admin_added', { type: 'admin', id: a.id, label: a.email }, { role, permissions: perms });
    const inv = await invites.createInvite(a.id, req.admin.id);
    const mail = await invites.sendInviteEmail({ email: a.email, name: a.name, link: inv.link, invitedBy: req.admin.name || req.admin.email });
    console.log(`👤 [Admin] ${req.admin.email} added ${a.email} (${a.role}); email sent: ${mail.sent}`);
    res.status(201).json({ success: true, admin: a, link: inv.link, email_sent: mail.sent });
  } catch (e) {
    console.error('[Admin] add admin failed:', e.message);
    bad(res, 500, 'Could not add the admin.');
  }
}

async function resendInvite(req, res) {
  try {
    const a = (await query('SELECT id, email, name, is_active FROM admin_users WHERE id = $1::uuid', [req.params.id])).rows[0];
    if (!a) return bad(res, 404, 'That admin was not found.');
    if (!a.is_active) return bad(res, 409, 'Turn this admin back on first.');
    const inv = await invites.createInvite(a.id, req.admin.id);
    const mail = await invites.sendInviteEmail({ email: a.email, name: a.name, link: inv.link, invitedBy: req.admin.name || req.admin.email });
    await audit(req.admin, 'admin_link_sent', { type: 'admin', id: a.id, label: a.email }, { email_sent: mail.sent });
    res.json({ success: true, link: inv.link, email_sent: mail.sent });
  } catch (e) {
    console.error('[Admin] resend invite failed:', e.message);
    bad(res, 500, 'Could not send the link.');
  }
}

async function updateAdmin(req, res) {
  try {
    const id = req.params.id;
    if (id === req.admin.id) return bad(res, 409, 'You cannot change your own access.');
    const a = (await query('SELECT id, email, role, is_active, permissions FROM admin_users WHERE id = $1::uuid', [id])).rows[0];
    if (!a) return bad(res, 404, 'That admin was not found.');
    const role = ROLES.includes(req.body && req.body.role) ? req.body.role : a.role;
    const active = typeof (req.body && req.body.is_active) === 'boolean' ? req.body.is_active : a.is_active;
    if (a.role === 'super_admin' && a.is_active && (role !== 'super_admin' || !active)) {
      const n = (await query("SELECT count(*)::int AS n FROM admin_users WHERE role = 'super_admin' AND is_active = TRUE")).rows[0].n;
      if (n <= 1) return bad(res, 409, 'There must always be one active super admin.');
    }
    const perms = req.body && req.body.permissions ? cleanPerms(req.body.permissions) : a.permissions;
    await query('UPDATE admin_users SET role = $2, is_active = $3, permissions = $4::jsonb, updated_at = now() WHERE id = $1', [id, role, active, perms == null ? null : JSON.stringify(perms)]);
    await audit(req.admin, 'admin_changed', { type: 'admin', id, label: a.email }, {
      role: role !== a.role ? [a.role, role] : undefined, active: active !== a.is_active ? [a.is_active, active] : undefined,
      permissions: req.body && req.body.permissions ? perms : undefined });
    if (!active) await query('UPDATE admin_invite SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [id]);
    console.log(`👤 [Admin] ${req.admin.email} set ${id}: role=${role} active=${active}`);
    res.json({ success: true });
  } catch (e) {
    console.error('[Admin] update admin failed:', e.message);
    bad(res, 500, 'Could not update the admin.');
  }
}

/* ---- public: the set-password page ---- */
async function inviteInfo(req, res) {
  try {
    const inv = await invites.findInvite(req.params.token);
    if (!inv) return bad(res, 410, 'This link has expired or was already used. Ask a super admin for a new one.');
    res.json({ success: true, email: inv.email, name: inv.name });
  } catch (e) {
    bad(res, 500, 'Something went wrong. Try again.');
  }
}

async function setPassword(req, res) {
  try {
    const out = await invites.setPassword(req.body && req.body.token, req.body && req.body.password);
    if (!out.ok && out.code === 'expired') return bad(res, 410, 'This link has expired or was already used. Ask a super admin for a new one.');
    if (!out.ok) return bad(res, 400, 'Use at least 8 characters.');
    console.log(`🔑 [Admin] password set for ${out.email}`);
    await audit({ email: out.email }, 'admin_password_set', { type: 'admin', label: out.email });
    /* sign them straight in (Munawar, 30 Dec): the same token login issues, so the
       set-password page lands on the dashboard instead of the sign-in form */
    const jwt = require('jsonwebtoken');
    const token = jwt.sign(
      { adminId: out.admin.id, email: out.admin.email, role: out.admin.role },
      process.env.JWT_SECRET || 'brandscaling-admin-secret-key',
      { expiresIn: '7d' });
    query('UPDATE admin_users SET last_login_at = now() WHERE id = $1', [out.admin.id]).catch(() => {});
    res.json({ success: true, email: out.email, token, admin: out.admin });
  } catch (e) {
    console.error('[Admin] set password failed:', e.message);
    bad(res, 500, 'Something went wrong. Try again.');
  }
}

/** POST /auth/forgot {email} — public (30 Dec 2026, Munawar locked himself out). Sends
 *  the same single-use set-password link as an invite, reset-worded. Always answers the
 *  same whether or not the email is an admin, so the form never reveals who is one. */
async function forgotPassword(req, res) {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (email.includes('@')) {
      const a = await query(
        'SELECT id, email, name FROM admin_users WHERE LOWER(email) = $1 AND is_active = TRUE LIMIT 1',
        [email]);
      if (a.rows.length) {
        /* created_by is a uuid (the inviting admin); a self-service reset is its own */
        const inv = await invites.createInvite(a.rows[0].id, a.rows[0].id);
        await invites.sendResetEmail({ email: a.rows[0].email, name: a.rows[0].name, link: inv.link });
        console.log(`🔑 [Admin] password reset link sent to ${a.rows[0].email}`);
      } else {
        console.log(`🔑 [Admin] forgot-password for unknown email (no email sent)`);
      }
    }
    return res.json({ success: true, message: 'If that email belongs to an admin, a reset link is on its way.' });
  } catch (e) {
    console.error('❌ [Admin] forgot-password failed:', e.message);
    return res.json({ success: true, message: 'If that email belongs to an admin, a reset link is on its way.' });
  }
}

module.exports = { superOnly, listAdmins, addAdmin, resendInvite, updateAdmin, inviteInfo, setPassword, forgotPassword };
