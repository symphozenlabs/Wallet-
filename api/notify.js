const { createClient } = require('@supabase/supabase-js');
const { escapeHtml } = require('./invitations');

// Emails a member when someone records that they paid them, so the recipient can confirm it.
// The database allows one notification per pending repayment, claimed by the person who recorded
// it. Recipient email addresses are looked up here on the server and never returned to the app.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

module.exports = async function notifyRepayment(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Use POST.' }); }
  const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const from = process.env.NOTIFICATION_FROM || process.env.INVITATION_FROM || 'Wallet <onboarding@resend.dev>';
  const appUrl = (process.env.APP_BASE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '')).replace(/\/$/, '');
  // Notifications are optional: without these settings, nothing is sent and the app carries on.
  if (!supabaseUrl || !publishableKey || !serviceKey || !resendKey || !appUrl) return res.status(204).end();

  const token = String(req.headers?.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: 'Please sign in again.' });
  const { gid, sid } = req.body || {};
  if (typeof gid !== 'string' || typeof sid !== 'string' || !UUID.test(gid) || !UUID.test(sid)) return res.status(400).json({ error: 'Check the repayment and try again.' });

  try {
    const user = createClient(supabaseUrl, publishableKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${token}` } } });
    const { data: who, error: authError } = await user.auth.getUser(token);
    if (authError || !who.user?.email_confirmed_at) return res.status(401).json({ error: 'Please sign in with your verified email address.' });

    const { data: claim, error: claimError } = await user.rpc('wallet_claim_notification', { gid, sid });
    if (claimError) return res.status(403).json({ error: 'You do not have access to this repayment.' });
    if (!claim || !claim.wants_email) return res.status(204).end();

    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: recipient, error: lookupError } = await admin.auth.admin.getUserById(claim.recipient);
    const email = recipient?.user?.email;
    if (lookupError || !email || !recipient.user.email_confirmed_at) return res.status(204).end();

    const amount = new Intl.NumberFormat(claim.currency === 'INR' ? 'en-IN' : 'en', { style: 'currency', currency: claim.currency }).format(claim.amount / 100);
    const link = `${appUrl}/group/${gid}`;
    const sender = escapeHtml(claim.sender_name), group = escapeHtml(claim.group_name);
    const html = `<div style="font-family:Arial,sans-serif;color:#17342e;line-height:1.6;max-width:560px;margin:32px auto;padding:24px"><h1 style="color:#17634f;font-size:22px">Did you receive this repayment?</h1><p>${sender} says they paid you <strong>${escapeHtml(amount)}</strong> in <strong>${group}</strong>.</p><p>It will count toward your balances once you confirm it. If you did not receive it, you can decline.</p><p style="margin:28px 0"><a href="${escapeHtml(link)}" style="background:#17634f;color:white;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Open Wallet</a></p><p style="font-size:13px;color:#60776f">Wallet only keeps records; it does not move money. You can turn these emails off in your Wallet profile.</p></div>`;
    const text = `${claim.sender_name} says they paid you ${amount} in ${claim.group_name}.\n\nOpen Wallet to confirm or decline it: ${link}\n\nWallet only keeps records; it does not move money. You can turn these emails off in your Wallet profile.`;
    const sent = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [email], subject: 'Did you receive a repayment?', html, text }),
    });
    if (!sent.ok) { console.error('Wallet repayment email was rejected by the provider.', sent.status); return res.status(502).json({ error: 'The email could not be sent.' }); }
    return res.status(202).json({ message: 'The recipient was notified.' });
  } catch (error) {
    console.error('Wallet repayment notification failed.', error instanceof Error ? error.message : 'Unknown error');
    return res.status(500).json({ error: 'The notification could not be sent.' });
  }
};
