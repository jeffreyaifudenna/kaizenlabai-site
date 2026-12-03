// Contact form: POST /api/contact (form fields: topic, name, email, message, _gotcha)
// Emails the message to the lab's inbox through Resend (https://resend.com), from contact@kaizenlabai.com,
// with Reply-To set to the visitor so a reply in Gmail goes straight back to them.
// Settings (Vercel environment variables, never in code):
//   RESEND_API_KEY   a Resend key with "sending access" only
//   CONTACT_TO       where messages are delivered (e.g. hello@kaizenlabai.com, which forwards to Gmail)
//   CONTACT_FROM     optional, defaults to "KaizenLabAI contact <contact@kaizenlabai.com>"
// Spam guards: a hidden "_gotcha" field bots fill in, size limits, and at most 5 sends per visitor per hour
// (counted in the same Redis the bot counts use, under a one-way hash; no addresses kept).
import { redisConfig, redisPipeline, visitorHash } from '../lib/bots.js';

export const config = { runtime: 'edge' };

const TOPICS = ['Paid project', 'Talk or podcast', 'Experiment idea', 'Just saying hi'];
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const clean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export default async function handler(request) {
  if (request.method !== 'POST') return json(405, { error: 'POST only' });
  const key = process.env.RESEND_API_KEY, to = process.env.CONTACT_TO;
  if (!key || !to) return json(503, { error: 'not configured' });

  let f;
  try { f = await request.formData(); } catch { return json(400, { error: 'bad form' }); }
  if (clean(f.get('_gotcha'), 200)) return json(200, { ok: true }); // a bot filled the hidden field: pretend it worked, send nothing

  const email = clean(f.get('email'), 200), message = clean(f.get('message'), 4000), name = clean(f.get('name'), 100).replace(/[\r\n]+/g, ' ');
  const topic = TOPICS.includes(f.get('topic')) ? f.get('topic') : 'No topic picked';
  if (!EMAIL.test(email) || !message) return json(400, { error: 'email and message are required' });

  // at most 5 messages per visitor per hour
  if (redisConfig()) {
    try {
      const ip = (request.headers.get('x-real-ip') || (request.headers.get('x-forwarded-for') || '').split(',')[0] || '').trim();
      const k = 'contact:rl:' + await visitorHash(ip, 'contact');
      const [n] = await redisPipeline([['INCR', k], ['EXPIRE', k, 3600]]);
      if (Number(n && n.result) > 5) return json(429, { error: 'too many messages, try again later' });
    } catch { /* if the counter is down, still let the message through */ }
  }

  const who = name ? name + ' (' + email + ')' : email;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.CONTACT_FROM || 'KaizenLabAI contact <contact@kaizenlabai.com>',
      to: [to],
      reply_to: email,
      subject: '[' + topic + '] ' + (name || email),
      text: 'Topic: ' + topic + '\nFrom: ' + who + '\n\n' + message + '\n\n(Sent from the contact box on kaizenlabai.com. Hit Reply to answer them.)',
      html: '<p><b>Topic:</b> ' + esc(topic) + '<br><b>From:</b> ' + esc(who) + '</p><p style="white-space:pre-wrap">' + esc(message) + '</p><p style="color:#888;font-size:12px">Sent from the contact box on kaizenlabai.com. Hit Reply to answer them.</p>',
    }),
  });
  if (!r.ok) return json(502, { error: 'could not send' });
  return json(200, { ok: true });
}
