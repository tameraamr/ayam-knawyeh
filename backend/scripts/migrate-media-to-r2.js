#!/usr/bin/env node
// One-off migration of all media from Cloudinary to Cloudflare R2.
//
//   node scripts/migrate-media-to-r2.js --dry-run   # count files and sizes, change nothing
//   node scripts/migrate-media-to-r2.js --copy      # copy files to R2 (resumable), DB untouched
//   node scripts/migrate-media-to-r2.js --apply     # copy anything missing, then rewrite URLs in the DB
//
// Needs MONGODB_URI and the R2_* / MEDIA_PUBLIC_URL variables (backend/.env).
// Writes to backend/migration/: a full JSON backup of articles and ads (before
// --apply) and map.json (old URL → new URL), which makes reruns resume instead of
// re-uploading. Cloudinary files are NOT deleted: it stays as a fallback.
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const storage = require('../src/services/storage');

const MODE = process.argv.includes('--apply') ? 'apply' : process.argv.includes('--copy') ? 'copy' : 'dry-run';
const OUT = path.join(__dirname, '..', 'migration');
const MAP_FILE = path.join(OUT, 'map.json');
const CLOUDINARY_RE = /https:\/\/res\.cloudinary\.com\/[^"'\s)<>]+/g;

const fmtMB = (b) => `${(b / 1024 / 1024).toFixed(1)} MB`;
const isVideo = (url) => url.includes('/video/upload/');

/** Undo transformations in a Cloudinary URL so we fetch the original upload. */
function originalUrl(url) {
  return url.replace(/\/(image|video)\/upload\/(?:[^/]*,[^/]*\/|[a-z]_[^/]+\/)+(?=v\d+\/)/, '/$1/upload/');
}

function collect(docs) {
  const urls = new Set();
  for (const d of docs) {
    for (const u of [d.imageUrl, d.videoUrl]) if (u && u.includes('res.cloudinary.com')) urls.add(u);
    for (const u of String(d.content || '').match(CLOUDINARY_RE) || []) urls.add(u);
  }
  return [...urls];
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function copyOne(url) {
  const src = originalUrl(url);
  if (!isVideo(url)) return storage.saveImage(await download(src));
  // Video: stream to a temp file; the poster comes from Cloudinary's still-frame URL.
  const tmp = path.join(os.tmpdir(), `mig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, await download(src));
  try {
    const poster = src.replace('/video/upload/', '/video/upload/so_1,w_1080,c_limit,q_auto,f_jpg/').replace(/\.[a-z0-9]+$/i, '.jpg');
    let posterBuffer;
    try { posterBuffer = await download(poster); } catch (e) { console.warn('  (no poster)', e.message); }
    const ext = (src.match(/\.([a-z0-9]+)$/i) || [, 'mp4'])[1];
    return await storage.saveVideo(tmp, { ext, contentType: ext === 'mov' ? 'video/quicktime' : `video/${ext}`, posterBuffer });
  } finally {
    fs.unlinkSync(tmp);
  }
}

(async () => {
  if (MODE !== 'dry-run' && !storage.isConfigured()) {
    console.error('R2 is not configured: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, MEDIA_PUBLIC_URL');
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const articles = await db.collection('articles').find({}).toArray();
  const ads = await db.collection('ads').find({}).toArray();
  const urls = collect([...articles, ...ads]);
  const map = fs.existsSync(MAP_FILE) ? JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')) : {};
  console.log(`Mode: ${MODE} · ${articles.length} articles, ${ads.length} ads · ${urls.length} Cloudinary files (${Object.keys(map).length} already copied)`);

  if (MODE === 'dry-run') {
    let total = 0, images = 0, videos = 0, missing = 0;
    for (const u of urls) {
      const r = await fetch(originalUrl(u), { method: 'HEAD' });
      if (!r.ok) { missing++; console.log('  missing:', u); continue; }
      total += Number(r.headers.get('content-length') || 0);
      isVideo(u) ? videos++ : images++;
    }
    console.log(`${images} images, ${videos} videos, ${missing} missing · total ${fmtMB(total)} to copy`);
    await mongoose.disconnect();
    return;
  }

  // Copy (resumable)
  let done = 0, failed = 0;
  for (const u of urls) {
    if (map[u]) continue;
    try {
      map[u] = await copyOne(u);
      fs.writeFileSync(MAP_FILE, JSON.stringify(map, null, 2));
      console.log(`  ✓ ${++done}/${urls.length}  ${u.split('/').pop()} → ${map[u].split('/').pop()}`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${u}: ${e.message}`);
    }
  }
  console.log(`Copied ${done}, failed ${failed}, total mapped ${Object.keys(map).length}/${urls.length}`);

  if (MODE === 'apply') {
    if (failed) { console.error('Not rewriting the DB: some files failed. Rerun to retry them.'); process.exit(1); }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(OUT, `backup-${stamp}.json`), JSON.stringify({ articles, ads }, null, 2));
    const rewrite = (s) => (typeof s === 'string' ? s.replace(CLOUDINARY_RE, (u) => map[u] || u) : s);
    let changed = 0;
    for (const [name, docs] of [['articles', articles], ['ads', ads]]) {
      for (const d of docs) {
        const upd = {};
        for (const f of ['imageUrl', 'videoUrl', 'content']) {
          const v = rewrite(d[f]);
          if (v !== d[f]) upd[f] = v;
        }
        if (Object.keys(upd).length) { await db.collection(name).updateOne({ _id: d._id }, { $set: upd }); changed++; }
      }
    }
    console.log(`DB updated: ${changed} documents. Backup: migration/backup-${stamp}.json`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
