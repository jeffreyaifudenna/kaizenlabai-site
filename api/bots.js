// Public, read-only bot counts: GET /api/bots
// { since, updated,
//   last7:   { total, visitors, bots: [{ name, count, visitors, verified, unverified }] },
//   allTime: { total, bots: [{ name, count }] },
//   tools7:  requests from developer tools and scripts (not counted as bots),
//   daily:   [{ day, requests, visitors }] oldest first, last 7 days
//   pages7:  [{ path, count }] which pages and files bots asked for, last 7 days
//   verifiable: bot names whose operators publish their addresses
//   unnamed7: [{ ua, count, label }] user agents behind "Other bots" (label "likely bot"), last 7 days. User agents that
//             look like a person's browser are still logged for review (bots:uh) but no longer published here.
//   unnamed30: same as unnamed7, over the last 30 days (user-agent lists are kept 90 days) }
// visitors is an estimate (HyperLogLog), counted from the day it was added; verified/unverified only for verifiable bots.
import { redisConfig, redisPipeline, day, VERIFY, sitePath } from '../lib/bots.js';

export const config = { runtime: 'edge' };

function toMap(flat) {
  // HGETALL returns [field, value, field, value, ...]
  const m = {};
  for (let i = 0; flat && i < flat.length; i += 2) m[flat[i]] = Number(flat[i + 1]) || 0;
  return m;
}
function toList(m) {
  m = { ...m }; const total = m._total || 0; delete m._total;
  const bots = Object.entries(m).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return { total, bots };
}
function addInto(sum, m) { for (const k in m) sum[k] = (sum[k] || 0) + m[k]; }

export default async function handler() {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600', 'Access-Control-Allow-Origin': '*' };
  if (!redisConfig()) return new Response(JSON.stringify({ error: 'not configured' }), { status: 503, headers });
  try {
    const days = [];
    for (let i = 0; i < 7; i++) days.push(day(new Date(Date.now() - i * 864e5)));
    const res = await redisPipeline([
      ['GET', 'bots:since'], ['HGETALL', 'bots:all'],
      ...days.map(d => ['HGETALL', 'bots:d:' + d]),
      ...days.map(d => ['HGETALL', 'bots:v:d:' + d]),
      ...days.map(d => ['HGETALL', 'bots:x:d:' + d]),
      ...days.map(d => ['HGET', 'tools:d:' + d, '_total']),
      ['PFCOUNT', ...days.map(d => 'bots:u:' + d + ':_total')],
      ...days.map(d => ['PFCOUNT', 'bots:u:' + d + ':_total']),
      ...days.map(d => ['HGETALL', 'bots:p:d:' + d]),
      ...days.map(d => ['ZRANGE', 'bots:ua:d:' + d, 0, -1, 'WITHSCORES']),
      ...days.map(d => ['ZRANGE', 'bots:uh:d:' + d, 0, -1, 'WITHSCORES']),
    ]);
    const days30 = [];
    for (let i = 0; i < 30; i++) days30.push(day(new Date(Date.now() - i * 864e5)));
    const res30 = await redisPipeline([
      ...days30.map(d => ['ZRANGE', 'bots:ua:d:' + d, 0, -1, 'WITHSCORES']),
      ...days30.map(d => ['ZRANGE', 'bots:uh:d:' + d, 0, -1, 'WITHSCORES']),
    ]);
    const since = res[0].result || null;
    const allTime = toList(toMap(res[1].result));
    const sum = {}, ver = {}, unv = {};
    res.slice(2, 9).forEach(r => addInto(sum, toMap(r.result)));
    res.slice(9, 16).forEach(r => addInto(ver, toMap(r.result)));
    res.slice(16, 23).forEach(r => addInto(unv, toMap(r.result)));
    const tools7 = res.slice(23, 30).reduce((a, r) => a + (Number(r.result) || 0), 0);
    const last7 = toList(sum);
    last7.visitors = Number(res[30].result) || 0;
    const daily = days.map((d, i) => ({ day: d, requests: toMap(res[2 + i].result)._total || 0, visitors: Number(res[31 + i].result) || 0 })).reverse();
    const pg = {}; res.slice(38, 45).forEach(r => addInto(pg, toMap(r.result)));
    // "site|path" fields are other sites' pages left over from Nov 28-29, when all sites briefly shared these keys
    // older entries may hold made-up paths: fold them into the "other" row; cap the list
    const pgs = {};
    Object.entries(pg).filter(([path]) => !path.includes('|')).forEach(([path, n]) => { const k = path.charAt(0) === '/' ? sitePath(path) : path; pgs[k] = (pgs[k] || 0) + (Number(n) || 0); });
    const pages7 = Object.entries(pgs).map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count).slice(0, 30);
    const ub = {}, uh = {};
    res.slice(45, 52).forEach(r => addInto(ub, toMap(r.result)));
    res.slice(52, 59).forEach(r => addInto(uh, toMap(r.result)));
    // anyone can send any user agent, so only publish ones that look like a bot's name tag:
    // nothing with an email address or a long token-like run, and no more than 200 characters
    const publishable = ([ua]) => ua.length <= 200 && !ua.includes('@') && !/[A-Za-z0-9_-]{32,}/.test(ua);
    const unnamed7 = [
      ...Object.entries(ub).filter(publishable).map(([ua, count]) => ({ ua, count, label: 'likely bot' })),
    ].sort((a, b) => b.count - a.count).slice(0, 100);
    const ub30 = {}, uh30 = {};
    res30.slice(0, 30).forEach(r => addInto(ub30, toMap(r.result)));
    res30.slice(30, 60).forEach(r => addInto(uh30, toMap(r.result)));
    const unnamed30 = [
      ...Object.entries(ub30).filter(publishable).map(([ua, count]) => ({ ua, count, label: 'likely bot' })),
    ].sort((a, b) => b.count - a.count).slice(0, 100);
    // different visitors per bot (union of the 7 daily estimates)
    if (last7.bots.length) {
      const u = await redisPipeline(last7.bots.map(b => ['PFCOUNT', ...days.map(d => 'bots:u:' + d + ':' + b.name)]));
      last7.bots.forEach((b, i) => {
        b.visitors = Number(u[i].result) || 0;
        if (VERIFY[b.name]) { b.verified = ver[b.name] || 0; b.unverified = unv[b.name] || 0; }
      });
    }
    return new Response(JSON.stringify({ since, updated: new Date().toISOString(), last7, allTime, tools7, daily, pages7, verifiable: Object.keys(VERIFY), unnamed7, unnamed30 }), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'unavailable' }), { status: 503, headers });
  }
}
