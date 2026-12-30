/**
 * Admin portal invitations (30 Nov 2026, Munawar). A super admin adds an admin; the backend
 * makes a single-use link (7 days, only its SHA-256 is stored) and emails it from
 * no-reply@brandscaling.co.uk through Amazon SES — the same verified sender Cognito uses. The
 * link is also returned to the super admin, so it can be passed on if the email is slow.
 */
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { query } = require('../config/database');

const PORTAL = () => (process.env.ADMIN_PORTAL_URL || 'https://admin.brandscaling.co.uk').replace(/\/+$/, '');
const FROM = () => process.env.ADMIN_INVITE_FROM || 'Brandscaling <no-reply@brandscaling.co.uk>';
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

async function createInvite(adminId, createdBy) {
  const token = crypto.randomBytes(32).toString('base64url');
  await query('UPDATE admin_invite SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [adminId]); /* one live link */
  await query(
    "INSERT INTO admin_invite (admin_id, token_hash, expires_at, created_by) VALUES ($1, $2, now() + interval '7 days', $3)",
    [adminId, hash(token), createdBy || null]);
  return { token, link: PORTAL() + '/set-password?token=' + token };
}

async function sendInviteEmail({ email, name, link, invitedBy }) {
  try {
    const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2');
    const ses = new SESv2Client({ region: process.env.AWS_REGION || 'us-east-1' });
    /* the admin's own first name; a team account's name ("Brandscaling Support") is not a person's */
    const first = name ? String(name).trim().split(/\s+/)[0] : '';
    const hi = first && !/^brandscaling$/i.test(first) ? 'Hi ' + first + ',' : 'Hi,';
    const who = invitedBy ? invitedBy + ' has added you' : 'You have been added';
    const text = `${hi}\n\n${who} as an admin of the Brandscaling Admin Portal.\n\nSet your password here (the link works once and lasts 7 days):\n${link}\n\nThen sign in at ${PORTAL()}/login with this email address.\n\nIf you did not expect this, ignore this email.\n\nBrandscaling`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#0B0B0B;max-width:560px">
<p>${hi}</p><p>${who} as an admin of the <b>Brandscaling Admin Portal</b>.</p>
<p><a href="${link}" style="display:inline-block;background:#42047D;color:#FFFFFF;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:8px">Set your password</a></p>
<p style="font-size:13px;color:#454545">The link works once and lasts 7 days. Then sign in at <a href="${PORTAL()}/login">${PORTAL().replace(/^https?:\/\//, '')}</a> with this email address. If you did not expect this, ignore this email.</p>
<p>Brandscaling</p></div>`;
    await ses.send(new SendEmailCommand({
      FromEmailAddress: FROM(),
      Destination: { ToAddresses: [email] },
      Content: { Simple: { Subject: { Data: 'Set your Brandscaling Admin Portal password' }, Body: { Text: { Data: text }, Html: { Data: html } } } },
    }));
    return { sent: true };
  } catch (e) {
    console.error('❌ [Admin] invite email not sent:', e.name, e.message);
    return { sent: false, reason: e.name || 'error' };
  }
}

/** The forgot-password email (30 Dec 2026): the same single-use set-password link,
 *  worded as a reset. Sent only when the email belongs to an active admin. */
async function sendResetEmail({ email, name, link }) {
  try {
    const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2');
    const ses = new SESv2Client({ region: process.env.AWS_REGION || 'us-east-1' });
    const first = name ? String(name).trim().split(/\s+/)[0] : '';
    const hi = first && !/^brandscaling$/i.test(first) ? 'Hi ' + first + ',' : 'Hi,';
    const text = `${hi}\n\nSomeone asked to reset the password for this Brandscaling Admin Portal account.\n\nSet a new password here (the link works once and lasts 7 days):\n${link}\n\nThen sign in at ${PORTAL()}/login with this email address.\n\nIf this was not you, ignore this email — your password stays as it is.\n\nBrandscaling`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#0B0B0B;max-width:560px">
<p>${hi}</p><p>Someone asked to reset the password for this <b>Brandscaling Admin Portal</b> account.</p>
<p><a href="${link}" style="display:inline-block;background:#42047D;color:#FFFFFF;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:8px">Set a new password</a></p>
<p style="font-size:13px;color:#454545">The link works once and lasts 7 days. Then sign in at <a href="${PORTAL()}/login">${PORTAL().replace(/^https?:\/\//, '')}</a> with this email address. If this was not you, ignore this email — your password stays as it is.</p>
<p>Brandscaling</p></div>`;
    await ses.send(new SendEmailCommand({
      FromEmailAddress: FROM(),
      Destination: { ToAddresses: [email] },
      Content: { Simple: { Subject: { Data: 'Reset your Brandscaling Admin Portal password' }, Body: { Text: { Data: text }, Html: { Data: html } } } },
    }));
    return { sent: true };
  } catch (e) {
    console.error('❌ [Admin] reset email not sent:', e.name, e.message);
    return { sent: false, reason: e.name || 'error' };
  }
}

/** Looks up a live invite: { admin } or null. */
async function findInvite(token) {
  if (!token) return null;
  const r = await query(`
    SELECT i.id AS invite_id, a.id, a.email, a.name, a.role
    FROM admin_invite i JOIN admin_users a ON a.id = i.admin_id
    WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.expires_at > now() AND a.is_active = TRUE
  `, [hash(token)]);
  return r.rows[0] || null;
}

/** Sets the password and spends the link. The composition rules went on Munawar's
 *  ruling (30 Dec 2026): just a floor of 8 characters, nothing else. */
async function setPassword(token, password) {
  const inv = await findInvite(token);
  if (!inv) return { ok: false, code: 'expired' };
  const pw = String(password || '');
  if (pw.length < 8) return { ok: false, code: 'weak' };
  const h = await bcrypt.hash(pw, 10);
  await query('UPDATE admin_users SET password_hash = $2, password_set_at = now(), updated_at = now() WHERE id = $1', [inv.id, h]);
  await query('UPDATE admin_invite SET used_at = now() WHERE id = $1', [inv.invite_id]);
  /* the whole admin row, so the caller can sign them straight in */
  return { ok: true, email: inv.email, admin: { id: inv.id, email: inv.email, name: inv.name, role: inv.role } };
}

module.exports = { createInvite, sendInviteEmail, sendResetEmail, findInvite, setPassword, PORTAL };
