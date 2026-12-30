/**
 * Property Masters masterclass pages + tracking (30 Dec 2026, Fariza's 29 Dec ruling).
 *
 * The whole system answers two questions and nothing else:
 *   1. which author's version of the book did a masterclass viewer come from?
 *   2. did that viewer buy afterwards?
 * The link code IS the attribution (one code per book version; 30 versions at launch).
 * Pages are deliberately ungated — the reader is a stranger with no account, and Fariza
 * ruled "no friction". We do not track book opens or reads, only landings and watching.
 *
 * Mounted at /m (see server.js):
 *   GET  /m/:code                 the public masterclass page (records the click)
 *   POST /m/api/watch             beacon from the page: furthest point watched
 *   GET  /m/:code/checkout-sim    stand-in checkout until Fiza's GHL test funnel exists
 *   POST /m/api/sim-purchase      completes the stand-in checkout (same path as the webhook)
 *   GET  /m/api/report?key=       the numbers for Mashab (key = GHL_WEBHOOK_SECRET)
 *   POST /m/api/set-video?key=    swap a book's video without a deploy
 *
 * The real purchase webhook lives with the other GHL webhooks:
 * POST /api/webhooks/ghl/pm-purchase (ghlWebhookRoutes.js).
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { query } = require('../config/database');

/* no cookie middleware in this app; the one cookie we need is a 3-line parse */
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* "1256499607", "1256499607/abcd", or a pasted vimeo.com URL → player embed URL */
function playerUrl(vimeoRef) {
  const m = String(vimeoRef).replace(/^https?:\/\/(www\.)?vimeo\.com\//, '').split('/');
  const id = m[0].replace(/[^0-9]/g, '');
  const hash = m[1] ? m[1].replace(/[^0-9a-zA-Z]/g, '') : null;
  return `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ''}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* The app-wide helmet CSP is default-src 'self', which blocks the Vimeo player and this
   page's own inline script (found live, 30 Dec). These two public pages carry their own
   policy: Vimeo for the player, inline for the beacon, nothing else. */
function pageCsp(res) {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://player.vimeo.com; " +
    "frame-src https://player.vimeo.com https://vimeo.com; style-src 'unsafe-inline'; " +
    "img-src 'self' data: https:; connect-src 'self' https://player.vimeo.com; media-src https: blob:");
}

async function recordPurchase({ visitorId, email, orderId, amount, raw, bookHint }) {
  /* Fariza's open decision: first click or last click wins. The rule is a setting and
     every click is stored, so a different ruling can be re-applied over the raw data. */
  const rule = (process.env.PM_ATTRIBUTION_RULE || 'first_click').toLowerCase();
  let bookCode = null;
  if (visitorId) {
    const order = rule === 'last_click' ? 'DESC' : 'ASC';
    const c = await query(
      `SELECT book_code FROM pm_click WHERE visitor_id = $1 ORDER BY created_at ${order} LIMIT 1`,
      [visitorId]);
    if (c.rows.length) bookCode = c.rows[0].book_code;
  }
  if (!bookCode && bookHint) bookCode = String(bookHint);
  const ins = await query(
    `INSERT INTO pm_purchase (visitor_id, email, book_code, rule, order_id, amount, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING id, book_code, rule`,
    [visitorId, email || null, bookCode, rule, orderId || null,
     amount != null ? String(amount) : null, JSON.stringify(raw || {})]);
  return ins.rows[0];
}

/* ---------------------------------------------------------------- the beacon + APIs
   (registered before /:code so "api" can never be read as a book code) */

router.post('/api/watch', express.json(), async (req, res) => {
  try {
    const visitorId = readCookie(req, 'pm_vid');
    if (!visitorId || !UUID_RE.test(visitorId)) return res.status(200).json({ ok: false });
    const { code, vimeo, seconds, pct } = req.body || {};
    if (!code || !vimeo) return res.status(200).json({ ok: false });
    const s = Math.max(0, Math.min(86400, parseInt(seconds, 10) || 0));
    const p = Math.max(0, Math.min(100, parseInt(pct, 10) || 0));
    /* only ever moves forward: the furthest point this visitor has reached */
    await query(
      `INSERT INTO pm_watch (visitor_id, book_code, vimeo_ref, seconds, pct, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (visitor_id, vimeo_ref) DO UPDATE SET
         seconds = GREATEST(pm_watch.seconds, EXCLUDED.seconds),
         pct = GREATEST(pm_watch.pct, EXCLUDED.pct),
         book_code = EXCLUDED.book_code,
         updated_at = now()`,
      [visitorId, String(code).slice(0, 64), String(vimeo).slice(0, 64), s, p]);
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('❌ [PM] watch beacon failed:', e.message);
    return res.status(200).json({ ok: false });
  }
});

router.post('/api/sim-purchase', express.json(), async (req, res) => {
  try {
    const visitorId = readCookie(req, 'pm_vid');
    const code = req.body && req.body.code ? String(req.body.code) : null;
    const row = await recordPurchase({
      visitorId: visitorId && UUID_RE.test(visitorId) ? visitorId : null,
      email: 'test-checkout@brandscaling.co.uk',
      orderId: 'sim-' + Date.now(),
      amount: '0',
      raw: { simulated: true, page_book: code },
      bookHint: code,
    });
    console.log(`💳 [PM] simulated purchase attributed to "${row.book_code}" (${row.rule})`);
    return res.status(200).json({ ok: true, book: row.book_code, rule: row.rule });
  } catch (e) {
    console.error('❌ [PM] sim purchase failed:', e.message);
    return res.status(200).json({ ok: false });
  }
});

router.get('/api/report', async (req, res) => {
  try {
    const secret = process.env.GHL_WEBHOOK_SECRET;
    if (!secret || req.query.key !== secret) return res.status(401).json({ error: 'unauthorized' });
    const books = await query(`
      SELECT b.code, b.author_name,
        (SELECT COUNT(*) FROM pm_click c WHERE c.book_code = b.code)::int AS clicks,
        (SELECT COUNT(DISTINCT c.visitor_id) FROM pm_click c WHERE c.book_code = b.code)::int AS visitors,
        (SELECT COALESCE(ROUND(AVG(w.pct)), 0) FROM pm_watch w WHERE w.book_code = b.code)::int AS avg_watch_pct,
        (SELECT COUNT(*) FROM pm_purchase p WHERE p.book_code = b.code)::int AS purchases
      FROM pm_book b ORDER BY b.code`);
    const purchases = await query(
      `SELECT book_code, rule, email, order_id, amount, visitor_id, created_at
       FROM pm_purchase ORDER BY created_at DESC LIMIT 50`);
    const watches = await query(
      `SELECT visitor_id, book_code, seconds, pct, updated_at FROM pm_watch
       ORDER BY updated_at DESC LIMIT 50`);
    return res.json({
      rule: (process.env.PM_ATTRIBUTION_RULE || 'first_click'),
      books: books.rows, purchases: purchases.rows, watches: watches.rows,
    });
  } catch (e) {
    console.error('❌ [PM] report failed:', e.message);
    return res.status(500).json({ error: 'internal' });
  }
});

router.post('/api/set-video', async (req, res) => {
  try {
    const secret = process.env.GHL_WEBHOOK_SECRET;
    if (!secret || req.query.key !== secret) return res.status(401).json({ error: 'unauthorized' });
    const code = String(req.query.code || '');
    const vimeo = String(req.query.vimeo || '');
    if (!code || !vimeo) return res.status(400).json({ error: 'code and vimeo required' });
    const upd = code === 'all'
      ? await query('UPDATE pm_book SET vimeo_ref = $1', [vimeo])
      : await query('UPDATE pm_book SET vimeo_ref = $1 WHERE code = $2', [vimeo, code]);
    return res.json({ updated: upd.rowCount });
  } catch (e) {
    return res.status(500).json({ error: 'internal' });
  }
});

/* ------------------------------------------------------------- the stand-in checkout */

router.get('/:code/checkout-sim', async (req, res) => {
  const code = esc(req.params.code);
  pageCsp(res);
  res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Test checkout</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#F8F4EF;margin:0;display:grid;place-items:center;min-height:100vh}
.card{background:#fff;border:1px solid #E9E2D9;border-radius:16px;padding:28px;max-width:420px;margin:16px;text-align:center}
button{background:#42047D;color:#fff;border:0;border-radius:10px;padding:14px 22px;font-size:15px;font-weight:700;cursor:pointer}
.note{color:#777;font-size:13px;margin-top:14px}</style></head><body>
<div class="card"><h2>Test checkout</h2>
<p>This stands in for the GoHighLevel checkout until the test funnel exists. Completing it
sends the same purchase record the real GHL webhook will send.</p>
<button id="buy">Complete test purchase · £0</button>
<p class="note" id="out">Book link: ${code}</p></div>
<script>
document.getElementById('buy').onclick = async () => {
  const r = await fetch('/m/api/sim-purchase', {method:'POST',headers:{'Content-Type':'application/json'},
    body: JSON.stringify({code: ${JSON.stringify(req.params.code)}})});
  const j = await r.json();
  document.getElementById('out').textContent = j.ok
    ? ('Purchase saved — attributed to "' + j.book + '" under the ' + j.rule + ' rule.')
    : 'Something went wrong.';
};
</script></body></html>`);
});

/* ------------------------------------------------------------------ the public page */

router.get('/:code', async (req, res) => {
  try {
    const code = String(req.params.code).toLowerCase();
    const b = await query('SELECT * FROM pm_book WHERE code = $1', [code]);
    if (!b.rows.length) {
      return res.status(404).type('html')
        .send('<!DOCTYPE html><meta charset="utf-8"><title>Not found</title><p style="font-family:system-ui;margin:40px">This masterclass link is not live yet.</p>');
    }
    const book = b.rows[0];

    /* the anonymous visitor: one cookie, no account, no personal data */
    let visitorId = readCookie(req, 'pm_vid');
    if (!visitorId || !UUID_RE.test(visitorId)) {
      visitorId = crypto.randomUUID();
      res.setHeader('Set-Cookie',
        `pm_vid=${visitorId}; Max-Age=31536000; Path=/; SameSite=Lax; Secure`);
    }

    /* the click IS the product: which book version brought this person here */
    await query(
      'INSERT INTO pm_click (book_code, visitor_id, user_agent) VALUES ($1, $2, $3)',
      [book.code, visitorId, String(req.headers['user-agent'] || '').slice(0, 300)]);

    /* the author's universal affiliate identity rides into the checkout alongside the
       visitor reference, so GHL's own affiliate commission can key on it too */
    const aff =
      (book.affiliate_id ? `&pm_aff_id=${encodeURIComponent(book.affiliate_id)}` : '') +
      (book.affiliate_name ? `&pm_aff_name=${encodeURIComponent(book.affiliate_name)}` : '');
    const checkoutBase = process.env.PM_CHECKOUT_URL || '';
    const buyHref = checkoutBase
      ? `${checkoutBase}${checkoutBase.includes('?') ? '&' : '?'}pm_ref=${visitorId}&pm_book=${encodeURIComponent(book.code)}${aff}`
      : `/m/${encodeURIComponent(book.code)}/checkout-sim`;
    const embed = playerUrl(book.vimeo_ref);

    pageCsp(res);
    res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(book.title)}</title>
<style>
  /* The design Munawar approved from the local preview (30 Dec): BS-BRAND-001 colours
     only, no gradients — solid Architect Indigo hero (BS-01 foundation), the logo on
     Pure White, Pearl ground, the video in a floating card. */
  *{box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#F8F4EF;color:#1a1a1a;margin:0}
  .brand{display:flex;align-items:center;justify-content:center;padding:14px 16px;background:#fff;border-bottom:1px solid #E9E2D9}
  .brand img{height:34px;width:auto}
  @media (min-width:640px){.brand{justify-content:flex-start;padding-left:24px}}
  .hero{background:#42047D;color:#fff;text-align:center;padding:44px 16px 120px}
  .kicker{display:inline-block;color:#F8F4EF;opacity:.85;font-weight:700;font-size:12px;letter-spacing:.14em;
          text-transform:uppercase;border:1px solid rgba(255,255,255,.35);border-radius:999px;padding:6px 14px}
  h1{font-size:clamp(26px,5vw,36px);line-height:1.15;margin:18px auto 8px;max-width:680px;font-weight:800}
  .by{color:rgba(255,255,255,.85);margin:0;font-size:17px}
  .wrap{max-width:880px;margin:-88px auto 0;padding:0 16px 56px}
  .player{position:relative;padding-top:56.25%;border-radius:18px;overflow:hidden;background:#000;
          box-shadow:0 24px 60px rgba(27,2,52,.35)}
  .player iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
  .next{background:#fff;border:1px solid #E9E2D9;border-radius:16px;margin-top:26px;padding:22px 20px;text-align:center}
  .next h2{font-size:19px;margin:0 0 6px}
  .next p{color:#555;font-size:14px;margin:0 0 16px;line-height:1.5}
  .cta{display:block;text-align:center;background:#42047D;color:#fff;text-decoration:none;
       border-radius:12px;padding:17px;font-size:16px;font-weight:700;transition:background .15s}
  .cta:hover{background:#2E0358}
  .fine{color:#8a8a8a;font-size:12px;text-align:center;margin-top:20px}
</style></head><body>
<div class="brand"><img src="https://www.brandscaling.co.uk/home/assets/logo-bs.png" alt="Brandscaling"></div>
<div class="hero">
  <span class="kicker">Property Masters 27 Playbook</span>
  <h1>${esc(book.title)}</h1>
  <p class="by">A masterclass with ${esc(book.author_name)}</p>
</div>
<div class="wrap">
  <div class="player"><iframe id="pm-player" src="${embed}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe></div>
  <div class="next">
    <h2>Ready to go further?</h2>
    <p>Take the next step with ${esc(book.author_name)} and the Property Masters.</p>
    <a class="cta" href="${esc(buyHref)}">Get the full programme →</a>
  </div>
  <p class="fine">Brandscaling · Decision Intelligence &amp; Infinite Scaling Mastery</p>
</div>
<script src="https://player.vimeo.com/api/player.js"></script>
<script>
(function () {
  var code = ${JSON.stringify(book.code)}, vimeo = ${JSON.stringify(String(book.vimeo_ref))};
  var player = new Vimeo.Player(document.getElementById('pm-player'));
  var maxS = 0, maxP = 0, sentS = -1, dur = 0;
  player.getDuration().then(function (d) { dur = d || 0; });
  player.on('timeupdate', function (e) {
    if (e.seconds > maxS) { maxS = Math.floor(e.seconds); if (dur > 0) maxP = Math.min(100, Math.round(100 * maxS / dur)); }
  });
  function send() {
    if (maxS <= 0 || maxS === sentS) return;
    sentS = maxS;
    var body = JSON.stringify({ code: code, vimeo: vimeo, seconds: maxS, pct: maxP });
    /* sendBeacon survives tab close; fetch keepalive is the fallback */
    if (!(navigator.sendBeacon && navigator.sendBeacon('/m/api/watch', new Blob([body], { type: 'application/json' })))) {
      fetch('/m/api/watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    }
  }
  setInterval(send, 15000);
  player.on('ended', send);
  player.on('pause', send);
  window.addEventListener('pagehide', send);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') send(); });
})();
</script></body></html>`);
  } catch (e) {
    console.error('❌ [PM] page failed:', e.message);
    res.status(500).type('html').send('<p style="font-family:system-ui;margin:40px">Something went wrong. Try again in a moment.</p>');
  }
});

module.exports = { router, recordPurchase };
