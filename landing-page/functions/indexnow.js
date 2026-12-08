// IndexNow: tell search engines the moment a blog post goes live.
//
// Posts are uploaded ahead of time and go live at their publish_at
// (09:00 and 18:00 IST), with no deploy at that moment. Bing, Yandex,
// Seznam, Naver and the other IndexNow engines would otherwise find
// a new post only on their next sitemap crawl. A cron trigger (see
// wrangler.jsonc) runs ten minutes after each slot and submits the
// posts that went live in the last few hours.
//
// Google does not take IndexNow; it reads /sitemap-blog.xml, which
// lists a post as soon as it is live.
//
// The key is public by design: the protocol proves ownership by
// serving it at /<key>.txt on this host.
import { sql } from './lib/db.js';

export const INDEXNOW_KEY = 'd33260a51e356b2eb83646e281bc5fec';
const HOST = 'billzap.app';
const SITE = `https://${HOST}`;

/** Submit URLs to IndexNow. Returns the HTTP status, or 0 when there was nothing to send. */
export async function submit(urls) {
  if (!urls.length) return 0;
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      host: HOST,
      key: INDEXNOW_KEY,
      keyLocation: `${SITE}/${INDEXNOW_KEY}.txt`,
      urlList: urls,
    }),
  });
  return res.status;
}

/** The posts that went live in the last `hours` hours, plus the blog index they now appear on. */
export async function pingNewPosts(hours = 6) {
  const rows = await sql`
    SELECT slug FROM posts
     WHERE status = 'published'
       AND published_at <= now()
       AND published_at > now() - make_interval(hours => ${hours})`;
  if (!rows.length) return { sent: 0, status: 0 };
  const urls = rows.map((r) => `${SITE}/blog/${r.slug}`).concat(`${SITE}/blog`);
  const status = await submit(urls);
  console.log(`indexnow: ${rows.length} post(s), status ${status}`, urls);
  return { sent: rows.length, status };
}
