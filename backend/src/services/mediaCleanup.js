// Deletes from Cloudinary the photos/videos of a deleted (or replaced) article or ad,
// so storage doesn't keep growing with files nobody can see anymore.
// Safety rules: only files in this app's folders, and only when no other article
// or ad still references them. Failures are logged, never thrown.
const { v2: cloudinary } = require('cloudinary');
const Article = require('../models/Article');
const Ad = require('../models/Ad');
const storage = require('./storage');

const APP_FOLDERS = ['ayam_knawyeh_images/', 'ayam_knawyeh_videos/'];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CLOUDINARY_URL_RE = /https:\/\/res\.cloudinary\.com\/[^"'\s)<>]+/g;

/** https://res.cloudinary.com/<cloud>/<image|video>/upload/[transforms/]v123/<public_id>.<ext> */
function parseCloudinaryUrl(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/res\.cloudinary\.com\/[^/]+\/(image|video)\/upload\/(?:.*?\/)?v\d+\/(.+)\.[a-z0-9]+(?:\?.*)?$/i);
  if (!m) return null;
  const [, resourceType, publicId] = m;
  if (!APP_FOLDERS.some((f) => publicId.startsWith(f))) return null;
  return { resourceType, publicId };
}

/** Every media file an article/ad uses (Cloudinary or R2): cover, video, images inside the HTML. */
function mediaOf(doc) {
  const urls = new Set();
  if (doc?.imageUrl) urls.add(doc.imageUrl);
  if (doc?.videoUrl) urls.add(doc.videoUrl);
  const html = String(doc?.content || '');
  for (const u of html.match(CLOUDINARY_URL_RE) || []) urls.add(u);
  const base = String(process.env.MEDIA_PUBLIC_URL || '').replace(/\/+$/, '');
  if (base) {
    const r2Re = new RegExp(escapeRe(base) + '/[^"\'\\s)<>]+', 'g');
    for (const u of html.match(r2Re) || []) urls.add(u);
  }
  return [...urls];
}


async function stillUsed(publicId) {
  const re = new RegExp(escapeRe(publicId));
  const q = { $or: [{ imageUrl: re }, { videoUrl: re }, { content: re }] };
  const [a, b] = await Promise.all([Article.exists(q), Ad.exists(q)]);
  return !!(a || b);
}

/** Deletes the given files if unused. Call AFTER the article/ad change is saved. */
async function deleteUnusedMedia(urls) {
  for (const url of urls) {
    // Files on Cloudflare R2
    if (storage.isR2Url(url)) {
      try {
        const id = url.split('/').pop().replace(/\.[a-z0-9]+$/i, '');
        if (await stillUsed(id)) continue;
        const n = await storage.deleteByUrl(url);
        if (n) console.log(`🗑️  R2: deleted ${url} (+variants)`);
      } catch (err) {
        console.error('R2 cleanup failed for', url, err.message);
      }
      continue;
    }
    // Files on Cloudinary
    if (!process.env.CLOUDINARY_URL) continue; // not configured (local/tests)
    const parsed = parseCloudinaryUrl(url);
    if (!parsed) continue;
    try {
      if (await stillUsed(parsed.publicId)) continue;
      await cloudinary.uploader.destroy(parsed.publicId, { resource_type: parsed.resourceType, invalidate: true });
      console.log(`🗑️  Cloudinary: deleted ${parsed.resourceType} ${parsed.publicId}`);
    } catch (err) {
      console.error('Cloudinary cleanup failed for', url, err.message);
    }
  }
}

module.exports = { parseCloudinaryUrl, mediaOf, deleteUnusedMedia };
