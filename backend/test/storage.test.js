// Tests for services/storage.js with a fake R2 client (records every object written
// or deleted) and real image processing (sharp). Nothing is sent to Cloudflare.
const path = require('path');
const fs = require('fs');
const os = require('os');
const sharp = require('sharp');
const { S3Client } = require('@aws-sdk/client-s3');

process.env.R2_ACCOUNT_ID = 'acc';
process.env.R2_ACCESS_KEY_ID = 'key';
process.env.R2_SECRET_ACCESS_KEY = 'secret';
process.env.R2_BUCKET = 'media';
process.env.MEDIA_PUBLIC_URL = 'https://media.example.com/';

const storage = require(path.join(__dirname, '..', 'src/services/storage'));

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

// A real S3Client whose network layer is replaced: every request is recorded, never sent.
const written = new Map();
const deleted = [];
const client = new S3Client({ region: 'auto', endpoint: 'https://acc.r2.cloudflarestorage.com', credentials: { accessKeyId: 'k', secretAccessKey: 's' } });
client.send = async (cmd) => {
  const name = cmd.constructor.name;
  if (name === 'PutObjectCommand') {
    const body = cmd.input.Body;
    const buf = Buffer.isBuffer(body) ? body : await streamToBuffer(body);
    written.set(cmd.input.Key, { buf, type: cmd.input.ContentType, cache: cmd.input.CacheControl });
    return {};
  }
  if (name === 'DeleteObjectsCommand') { deleted.push(...cmd.input.Delete.Objects.map((o) => o.Key)); return {}; }
  throw new Error('unexpected command ' + name);
};
storage._setClient(client);

function streamToBuffer(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  });
}

(async () => {
  try {
    check('configured from env', storage.isConfigured());

    // A large "phone photo"
    const photo = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#8c1222' } }).jpeg({ quality: 95 }).toBuffer();
    const url = await storage.saveImage(photo);
    const id = url.match(/images\/([0-9a-f-]{36})\.jpg$/)?.[1];
    check('image URL uses the public base without double slash', /^https:\/\/media\.example\.com\/images\/[0-9a-f-]{36}\.jpg$/.test(url), url);
    const orig = written.get(`images/${id}.jpg`);
    const big = written.get(`images/${id}_w1080.webp`);
    const thumb = written.get(`images/${id}_w320.webp`);
    check('3 sizes stored', !!(orig && big && thumb));
    const mOrig = await sharp(orig.buf).metadata();
    const mBig = await sharp(big.buf).metadata();
    const mThumb = await sharp(thumb.buf).metadata();
    check('original limited to 1600px', mOrig.width === 1600 && mOrig.format === 'jpeg', `${mOrig.width}x${mOrig.height}`);
    check('large is 1080px webp', mBig.width === 1080 && mBig.format === 'webp');
    check('thumbnail is 320px webp', mThumb.width === 320 && mThumb.format === 'webp');
    check('long-lived cache headers', orig.cache.includes('immutable') && thumb.type === 'image/webp');
    check('thumbnail is small', thumb.buf.length < 20 * 1024, `${thumb.buf.length} bytes`);

    // Small images are not enlarged
    const small = await sharp({ create: { width: 200, height: 150, channels: 3, background: '#fff' } }).png().toBuffer();
    const smallUrl = await storage.saveImage(small);
    const sid = smallUrl.match(/images\/([0-9a-f-]{36})\.jpg$/)[1];
    check('small image not upscaled', (await sharp(written.get(`images/${sid}_w1080.webp`).buf).metadata()).width === 200);

    // Video + poster
    // A real 40-second test video (colour bars), so the 30 s preview can be checked
    const tmp = path.join(os.tmpdir(), `test-video-${Date.now()}.mp4`);
    require('child_process').execFileSync(require('ffmpeg-static'), ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=40:size=1280x720:rate=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tmp]);
    const tmpSize = fs.statSync(tmp).size;
    const poster = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: '#000' } }).jpeg().toBuffer();
    const vurl = await storage.saveVideo(tmp, { ext: 'mp4', contentType: 'video/mp4', posterBuffer: poster });
    fs.unlinkSync(tmp);
    const vid = vurl.match(/videos\/([0-9a-f-]{36})\.mp4$/)?.[1];
    check('video stored unchanged', !!vid && written.get(`videos/${vid}.mp4`)?.buf.length === tmpSize);
    const prev = written.get(`videos/${vid}_preview.mp4`);
    check('30 s preview stored', !!prev && prev.type === 'video/mp4');
    const prevFile = path.join(os.tmpdir(), `prev-${Date.now()}.mp4`);
    fs.writeFileSync(prevFile, prev.buf);
    const info = require('child_process').spawnSync(require('ffmpeg-static'), ['-hide_banner', '-i', prevFile]).stderr.toString();
    fs.unlinkSync(prevFile);
    const dur = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
    const secs = dur ? (+dur[1]) * 3600 + (+dur[2]) * 60 + parseFloat(dur[3]) : -1;
    check('preview is 30 s, no audio, max 960px', Math.abs(secs - 30) < 0.5 && !/Audio:/.test(info) && /960x540/.test(info), `${secs}s`);
    const p = written.get(`videos/${vid}_poster.webp`);
    check('poster stored as 1080px webp', !!p && (await sharp(p.buf).metadata()).width === 1080);

    // Keys and deletion
    check('keysFor image = original + 2 variants', storage.keysFor(url).length === 3);
    check('keysFor video = video + poster + preview', storage.keysFor(vurl).length === 3);
    check('foreign URLs are never ours', !storage.isR2Url('https://res.cloudinary.com/x/a.jpg') && storage.keysFor('https://evil.com/images/x.jpg').length === 0);
    await storage.deleteByUrl(url);
    check('delete removes all 3 image files', [`images/${id}.jpg`, `images/${id}_w1080.webp`, `images/${id}_w320.webp`].every((k) => deleted.includes(k)));
  } catch (e) {
    check('no exception', false, e.stack);
  }
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures ? 1 : 0);
})();
