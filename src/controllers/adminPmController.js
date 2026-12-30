/**
 * Property Masters — the admin side (30 Dec 2026). The portal is the only place books,
 * videos and QR codes are managed: Fariza's ruling is that ONLY our team controls the
 * masterclass videos (authors submit, we approve and upload). Video bytes never pass
 * through our servers: the browser uploads straight to Vimeo over tus, using an upload
 * slot this controller creates with VIMEO_UPLOAD_TOKEN (scopes: private create edit
 * upload — minted 30 Dec; the older read-only VIMEO_ACCESS_TOKEN stays for the sync).
 */

const { query } = require('../config/database');
const { audit } = require('../services/adminAudit');

const VIMEO = 'https://api.vimeo.com';
const CODE_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

function vimeoHeaders() {
  const token = process.env.VIMEO_UPLOAD_TOKEN;
  if (!token) return null;
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/vnd.vimeo.*+json;version=3.4',
  };
}

/** GET /pm/books — every book with its numbers (the admin's one view of the system) */
exports.listBooks = async (req, res) => {
  try {
    const books = await query(`
      SELECT b.code, b.author_name, b.title, b.vimeo_ref, b.affiliate_id, b.affiliate_name, b.created_at,
        (SELECT COUNT(*) FROM pm_click c WHERE c.book_code = b.code)::int AS clicks,
        (SELECT COUNT(DISTINCT c.visitor_id) FROM pm_click c WHERE c.book_code = b.code)::int AS visitors,
        (SELECT COALESCE(ROUND(AVG(w.pct)), 0) FROM pm_watch w WHERE w.book_code = b.code)::int AS avg_watch_pct,
        (SELECT COUNT(*) FROM pm_purchase p WHERE p.book_code = b.code)::int AS purchases
      FROM pm_book b ORDER BY b.author_name, b.code`);
    const purchases = await query(
      `SELECT book_code, rule, email, order_id, amount, created_at
       FROM pm_purchase ORDER BY created_at DESC LIMIT 100`);
    res.json({
      rule: process.env.PM_ATTRIBUTION_RULE || 'first_click',
      base_url: (process.env.PM_PUBLIC_BASE || 'https://qpbpbpiegm.us-east-1.awsapprunner.com') + '/m/',
      books: books.rows,
      purchases: purchases.rows,
    });
  } catch (e) {
    console.error('[PM admin] listBooks failed:', e.message);
    res.status(500).json({ error: 'internal' });
  }
};

/** POST /pm/books — create or update a book {code, author_name, title, vimeo_ref} */
exports.saveBook = async (req, res) => {
  try {
    const code = String(req.body.code || '').toLowerCase().trim();
    const author = String(req.body.author_name || '').trim();
    const title = String(req.body.title || 'Property Masters masterclass').trim();
    const vimeo = String(req.body.vimeo_ref || '').trim()
      .replace(/^https?:\/\/(www\.)?vimeo\.com\//, '').split('?')[0];
    if (!CODE_RE.test(code)) {
      return res.status(400).json({ error: 'code must be 3-40 chars: letters, numbers, hyphens' });
    }
    if (!author) return res.status(400).json({ error: 'author_name required' });
    if (!vimeo) return res.status(400).json({ error: 'vimeo_ref required' });
    /* the author's universal affiliate identity — the same id/name the business uses
       everywhere (GHL included); rides into the Buy link (30 Dec 2026) */
    const affId = String(req.body.affiliate_id || '').trim() || null;
    const affName = String(req.body.affiliate_name || '').trim() || null;
    const r = await query(`
      INSERT INTO pm_book (code, author_name, title, vimeo_ref, affiliate_id, affiliate_name)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (code) DO UPDATE SET author_name = $2, title = $3, vimeo_ref = $4,
        affiliate_id = $5, affiliate_name = $6
      RETURNING (xmax = 0) AS created`, [code, author, title, vimeo, affId, affName]);
    await audit(req.admin, r.rows[0].created ? 'pm_book_created' : 'pm_book_updated',
      { type: 'pm_book', id: code, label: author }, { vimeo_ref: vimeo, affiliate_id: affId });
    res.json({ ok: true, created: r.rows[0].created });
  } catch (e) {
    console.error('[PM admin] saveBook failed:', e.message);
    res.status(500).json({ error: 'internal' });
  }
};

/** DELETE /pm/books/:code — only while it has no history; attribution data is never lost */
exports.deleteBook = async (req, res) => {
  try {
    const code = String(req.params.code || '').toLowerCase();
    const used = await query(
      `SELECT (SELECT COUNT(*) FROM pm_click WHERE book_code = $1)::int AS clicks,
              (SELECT COUNT(*) FROM pm_purchase WHERE book_code = $1)::int AS purchases`, [code]);
    if (used.rows[0].clicks > 0 || used.rows[0].purchases > 0) {
      return res.status(409).json({ error: 'this book has recorded clicks or purchases; it cannot be deleted' });
    }
    const del = await query('DELETE FROM pm_book WHERE code = $1', [code]);
    if (del.rowCount) await audit(req.admin, 'pm_book_deleted', { type: 'pm_book', id: code }, null);
    res.json({ ok: true, deleted: del.rowCount });
  } catch (e) {
    console.error('[PM admin] deleteBook failed:', e.message);
    res.status(500).json({ error: 'internal' });
  }
};

/** POST /pm/upload-slot {name, size} — create a Vimeo tus upload; the browser sends the
 *  bytes straight to Vimeo's upload_link, so the file never touches our servers */
exports.uploadSlot = async (req, res) => {
  try {
    const headers = vimeoHeaders();
    if (!headers) return res.status(503).json({ error: 'VIMEO_UPLOAD_TOKEN is not configured' });
    const name = String(req.body.name || 'Property Masters masterclass').slice(0, 120);
    const size = parseInt(req.body.size, 10);
    if (!size || size <= 0 || size > 10 * 1024 * 1024 * 1024) {
      return res.status(400).json({ error: 'size (bytes) required' });
    }
    const r = await fetch(`${VIMEO}/me/videos`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name,
        upload: { approach: 'tus', size },
        privacy: { view: 'unlisted', embed: 'public' },
      }),
    });
    const j = await r.json();
    if (!r.ok || !j.upload || !j.upload.upload_link) {
      console.error('[PM admin] vimeo slot failed:', r.status, j.error || j.developer_message || '');
      return res.status(502).json({ error: j.developer_message || j.error || 'Vimeo refused the upload' });
    }
    const videoId = String(j.uri || '').replace('/videos/', '');
    await audit(req.admin, 'pm_video_upload_started', { type: 'pm_video', id: videoId, label: name }, { size });
    res.json({ ok: true, video_id: videoId, upload_link: j.upload.upload_link });
  } catch (e) {
    console.error('[PM admin] uploadSlot failed:', e.message);
    res.status(500).json({ error: 'internal' });
  }
};

/** POST /pm/upload-complete {video_id, code?} — check Vimeo took it all; optionally set
 *  the video on a book at once. Transcoding continues on Vimeo's side after this. */
exports.uploadComplete = async (req, res) => {
  try {
    const headers = vimeoHeaders();
    if (!headers) return res.status(503).json({ error: 'VIMEO_UPLOAD_TOKEN is not configured' });
    const videoId = String(req.body.video_id || '').replace(/[^0-9]/g, '');
    if (!videoId) return res.status(400).json({ error: 'video_id required' });
    const r = await fetch(`${VIMEO}/videos/${videoId}?fields=uri,name,upload.status,transcode.status,duration`, { headers });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'Vimeo did not return the video' });
    const code = req.body.code ? String(req.body.code).toLowerCase() : null;
    let assigned = 0;
    if (code && j.upload && j.upload.status === 'complete') {
      const upd = await query('UPDATE pm_book SET vimeo_ref = $1 WHERE code = $2', [videoId, code]);
      assigned = upd.rowCount;
      if (assigned) {
        await audit(req.admin, 'pm_book_video_set', { type: 'pm_book', id: code, label: j.name }, { video_id: videoId });
      }
    }
    res.json({
      ok: true,
      upload_status: j.upload ? j.upload.status : 'unknown',
      transcode_status: j.transcode ? j.transcode.status : 'unknown',
      duration: j.duration || 0,
      assigned,
    });
  } catch (e) {
    console.error('[PM admin] uploadComplete failed:', e.message);
    res.status(500).json({ error: 'internal' });
  }
};

/** GET /pm/videos — recent account videos, to pick an existing one for a book */
exports.listVideos = async (req, res) => {
  try {
    const headers = vimeoHeaders();
    if (!headers) return res.status(503).json({ error: 'VIMEO_UPLOAD_TOKEN is not configured' });
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const r = await fetch(
      `${VIMEO}/me/videos?per_page=25&page=${page}&sort=date&fields=uri,name,duration,created_time,privacy.view`,
      { headers });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'Vimeo did not return videos' });
    res.json({
      ok: true,
      total: j.total,
      videos: (j.data || []).map((v) => ({
        id: String(v.uri || '').replace('/videos/', ''),
        name: v.name,
        duration: v.duration,
        created: v.created_time,
        privacy: v.privacy ? v.privacy.view : null,
      })),
    });
  } catch (e) {
    console.error('[PM admin] listVideos failed:', e.message);
    res.status(500).json({ error: 'internal' });
  }
};
