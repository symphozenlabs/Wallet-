// Receives crash reports from the web app and writes them to the Vercel function logs.
// Reports are scrubbed of emails, tokens, keys, and URL query strings or fragments
// (Supabase sign-in links carry tokens there) before anything is logged.

const LIMIT_PER_MINUTE = 30;
const recent = new Map(); // best-effort, per function instance; nothing here is logged

function scrub(value, max) {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s)'"]+/g, url => url.replace(/[?#].*$/, ''))
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]')
    .replace(/\b(?:sb_[a-z]+_|re_|sk_|pk_)[\w-]{8,}/g, '[key]')
    .replace(/\b(?:access|refresh)_token=[^&\s]+/gi, '[token]')
    .slice(0, max);
}

function limited(ip) {
  const now = Date.now(), key = String(ip || 'unknown');
  const hits = (recent.get(key) || []).filter(time => now - time < 60_000);
  hits.push(now); recent.set(key, hits);
  if (recent.size > 5000) recent.clear();
  return hits.length > LIMIT_PER_MINUTE;
}

module.exports = async function reportError(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Use POST.' }); }
  const ip = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  if (limited(ip)) return res.status(429).end();
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== 'object' || !body.message) return res.status(400).json({ error: 'Send a message.' });
  const path = scrub(String(body.path || '').replace(/[?#].*$/, ''), 200);
  console.error(JSON.stringify({
    type: 'wallet_client_error',
    kind: scrub(body.kind || 'error', 40),
    message: scrub(body.message, 500),
    stack: scrub(body.stack, 4000),
    path,
    release: process.env.VERCEL_GIT_COMMIT_SHA ? process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7) : 'local',
  }));
  return res.status(204).end();
};

module.exports.scrub = scrub;
