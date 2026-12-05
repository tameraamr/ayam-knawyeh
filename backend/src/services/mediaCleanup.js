// Deletes from Cloudinary the photos/videos of a deleted (or replaced) article or ad,
// so storage doesn't keep growing with files nobody can see anymore.
// Safety rules: only files in this app's folders, and only when no other article
// or ad still references them. Failures are logged, never thrown.
const { v2: cloudinary } = require('cloudinary');
const Article = require('../models/Article');
const Ad = require('../models/Ad');

const APP_FOLDERS = ['ayam_knawyeh_images/', 'ayam_knawyeh_videos/'];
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

/** Every Cloudinary file an article/ad uses: cover image, video, images inside the HTML. */
function mediaOf(doc) {
  const urls = new Set();
  if (doc?.imageUrl) urls.add(doc.imageUrl);
  if (doc?.videoUrl) urls.add(doc.videoUrl);
  for (const u of String(doc?.content || '').match(CLOUDINARY_URL_RE) || []) urls.add(u);
  return [...urls];
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function stillUsed(publicId) {
  const re = new RegExp(escapeRe(publicId));
  const q = { $or: [{ imageUrl: re }, { videoUrl: re }, { content: re }] };
  const [a, b] = await Promise.all([Article.exists(q), Ad.exists(q)]);
  return !!(a || b);
}

/** Deletes the given files if unused. Call AFTER the article/ad change is saved. */
async function deleteUnusedMedia(urls) {
  if (!process.env.CLOUDINARY_URL) return; // not configured (local/tests)
  for (const url of urls) {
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
