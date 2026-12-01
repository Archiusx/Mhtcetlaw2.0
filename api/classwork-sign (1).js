/**
 * /api/classwork-sign.js — signs Cloudinary uploads for the Classwork section.
 *
 * The Cloudinary API secret never reaches the browser. The browser asks this endpoint for a
 * short-lived signature, then uploads the file straight to Cloudinary.
 *
 * Vercel env vars (Project → Settings → Environment Variables):
 *   CLOUDINARY_CLOUD_NAME   e.g. dxxxxxxxx
 *   CLOUDINARY_API_KEY
 *   CLOUDINARY_API_SECRET   (CLOUDINARY_SECRET_KEY also works)
 * Optional:
 *   TEACHER_EMAILS          comma-separated emails allowed to post assignments
 *                           (defaults to the two admin emails)
 *   FIREBASE_WEB_API_KEY    only if you rotate the public web key
 *
 * POST /api/classwork-sign
 * Header: Authorization: Bearer <Firebase ID token>
 * Body:   { kind: "assignment" | "submission", assignmentId?: "..." }
 * Reply:  { cloudName, apiKey, timestamp, signature, folder, allowedFormats }
 */
const crypto = require('crypto');

const FIREBASE_WEB_API_KEY =
  process.env.FIREBASE_WEB_API_KEY || 'AIzaSyBtWu9rJli1ngM-xMJeDa10fNRCHFE_EO8';

const DEFAULT_TEACHERS = ['co.2024.prdeshkar@bitwardha.ac.in', 'class11art@gmail.com'];
const TEACHERS = (process.env.TEACHER_EMAILS
  ? process.env.TEACHER_EMAILS.split(',')
  : DEFAULT_TEACHERS
).map((s) => s.trim().toLowerCase()).filter(Boolean);

const ALLOWED_FORMATS = 'jpg,jpeg,png,webp,pdf';
const RATE_LIMIT = 30; // signatures per minute per user (best-effort, per instance)
const hits = new Map();

function cors(req, res) {
  const origin = req.headers.origin;
  const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
}

async function verifyToken(idToken) {
  const r = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_API_KEY,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
  );
  if (!r.ok) return null;
  const j = await r.json();
  const u = j && j.users && j.users[0];
  if (!u) return null;
  return { uid: u.localId, email: String(u.email || '').toLowerCase(), verified: !!u.emailVerified };
}

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_SECRET_KEY || '').trim();
  const missing = [
    !cloudName && 'CLOUDINARY_CLOUD_NAME',
    !apiKey && 'CLOUDINARY_API_KEY',
    !apiSecret && 'CLOUDINARY_API_SECRET (or CLOUDINARY_SECRET_KEY)',
  ].filter(Boolean);
  if (missing.length) {
    return res.status(500).json({ error: 'Server is missing: ' + missing.join(', ') + '. Add them in Vercel (Production) and redeploy.' });
  }

  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return res.status(401).json({ error: 'Please sign in first.' });
  let user;
  try { user = await verifyToken(m[1]); } catch (e) { user = null; }
  if (!user) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });

  const now = Date.now();
  const arr = (hits.get(user.uid) || []).filter((t) => now - t < 60000);
  if (arr.length >= RATE_LIMIT) return res.status(429).json({ error: 'Too many uploads. Wait a minute and try again.' });
  arr.push(now); hits.set(user.uid, arr);

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const kind = body.kind;

  let folder;
  if (kind === 'assignment') {
    if (!TEACHERS.includes(user.email) || !user.verified) {
      return res.status(403).json({ error: 'Only teachers can upload assignment files.' });
    }
    folder = 'mhtcet-classwork/assignments';
  } else if (kind === 'submission') {
    const aid = String(body.assignmentId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!aid) return res.status(400).json({ error: 'Missing assignment.' });
    folder = 'mhtcet-classwork/submissions/' + aid + '/' + user.uid;
  } else {
    return res.status(400).json({ error: 'Invalid upload type.' });
  }

  const timestamp = Math.floor(now / 1000);
  // Cloudinary signature: sha1 of alphabetically-sorted "k=v" pairs + API secret
  const toSign = 'allowed_formats=' + ALLOWED_FORMATS + '&folder=' + folder + '&timestamp=' + timestamp;
  const signature = crypto.createHash('sha1').update(toSign + apiSecret).digest('hex');

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ cloudName, apiKey, timestamp, signature, folder, allowedFormats: ALLOWED_FORMATS });
};
