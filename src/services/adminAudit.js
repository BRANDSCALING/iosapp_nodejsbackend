/**
 * Admin portal · who may do what, and the record of what they did (30 Nov 2026, Munawar).
 *
 * Permissions: a super admin can do everything. Any other admin has a set of switches
 * (admin_users.permissions); an older admin account with no switches yet keeps the access it
 * had before (everything except managing admins). Viewing members is open to every admin.
 *
 * The activity record (admin_audit) is written for every change an admin makes and for each
 * sign-in. It never blocks the action it records.
 */
const { query } = require('../config/database');

const PERMS = {
  members_delete: 'Delete members',
  members_reset: 'Reset members with old data',
  workbooks_manage: 'Upload and delete workbooks',
};

function can(admin, key) {
  if (!admin) return false;
  if (admin.role === 'super_admin') return true;
  const p = admin.permissions;
  if (p === null || p === undefined) return true; /* an older account keeps its access */
  return !!(typeof p === 'object' && p[key]);
}

function requirePerm(key) {
  return (req, res, next) => {
    if (can(req.admin, key)) return next();
    const message = `You do not have permission to ${String(PERMS[key] || key).toLowerCase()}. Ask a super admin.`;
    return res.status(403).json({ success: false, error: message, message });
  };
}

/** Records an admin action; never throws. */
async function audit(admin, action, target = {}, details = null) {
  try {
    await query(
      `INSERT INTO admin_audit (admin_id, admin_email, action, target_type, target_id, target_label, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [admin && admin.id ? admin.id : null, admin && admin.email ? admin.email : null, action,
        target.type || null, target.id != null ? String(target.id) : null, target.label || null,
        details ? JSON.stringify(details) : null]);
  } catch (e) {
    console.warn('[Admin] audit not written:', action, e.message);
  }
}

/** Cleans a permissions object to the known switches. */
function cleanPerms(p) {
  if (!p || typeof p !== 'object') return {};
  const out = {};
  Object.keys(PERMS).forEach((k) => { out[k] = !!p[k]; });
  return out;
}

module.exports = { PERMS, can, requirePerm, audit, cleanPerms };
