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
    res.json({ success: true, name, replaced: before.rows.length > 0 });
  } catch (e) {
    console.error('[Admin] workbook upload failed:', e.message);
    bad(res, 500, 'Could not save the workbook.');
  }
};
