// Paid bot radar for AI agents: GET /api/bot-radar  ($0.01 USDC per call via x402 v2, https://x402.org)
//   No PAYMENT-SIGNATURE header -> 402 with the PAYMENT-REQUIRED header (base64 JSON) and the same JSON as the body.
//   Valid payment               -> 200 with live data and a PAYMENT-RESPONSE header (base64 settlement result).
//   ?sample=1                   -> free: top 3 bots of the last 7 days, so agents can see the shape before paying.
// Aggregate only. No IP addresses are stored or returned; user agents a person's browser might send are left out.
// Settings (Vercel env): X402_PAY_TO (receiving wallet, required), X402_NETWORK (default Base Sepolia test network),
// X402_FACILITATOR (default the public test facilitator).
import { redisConfig, redisPipeline, day, VERIFY } from '../lib/bots.js';

export const config = { runtime: 'edge' };

const PRICE = '10000'; // atomic USDC units (6 decimals) = $0.01
const USDC = {
  'eip155:84532': { asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', name: 'USDC' },     // Base Sepolia (test)
  'eip155:8453': { asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin' },  // Base
};

const json = (body, status, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE', ...extra },
});
const b64 = obj => btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
const unb64 = s => JSON.parse(decodeURIComponent(escape(atob(s))));

function toMap(flat) {
  const m = {};
  for (let i = 0; flat && i < flat.length; i += 2) m[flat[i]] = Number(flat[i + 1]) || 0;
  return m;
}
const addInto = (sum, m) => { for (const k in m) sum[k] = (sum[k] || 0) + m[k]; };
const ranked = m => Object.entries(m).filter(([k]) => k !== '_total').map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
const lastDays = n => Array.from({ length: n }, (_, i) => day(new Date(Date.now() - i * 864e5)));

async function sample() {
  const days = lastDays(7);
  const res = await redisPipeline(days.map(d => ['HGETALL', 'bots:d:' + d]));
  const sum = {}; res.forEach(r => addInto(sum, toMap(r.result)));
  return { sample: true, window: 'last 7 days', requests: sum._total || 0, topBots: ranked(sum).slice(0, 3),
    full: 'GET /api/bot-radar without ?sample, $0.01 USDC via x402' };
}

// Paid answers are cached in Redis for 60s, so many calls (or parallel calls with one signature) cost 1 command, not ~180.
async function cachedRadar() {
  const hit = await redisPipeline([['GET', 'radar:cache']]);
  if (hit[0].result) return JSON.parse(hit[0].result);
  const data = await radar();
  await redisPipeline([['SET', 'radar:cache', JSON.stringify(data), 'EX', 60]]);
  return data;
}

async function radar() {
  const days = lastDays(10), days90 = lastDays(90); // day counts are kept 10 days, bot user-agent lists 90
  const res = await redisPipeline([
    ['GET', 'bots:since'], ['HGETALL', 'bots:all'],
    ...days.map(d => ['HGETALL', 'bots:d:' + d]),
    ...days.map(d => ['HGETALL', 'bots:v:d:' + d]),
    ...days.map(d => ['HGETALL', 'bots:x:d:' + d]),
    ...days.map(d => ['HGETALL', 'bots:p:d:' + d]),
    ...days.map(d => ['PFCOUNT', 'bots:u:' + d + ':_total']),
    ...days90.map(d => ['ZRANGE', 'bots:ua:d:' + d, 0, -1, 'WITHSCORES']),
  ]);
  let i = 2; const take = n => res.slice(i, i += n).map(r => r.result);
  const perDay = take(10).map(toMap), ver = {}, unv = {}, pg = {}, sum = {}, ua = {};
  take(10).forEach(r => addInto(ver, toMap(r))); take(10).forEach(r => addInto(unv, toMap(r)));
  take(10).forEach(r => addInto(pg, toMap(r)));
  const visitors = take(10).map(Number);
  take(90).forEach(r => addInto(ua, toMap(r)));
  perDay.forEach(m => addInto(sum, m));
  const bots = ranked(sum);
  if (bots.length) {
    const u = await redisPipeline(bots.map(b => ['PFCOUNT', ...days.map(d => 'bots:u:' + d + ':' + b.name)]));
    bots.forEach((b, k) => {
      b.visitors = Number(u[k].result) || 0;
      if (VERIFY[b.name]) { b.verified = ver[b.name] || 0; b.unverified = unv[b.name] || 0; }
    });
  }
  return {
    since: res[0].result || null, updated: new Date().toISOString(),
    last10: { requests: sum._total || 0, bots },
    daily: days.map((d, k) => ({ day: d, requests: perDay[k]._total || 0, visitors: visitors[k] || 0, bots: ranked(perDay[k]) })).reverse(),
    pages10: Object.entries(pg).filter(([p]) => !p.includes('|')).map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count),
    allTime: { requests: toMap(res[1].result)._total || 0, bots: ranked(toMap(res[1].result)) },
    // email addresses some hobby crawlers put in their user agent are removed
    unnamedBots90: Object.entries(ua).map(([ua, count]) => ({ ua: ua.replace(/(mailto:)?[^\s;()<>]+@[^\s;()<>]+\.[a-z]{2,}/gi, '[email removed]'), count })).sort((a, b) => b.count - a.count),
    verifiable: Object.keys(VERIFY),
    notes: 'Self-identified bots only (by User-Agent). visitors are HyperLogLog estimates. No IP addresses are stored.',
  };
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'PAYMENT-SIGNATURE', 'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE' } });
  if (!redisConfig()) return json({ error: 'not configured' }, 503);
  const url = new URL(request.url);
  try {
    if (url.searchParams.has('sample')) {
      // one cache entry only: any other query string redirects, so the free sample can't be used to drain the Redis quota
      if (url.search !== '?sample=1') return new Response(null, { status: 308, headers: { Location: url.pathname + '?sample=1' } });
      return json(await sample(), 200, { 'Cache-Control': 'public, s-maxage=300' });
    }
  } catch (e) { return json({ error: 'unavailable' }, 503); }

  const payTo = process.env.X402_PAY_TO, network = process.env.X402_NETWORK || 'eip155:84532';
  const facilitator = (process.env.X402_FACILITATOR || 'https://x402.org/facilitator').replace(/\/$/, '');
  if (!payTo || !USDC[network]) return json({ error: 'payments not configured' }, 503);

  const requirements = { scheme: 'exact', network, amount: PRICE, asset: USDC[network].asset, payTo, maxTimeoutSeconds: 60,
    extra: { name: USDC[network].name, version: '2' } };
  const required = error => {
    const body = { x402Version: 2, error, accepts: [requirements], resource: { url: url.origin + url.pathname,
      description: 'Live AI-bot traffic to kaizenlabai.com: per-bot requests, visitors, verification, pages read, 10-day daily series, 90-day unnamed-bot user agents. Aggregate only.',
      mimeType: 'application/json', serviceName: 'KaizenLabAI Bot Radar' } };
    return json(body, 402, { 'PAYMENT-REQUIRED': b64(body), 'Cache-Control': 'no-store' });
  };

  const sig = request.headers.get('payment-signature');
  if (!sig) return required('PAYMENT-SIGNATURE header is required');
  let paymentPayload;
  try { paymentPayload = unb64(sig); } catch (e) { return json({ error: 'PAYMENT-SIGNATURE is not valid base64 JSON' }, 400, { 'Cache-Control': 'no-store' }); }

  const call = (path) => fetch(facilitator + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }) }).then(r => r.json());
  try {
    const v = await call('/verify');
    if (!v.isValid) return required(v.invalidReason || 'payment invalid');
    const data = await cachedRadar();                 // build the answer first, then take the money
    const s = await call('/settle');
    if (!s.success) {
      console.log('x402 settle failed', s.errorReason, s.transaction || '');
      const r = required(s.errorReason || 'settlement failed');
      r.headers.set('PAYMENT-RESPONSE', b64(s));
      return r;
    }
    return json(data, 200, { 'PAYMENT-RESPONSE': b64(s), 'Cache-Control': 'no-store' });
  } catch (e) {
    console.log('x402 error', String(e)); // a settle may already be on chain; check the wallet if this appears
    return json({ error: 'unavailable' }, 503, { 'Cache-Control': 'no-store' });
  }
}
