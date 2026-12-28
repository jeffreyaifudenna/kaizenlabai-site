// Vercel Routing Middleware: counts self-identified bots that request our pages.
// It never changes or blocks the response; counting happens after the page is served (waitUntil).
// Keys (Upstash Redis):
//   bots:since                     first day counted (YYYY-MM-DD)
//   bots:all / bots:d:<day>        requests per bot name (+ _total)
//   bots:u:<day>:<name|_total>     estimated different visitors (HyperLogLog of a one-way hash; no addresses kept)
//   bots:v:d:<day> / bots:x:d:<day> verified / unverified requests, for bots whose operators publish addresses
//   bots:p:d:<day>                 which of our pages and files bots asked for (anything else under one "other" row)
//   tools:d:<day>                  developer tools and scripts (curl etc.), kept out of the bot counts
//   bots:ua:d:<day>                user agents of "Other bots" (sorted set, member = user agent, score = requests; top UA_KEEP kept; kept 90 days)
//   bots:uh:d:<day>                same, for visits that tripped the catch-all but look like a person's browser (not counted as bots)
import { botName, isTool, maybePerson, verify, visitorHash, redisConfig, redisPipeline, day, sitePath, UA_KEEP, UA_MAX } from './lib/bots.js';

export const config = {
  // Pages and the files bots read; skip images, icons, scripts and the API itself.
  matcher: ['/', '/videos/:path*', '/agents/:path*', '/news/:path*', '/where-ai-is-heading/:path*', '/open-source/:path*', '/bots/:path*', '/robots.txt', '/llms.txt', '/sitemap.xml', '/index.md'],
};

const TEN_DAYS = 60 * 60 * 24 * 10;
const NINETY_DAYS = 60 * 60 * 24 * 90; // only the user-agent lists, so unnamed bots can be reviewed over time

function logUa(key, ua) {
  return [['ZINCRBY', key, 1, ua.slice(0, UA_MAX)], ['ZREMRANGEBYRANK', key, 0, -(UA_KEEP + 1)], ['EXPIRE', key, NINETY_DAYS]];
}

async function count(request, name, tool, person) {
  const ua = request.headers.get('user-agent') || '';
  const ip = (request.headers.get('x-real-ip') || (request.headers.get('x-forwarded-for') || '').split(',')[0] || '').trim();
  const d = day(new Date());
  if (person) return redisPipeline(logUa('bots:uh:d:' + d, ua));
  if (tool) {
    const k = 'tools:d:' + d;
    return redisPipeline([['HINCRBY', k, '_total', 1], ['EXPIRE', k, TEN_DAYS]]);
  }
  const [hash, ok] = await Promise.all([visitorHash(ip, ua), verify(name, ip).catch(() => null)]);
  const dayKey = 'bots:d:' + d, uName = 'bots:u:' + d + ':' + name, uAll = 'bots:u:' + d + ':_total', pKey = 'bots:p:d:' + d;
  let path = '/'; try { path = sitePath(new URL(request.url).pathname); } catch (e) {}
  const cmds = [
    ['SET', 'bots:since', d, 'NX'],
    ['HINCRBY', 'bots:all', name, 1],
    ['HINCRBY', 'bots:all', '_total', 1],
    ['HINCRBY', dayKey, name, 1],
    ['HINCRBY', dayKey, '_total', 1],
    ['EXPIRE', dayKey, TEN_DAYS],
    ['PFADD', uName, hash], ['EXPIRE', uName, TEN_DAYS],
    ['PFADD', uAll, hash], ['EXPIRE', uAll, TEN_DAYS],
    ['HINCRBY', pKey, path, 1], ['EXPIRE', pKey, TEN_DAYS],
  ];
  if (name === 'Other bots') cmds.push(...logUa('bots:ua:d:' + d, ua));
  if (ok !== null) { const k = (ok ? 'bots:v:d:' : 'bots:x:d:') + d; cmds.push(['HINCRBY', k, name, 1], ['EXPIRE', k, TEN_DAYS]); }
  return redisPipeline(cmds);
}

export default function middleware(request, context) {
  if (!redisConfig()) return;
  const ua = request.headers.get('user-agent') || '';
  const name = botName(ua), tool = !name && isTool(ua), person = !name && !tool && maybePerson(ua);
  if (!name && !tool && !person) return;
  const work = count(request, name, tool, person).catch(() => {});
  if (context && typeof context.waitUntil === 'function') context.waitUntil(work);
}
