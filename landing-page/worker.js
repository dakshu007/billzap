// The site on Cloudflare: one Worker in front of the static files.
//
// The static pages are Workers static assets (dist/, staged by the
// deploy workflow). This file is what netlify.toml used to be — the
// redirects, the headers, and the routing to the three dynamic
// handlers — plus a thin adapter, because the handlers in functions/
// are written against the Netlify (Lambda-style) event shape and there
// is no reason to rewrite them: they take an event and return
// { statusCode, headers, body }, and that maps onto Request/Response
// one to one.
//
// Everything except /assets/* runs through here (see wrangler.jsonc).
// /assets/* is fonts and images: served straight from the asset store,
// headers from _headers, never costing a Worker invocation.
import { handler as blog } from './functions/blog.js';
import { handler as api } from './functions/api.js';
import { handler as studio } from './functions/studio.js';
import { handler as tryPage } from './functions/try.js';
import { readTry } from './functions/lib/try-session.js';
import { INDEXNOW_KEY, pingNewPosts } from './functions/indexnow.js';
// Search Console ownership file. Served from here, not the asset
// store: static assets redirect /x.html to /x, and Google wants the
// exact filename to answer 200.
import GSC_FILE from './googled23738155d4d0020.html';

const HOST = 'billzap.app';

// ── Security headers ───────────────────────────────────────────────
// From netlify.toml — see the comment there in git history for why
// the CSP grants exactly these hosts — plus www.google.com and
// *.g.doubleclick.net, where GA4 sends its hits when Google signals is
// on (Google's own CSP guide lists both). Without them every page view
// was refused by the browser and never reached Analytics.
// static.cloudflareinsights.com and cloudflareinsights.com are for the
// Web Analytics beacon Cloudflare injects into every page it serves.
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), interest-cohort=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://www.google-analytics.com https://www.googletagmanager.com https://www.google.com https://*.g.doubleclick.net; font-src 'self'; connect-src 'self' https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com https://www.google.com https://*.g.doubleclick.net https://cloudflareinsights.com https://script.google.com https://script.googleusercontent.com; form-action 'self'; frame-ancestors 'self'; base-uri 'self'; object-src 'none'; upgrade-insecure-requests",
};

// ── Redirects ──────────────────────────────────────────────────────
// First match wins, as in netlify.toml.
const EXACT = {
  '/download': ['/#download', 302],
  '/features': ['/#features', 302],
  '/faq': ['/#faq', 302],
  '/case-study.html': ['/', 301],     // the old case study is gone
  '/privacy.html': ['/privacy/', 301],
  '/README.md': ['/', 301],
};
// Earlier deploys published the whole landing-page folder; anything
// crawled from it goes to the real page rather than a 404.
const PREFIX = [['/build/', '/'], ['/google-sheet/', '/']];

// ── Dynamic routes ─────────────────────────────────────────────────
function route(path) {
  if (path === '/blog' || path.startsWith('/blog/') || path.startsWith('/media/') ||
      path === '/sitemap-blog.xml') return blog;
  if (path === '/api' || path.startsWith('/api/')) return api;
  if (path === '/s' || path.startsWith('/s/')) return studio;
  if (path === '/try' || path === '/try/') return tryPage;
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // One hostname. www, and the workers.dev address, both 301 to the
    // apex so search engines see a single site.
    if (url.hostname !== HOST && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      return Response.redirect(`https://${HOST}${url.pathname}${url.search}`, 301);
    }

    const path = url.pathname;
    if (path === '/googled23738155d4d0020.html') {
      return new Response(GSC_FILE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    // IndexNow ownership key (see functions/indexnow.js).
    if (path === `/${INDEXNOW_KEY}.txt`) {
      return new Response(INDEXNOW_KEY, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const exact = EXACT[path];
    if (exact) return redirect(exact[0], exact[1]);
    for (const [from, to] of PREFIX) if (path.startsWith(from)) return redirect(to, 301);

    // The demo app's files are public, but its page opens only for
    // somebody who has been through the form at /try.
    if (path === '/try/app') return redirect('/try/app/', 301);
    if ((path === '/try/app/' || path === '/try/app/index.html') &&
        !readTry(request.headers.get('cookie') || '')) {
      return redirect('/try', 302);
    }

    const fn = route(path);
    if (fn === blog && request.method === 'GET') {
      return withHeaders(await cachedBlog(request, url, ctx), path);
    }
    const res = fn ? await run(fn, request, url) : await env.ASSETS.fetch(request);
    return withHeaders(res, path);
  },

  // Cron (wrangler.jsonc): ten minutes after each publishing slot, tell
  // the IndexNow search engines about the posts that just went live.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(pingNewPosts(6).catch((e) => console.error('indexnow failed', e)));
  },
};

// ── Blog edge cache ────────────────────────────────────────────────
// A Worker's own responses never reach Cloudflare's cache on their
// own, so the s-maxage the blog sets did nothing: every reader and
// every crawler hit the database. Good pages are now kept here twice:
//   - a fresh copy for a minute, so a burst of readers (or a site
//     scanner opening every post at once) is one database read, and a
//     new post still shows up within a minute;
//   - a stale copy for a week, served only when the database fails,
//     so a hiccup shows the last good page instead of a 500.
// Only 200s are kept; a 404 or a 500 is never cached.
const FRESH_SECONDS = 60;
const STALE_SECONDS = 7 * 24 * 3600;

async function cachedBlog(request, url, ctx) {
  // The blog ignores the query string, so tracking parameters must not
  // split the cache.
  const key = new Request(`${url.origin}${url.pathname}`);
  const staleKey = new Request(`${url.origin}/__stale${url.pathname}`);
  let cache = null;
  try { cache = caches.default; } catch { /* no cache here (local dev) */ }

  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return restore(hit);
    } catch (err) { console.error('blog cache read failed', err); }
  }

  const res = await run(blog, request, url);

  if (cache && res.status === 200) {
    const keep = (seconds) => {
      const copy = new Response(res.clone().body, res);
      copy.headers.set('X-Origin-Cache-Control', res.headers.get('Cache-Control') || '');
      copy.headers.set('Cache-Control', `public, max-age=${seconds}`);
      return copy;
    };
    const fresh = keep(FRESH_SECONDS);
    const stale = keep(STALE_SECONDS);
    const save = Promise.all([cache.put(key, fresh), cache.put(staleKey, stale)])
      .catch((err) => console.error('blog cache write failed', err));
    if (ctx?.waitUntil) ctx.waitUntil(save); else await save;
    return res;
  }

  if (cache && res.status >= 500) {
    try {
      const old = await cache.match(staleKey);
      if (old) {
        console.error('blog failed, serving the last good copy', url.pathname);
        const out = restore(old);
        // The reader's copy must not be cached downstream as if new.
        out.headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
        return out;
      }
    } catch (err) { console.error('blog stale read failed', err); }
  }
  return res;
}

/** A cached copy, with the headers the blog itself sent. */
function restore(cached) {
  const out = new Response(cached.body, cached);
  const orig = out.headers.get('X-Origin-Cache-Control');
  out.headers.delete('X-Origin-Cache-Control');
  if (orig) out.headers.set('Cache-Control', orig); else out.headers.delete('Cache-Control');
  return out;
}

function redirect(location, status) {
  return new Response(null, { status, headers: { Location: location } });
}

/** Netlify event in, Netlify result out. */
async function run(fn, request, url) {
  const hasBody = !['GET', 'HEAD'].includes(request.method);
  const event = {
    path: url.pathname,
    httpMethod: request.method,
    headers: Object.fromEntries(request.headers),   // lower-cased keys, as on Netlify
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: hasBody ? await request.text() : null,
    isBase64Encoded: false,
    rawUrl: request.url,
  };

  let r;
  try {
    r = await fn(event);
  } catch (err) {
    console.error('handler threw', err);
    r = { statusCode: 500, headers: { 'Content-Type': 'text/plain' }, body: 'Server error' };
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(r.headers || {})) headers.set(k, String(v));
  for (const [k, vs] of Object.entries(r.multiValueHeaders || {})) {
    for (const v of vs) headers.append(k, String(v));
  }

  const status = r.statusCode || 200;
  let body = r.body ?? '';
  if (r.isBase64Encoded) body = Buffer.from(body, 'base64');
  if (request.method === 'HEAD' || [101, 204, 205, 304].includes(status)) body = null;
  return new Response(body, { status, headers });
}

/** The [[headers]] blocks of netlify.toml. */
function withHeaders(res, path) {
  const out = new Response(res.body, res);   // asset responses are immutable
  const h = out.headers;
  for (const [k, v] of Object.entries(SECURITY)) if (!h.has(k)) h.set(k, v);

  if (path.startsWith('/s/') || path === '/s') {
    // The studio must never be indexed, cached or sent as a referrer.
    h.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    h.set('Cache-Control', 'no-store');
    h.set('Referrer-Policy', 'no-referrer');
  } else if (path.startsWith('/api/') || path === '/api') {
    h.set('X-Robots-Tag', 'noindex, nofollow');
    h.set('Cache-Control', 'no-store');
  } else if (path.startsWith('/try/app/')) {
    // The Flutter demo. It compiles WebAssembly (CanvasKit), may run a
    // worker from a blob, and fetches fallback fonts for scripts the
    // bundled fonts lack, so it gets its own policy. Nothing in it is
    // content for a search engine, and its file names do not change
    // between deploys, so every file revalidates.
    h.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https://fonts.gstatic.com; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
    h.set('X-Robots-Tag', 'noindex, nofollow');
    h.set('Cache-Control', 'public, max-age=0, must-revalidate');
  } else if (path === '/llms.txt' || path === '/llms-full.txt') {
    // Read by crawlers that expect text/plain, not a download.
    h.set('Content-Type', 'text/plain; charset=utf-8');
    h.set('Cache-Control', 'public, max-age=3600');
  } else if (path === '/sitemap.xml') {
    h.set('Content-Type', 'application/xml; charset=utf-8');
  } else if (h.get('Content-Type')?.startsWith('text/html') && !route(path)) {
    // HTML must revalidate so a deploy is visible immediately.
    h.set('Cache-Control', 'public, max-age=0, must-revalidate');
  }
  return out;
}
