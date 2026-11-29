// Public, read-only bot counts for all my sites: GET /api/bots
// { since, updated,
//   last7:   { total, visitors, bots: [{ name, count, visitors, verified, unverified }] },
//   allTime: { total, bots: [{ name, count }] },
//   tools7:  requests from developer tools and scripts (not counted as bots),
//   daily:   [{ day, requests, visitors }] oldest first, last 7 days
//   pages7:  [{ site, path, where, count }] which pages and files bots asked for, last 7 days (top 50)
//   sites:   [{ site, name, url, since, last7, allTime, bots: [{ name, count }] }] requests per site, busiest first
//   verifiable: bot names whose operators publish their addresses }
// The top-level counts cover every site. visitors is an estimate (HyperLogLog), counted from the day it was added;
// verified/unverified only for verifiable bots. The hub's per-site numbers are the total minus the other sites
// (the hub writes no per-site keys; see middleware.js).
import { redisConfig, redisPipeline, day, VERIFY, SITES, HUB } from '../lib/bots.js';

export const config = { runtime: 'edge' };

function toMap(flat) {
  // HGETALL returns [field, value, field, value, ...]
  const m = {};
  for (let i = 0; flat && i < flat.length; i += 2) m[flat[i]] = Number(flat[i + 1]) || 0;
  return m;
}
function toRaw(flat) {
  const m = {};
  for (let i = 0; flat && i < flat.length; i += 2) m[flat[i]] = flat[i + 1];
  return m;
}
function toList(m) {
  m = { ...m }; const total = m._total || 0; delete m._total;
  const bots = Object.entries(m).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return { total, bots };
}
function addInto(sum, m) { for (const k in m) sum[k] = (sum[k] || 0) + m[k]; }
function topBots(m, n) {
  return Object.entries(m).filter(([k, v]) => k !== '_total' && v > 0).map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count).slice(0, n);
}
function siteInfo(site) {
  const s = SITES[site] || { name: site, url: null };
  let host = null; try { host = s.url ? new URL(s.url).host : null; } catch (e) {}
  return { name: s.name, url: s.url, host };
}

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
      // per site (other sites only): 45 first day, 46 all-time requests, 47-53 requests per day
      ['HGETALL', 'bots:s:since'], ['HGETALL', 'bots:s:all'],
      ...days.map(d => ['HGETALL', 'bots:s:d:' + d]),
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
    const pages7 = Object.entries(pg).map(([field, count]) => {
      const bar = field.indexOf('|'), site = bar > 0 ? field.slice(0, bar) : HUB, path = bar > 0 ? field.slice(bar + 1) : field;
      const host = site === HUB ? null : siteInfo(site).host;
      return { site, path, where: host ? host + path : site === HUB ? path : site + ' ' + path, count };
    }).sort((a, b) => b.count - a.count).slice(0, 50);

    const sSince = toRaw(res[45].result), sAll = toMap(res[46].result), sDays = res.slice(47, 54).map(r => toMap(r.result));
    const others = [...new Set(Object.keys(sSince).concat(Object.keys(sAll)))].filter(s => s && s !== HUB).sort();

    // second round: different visitors per bot (union of the 7 daily estimates) + each other site's bots per day
    const pf = last7.bots.map(b => ['PFCOUNT', ...days.map(d => 'bots:u:' + d + ':' + b.name)]);
    const sb = [];
    others.forEach(s => days.forEach(d => sb.push(['HGETALL', 'bots:s:b:d:' + d + ':' + s])));
    const r2 = pf.length || sb.length ? await redisPipeline(pf.concat(sb)) : [];
    last7.bots.forEach((b, i) => {
      b.visitors = Number(r2[i].result) || 0;
      if (VERIFY[b.name]) { b.verified = ver[b.name] || 0; b.unverified = unv[b.name] || 0; }
    });

    const sites = others.map((s, j) => {
      const bots = {};
      r2.slice(pf.length + j * 7, pf.length + j * 7 + 7).forEach(r => addInto(bots, toMap(r.result)));
      const info = siteInfo(s);
      return { site: s, name: info.name, url: info.url, since: sSince[s] || null, last7: sDays.reduce((a, m) => a + (m[s] || 0), 0), allTime: sAll[s] || 0, _bots: bots };
    });
    // the hub: everything the other sites did not count
    const hubBots = {}; for (const k in sum) if (k !== '_total') hubBots[k] = sum[k];
    sites.forEach(s => { for (const k in s._bots) hubBots[k] = (hubBots[k] || 0) - s._bots[k]; });
    const hub = siteInfo(HUB);
    sites.push({
      site: HUB, name: hub.name, url: hub.url, since,
      last7: Math.max(0, last7.total - sites.reduce((a, s) => a + s.last7, 0)),
      allTime: Math.max(0, allTime.total - sites.reduce((a, s) => a + s.allTime, 0)),
      _bots: hubBots,
    });
    sites.forEach(s => { s.bots = topBots(s._bots, 10); delete s._bots; });
    sites.sort((a, b) => b.last7 - a.last7 || b.allTime - a.allTime);

    return new Response(JSON.stringify({ since, updated: new Date().toISOString(), last7, allTime, tools7, daily, pages7, sites, verifiable: Object.keys(VERIFY) }), { status: 200, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'unavailable' }), { status: 503, headers });
  }
}
