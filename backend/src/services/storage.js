// Media storage on Cloudflare R2 (S3-compatible). Cloudflare doesn't charge for
// downloads, which is what overran the Cloudinary free plan.
//
// R2 doesn't resize on the fly like Cloudinary, so every image is stored in the
// sizes the app needs, right at upload:
//   images/<id>.jpg        original, max 1600px (what imageUrl points to)
//   images/<id>_w1080.webp large  (carousel, cover, article body)
//   images/<id>_w320.webp  thumbnail (list rows)
//   videos/<id>.<ext>      the video as uploaded
//   videos/<id>_poster.webp still frame shown until the preview plays
//   videos/<id>_preview.mp4 first 30 s, no audio, small: autoplays on the home page
// The app derives the variant URLs from the original (mobile/lib/media.ts).
//
// Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET,
//      MEDIA_PUBLIC_URL (e.g. https://media.example.com, no trailing slash).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const sharp = require('sharp');
const { S3Client, PutObjectCommand, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { createPreview } = require('./videoPreview');

const IMAGE_VARIANTS = [
  { suffix: '_w1080', width: 1080, quality: 78 },
  { suffix: '_w320', width: 320, quality: 70 },
];
const CACHE_FOREVER = 'public, max-age=31536000, immutable'; // keys never change content

let client = null; // created lazily; tests can inject one with _setClient()
function s3() {
  if (!client) {
    client = new S3Client({
      region: 'auto',
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return client;
}

const bucket = () => process.env.R2_BUCKET;
const publicBase = () => String(process.env.MEDIA_PUBLIC_URL || '').replace(/\/+$/, '');
const publicUrl = (key) => `${publicBase()}/${key}`;

function isConfigured() {
  return ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'MEDIA_PUBLIC_URL']
    .every((k) => !!process.env[k]);
}

/** True for a URL of a file stored by this module. */
function isR2Url(url) {
  return typeof url === 'string' && !!publicBase() && url.startsWith(publicBase() + '/');
}

function put(key, body, contentType) {
  return s3().send(new PutObjectCommand({
    Bucket: bucket(), Key: key, Body: body, ContentType: contentType, CacheControl: CACHE_FOREVER,
  }));
}

/** Stores an image (Buffer) in all sizes. Returns the original's public URL. */
async function saveImage(buffer) {
  const id = randomUUID();
  const base = sharp(buffer, { failOn: 'none' }).rotate(); // apply EXIF orientation
  const original = await base.clone()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
  await put(`images/${id}.jpg`, original, 'image/jpeg');
  for (const v of IMAGE_VARIANTS) {
    const out = await base.clone()
      .resize({ width: v.width, withoutEnlargement: true })
      .webp({ quality: v.quality })
      .toBuffer();
    await put(`images/${id}${v.suffix}.webp`, out, 'image/webp');
  }
  return publicUrl(`images/${id}.jpg`);
}

/** Stores a still frame for a video key (Buffer, any image format). */
async function savePoster(videoKey, buffer) {
  const out = await sharp(buffer, { failOn: 'none' })
    .resize({ width: 1080, withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
  await put(videoKey.replace(/\.[a-z0-9]+$/i, '_poster.webp'), out, 'image/webp');
}

/** Stores a video from a file on disk (streamed, multipart). Returns its public URL. */
async function saveVideo(filePath, { ext = 'mp4', contentType = 'video/mp4', posterBuffer } = {}) {
  const key = `videos/${randomUUID()}.${String(ext).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4'}`;
  await new Upload({
    client: s3(),
    params: { Bucket: bucket(), Key: key, Body: fs.createReadStream(filePath), ContentType: contentType, CacheControl: CACHE_FOREVER },
  }).done();
  if (posterBuffer) {
    try { await savePoster(key, posterBuffer); } catch (e) { console.error('Poster failed for', key, e.message); }
  }
  await saveVideoPreview(key, filePath);
  return publicUrl(key);
}

/** Creates and stores the 30 s home preview of a video. Never throws: without it the
 * app shows the poster with ▶, so the upload must not fail because of the preview. */
async function saveVideoPreview(videoKey, filePath) {
  const out = path.join(os.tmpdir(), `preview-${randomUUID()}.mp4`);
  try {
    await createPreview(filePath, out);
    await put(videoKey.replace(/\.[a-z0-9]+$/i, '_preview.mp4'), fs.readFileSync(out), 'video/mp4');
    return true;
  } catch (e) {
    console.error('Video preview failed for', videoKey, e.message);
    return false;
  } finally {
    fs.unlink(out, () => {});
  }
}

/** Every key belonging to a stored file (the file plus its variants/poster). */
function keysFor(url) {
  if (!isR2Url(url)) return [];
  const key = url.slice(publicBase().length + 1);
  const m = key.match(/^images\/([0-9a-f-]{36})\.jpg$/i);
  if (m) return [key, ...IMAGE_VARIANTS.map((v) => `images/${m[1]}${v.suffix}.webp`)];
  const v = key.match(/^videos\/([0-9a-f-]{36})\.[a-z0-9]+$/i);
  if (v) return [key, `videos/${v[1]}_poster.webp`, `videos/${v[1]}_preview.mp4`];
  return [];
}

/** Deletes a stored file and its variants. */
async function deleteByUrl(url) {
  const keys = keysFor(url);
  if (!keys.length) return 0;
  await s3().send(new DeleteObjectsCommand({
    Bucket: bucket(), Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
  }));
  return keys.length;
}

module.exports = {
  isConfigured, isR2Url, saveImage, saveVideo, savePoster, saveVideoPreview, deleteByUrl, keysFor,
  _setClient: (c) => { client = c; },
};
