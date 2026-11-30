/**
 * Admin portal · upload a current workbook (30 Nov 2026, Munawar).
 *
 * The admin portal's old upload turned a DOCX into a workbook with no workbook number, part or
 * subtype, and the current workbook system (services/edna/workbookSelect.js) never gives those
 * to anyone. The current workbooks are the 27 JSON files of the BS-DI-009 handover; a member
 * gets a file by its exact name (WB1-architect.json, WB2-mixed-ms-vo.json…). This takes those
 * files as they are and does what scripts/upload-workbooks-v2.js does: upsert by name, so a
 * re-sent file replaces its old content and members keep their saved answers.
 */
const { query } = require('../config/database');
const { can, audit } = require('../services/adminAudit');

const KEYS = ['architect', 'alchemist', 'architect-leaning', 'alchemist-leaning', 'mixed'];
/* the 27 names the workbook lookup can ask for (BS-DI-009 handover, 17 Nov 2026) */
const KNOWN = new Set([
  ...KEYS.map((k) => `WB1-${k}.json`),
  ...KEYS.map((k) => `WB3-${k}.json`),
  'WB2-architect-ms.json', 'WB2-architect-sb.json', 'WB2-architect-ia.json', 'WB2-architect-ua.json',
  'WB2-alchemist-vo.json', 'WB2-alchemist-mp.json', 'WB2-alchemist-ee.json', 'WB2-alchemist-ual.json',
  'WB2-architect-leaning-ms.json', 'WB2-architect-leaning-sb.json', 'WB2-architect-leaning-ia.json',
  'WB2-alchemist-leaning-vo.json', 'WB2-alchemist-leaning-mp.json', 'WB2-alchemist-leaning-ee.json',
  'WB2-mixed-ms-vo.json', 'WB2-mixed-sb-ee.json', 'WB2-mixed-ia-mp.json',
]);

const bad = (res, code, message) => res.status(code).json({ success: false, error: message, message });

/** POST /api/admin/workbooks/current  { file_name, workbook: {title, name, typeId, subtype, workbook, part, structure} } */
exports.uploadCurrent = async (req, res) => {
  try {
    if (!can(req.admin, 'workbooks_manage')) return bad(res, 403, 'You do not have permission to upload workbooks. Ask a super admin.');
    const d = (req.body && req.body.workbook) || {};
    const name = String((req.body && req.body.file_name) || d.name || '').trim();
    if (!KNOWN.has(name)) {
      return bad(res, 400, `"${name || 'this file'}" is not one of the 27 workbook file names, so no member would ever get it. Keep the file name exactly as it came (for example WB1-architect.json).`);
    }
    const wb = Number(d.workbook);
    if (![1, 2, 3].includes(wb) || String(wb) !== name.charAt(2)) return bad(res, 400, `${name}: the file's "workbook" number does not match its name.`);
    if (!d.structure || typeof d.structure !== 'object') return bad(res, 400, `${name}: the file has no workbook content ("structure").`);
    if (!d.typeId) return bad(res, 400, `${name}: the file has no "typeId".`);
    const before = await query('SELECT id FROM workbooks WHERE name = $1', [name]);
    await query(`
      INSERT INTO workbooks (name, title, json_structure, type_id, tier, workbook, part, subtype, created_at, original_filename)
      VALUES ($1, $2, $3, $4, 'free', $5, $6, $7, NOW(), $1)
      ON CONFLICT (name) DO UPDATE SET
        title = EXCLUDED.title, json_structure = EXCLUDED.json_structure, type_id = EXCLUDED.type_id,
        workbook = EXCLUDED.workbook, part = EXCLUDED.part, subtype = EXCLUDED.subtype
    `, [name, d.title || name, JSON.stringify(d.structure), d.typeId, wb, d.part != null ? Number(d.part) : null, d.subtype || null]);
    console.log(`📘 [Admin] ${req.admin ? req.admin.email : 'admin'} ${before.rows.length ? 'replaced' : 'added'} workbook ${name}`);
    await audit(req.admin, before.rows.length ? 'workbook_replaced' : 'workbook_added', { type: 'workbook', id: name, label: d.title || name });
    res.json({ success: true, name, replaced: before.rows.length > 0 });
  } catch (e) {
    console.error('[Admin] workbook upload failed:', e.message);
    bad(res, 500, 'Could not save the workbook.');
  }
};

/** POST /api/admin/workbooks/bulk-delete {ids} — deletes workbooks and every member's answers in them */
exports.bulkDelete = async (req, res) => {
  try {
    if (!can(req.admin, 'workbooks_manage')) return bad(res, 403, 'You do not have permission to delete workbooks. Ask a super admin.');
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 200) : [];
    if (!ids.length) return bad(res, 400, 'Choose at least one workbook.');
    const done = [];
    for (const id of ids) {
      const w = (await query('SELECT id, name, title FROM workbooks WHERE id::text = $1', [id])).rows[0];
      if (!w) continue;
      const started = (await query('SELECT count(*)::int AS n FROM workbook_instances WHERE workbook_id = $1', [w.id])).rows[0].n;
      await query('DELETE FROM workbooks WHERE id = $1', [w.id]);
      await audit(req.admin, 'workbook_deleted', { type: 'workbook', id: w.name, label: w.title || w.name }, { members_answers_removed: started, bulk: true });
      done.push(w.name);
    }
    res.json({ success: true, deleted: done.length, names: done });
  } catch (e) {
    console.error('[Admin] bulk workbook delete failed:', e.message);
    bad(res, 500, 'Could not delete the workbooks.');
  }
};

/** GET /api/admin/workbooks/:id/file — the workbook exactly as the website serves it, in the
 *  handover file's own format (title, name, typeId, subtype, workbook, part, structure), for the
 *  portal's preview and download */
exports.file = async (req, res) => {
  try {
    const w = (await query(`SELECT name, title, type_id, subtype, workbook, part, json_structure,
        (SELECT count(*)::int FROM workbook_instances wi WHERE wi.workbook_id = w.id) AS started,
        (SELECT count(*)::int FROM workbook_instances wi WHERE wi.workbook_id = w.id AND COALESCE((wi.data->>'completed')::boolean, false)) AS completed
      FROM workbooks w WHERE w.id::text = $1 AND w.workbook IS NOT NULL`, [req.params.id])).rows[0];
    if (!w) return bad(res, 404, 'That workbook was not found.');
    let structure = w.json_structure;
    for (let i = 0; i < 3 && typeof structure === 'string'; i += 1) { try { structure = JSON.parse(structure); } catch (e) { break; } }
    res.json({ success: true, members: { started: w.started, completed: w.completed },
      file: { title: w.title, name: w.name, typeId: w.type_id, subtype: w.subtype || '', workbook: w.workbook, part: w.part, structure } });
  } catch (e) {
    console.error('[Admin] workbook file failed:', e.message);
    bad(res, 500, 'Could not load the workbook.');
  }
};

/** POST /api/admin/workbooks/schedule-delete {ids, days} and /cancel-delete {ids} (0011) */
exports.scheduleDelete = async (req, res) => {
  try {
    if (!can(req.admin, 'workbooks_manage')) return bad(res, 403, 'You do not have permission to delete workbooks. Ask a super admin.');
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 200) : [];
    const days = Math.round(Number(req.body && req.body.days));
    if (!ids.length) return bad(res, 400, 'Choose at least one workbook.');
    if (!(days >= 1 && days <= 90)) return bad(res, 400, 'Choose between 1 and 90 days.');
    let n = 0; let on = null;
    for (const id of ids) {
      const w = (await query(`UPDATE workbooks SET delete_after = now() + ($2 || ' days')::interval, delete_scheduled_by = $3
        WHERE id::text = $1 RETURNING name, title, delete_after`, [id, String(days), req.admin.id])).rows[0];
      if (!w) continue;
      n += 1; on = w.delete_after;
      await audit(req.admin, 'workbook_delete_scheduled', { type: 'workbook', id: w.name, label: w.title || w.name }, { days, on: w.delete_after });
    }
    res.json({ success: true, scheduled: n, delete_after: on });
  } catch (e) {
    console.error('[Admin] schedule workbook delete failed:', e.message);
    bad(res, 500, 'Could not schedule the deletion.');
  }
};
exports.cancelDelete = async (req, res) => {
  try {
    if (!can(req.admin, 'workbooks_manage')) return bad(res, 403, 'You do not have permission to change workbooks. Ask a super admin.');
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 200) : [];
    let n = 0;
    for (const id of ids) {
      const w = (await query('UPDATE workbooks SET delete_after = NULL, delete_scheduled_by = NULL WHERE id::text = $1 AND delete_after IS NOT NULL RETURNING name, title', [id])).rows[0];
      if (w) { n += 1; await audit(req.admin, 'workbook_delete_cancelled', { type: 'workbook', id: w.name, label: w.title || w.name }); }
    }
    res.json({ success: true, cancelled: n });
  } catch (e) {
    bad(res, 500, 'Could not cancel the deletion.');
  }
};
