// End-to-end test of the upload routes in R2 mode: real HTTP multipart requests,
// real image processing, fake R2 client (nothing is sent to Cloudflare).
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { S3Client } = require('@aws-sdk/client-s3');

Object.assign(process.env, {
  MEDIA_STORAGE: 'r2', R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's',
  R2_BUCKET: 'media', MEDIA_PUBLIC_URL: 'https://media.example.com', JWT_SECRET: 'test-secret',
});

const storage = require(path.join(__dirname, '..', 'src/services/storage'));
const written = [];
const client = new S3Client({ region: 'auto', endpoint: 'https://acc.r2.cloudflarestorage.com', credentials: { accessKeyId: 'k', secretAccessKey: 's' } });
client.send = async (cmd) => { if (cmd.constructor.name === 'PutObjectCommand') written.push(cmd.input.Key); return {}; };
storage._setClient(client);

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

(async () => {
  const app = express();
  app.use('/api/upload', require(path.join(__dirname, '..', 'src/routes/upload')));
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/upload`;
  const auth = { Authorization: `Bearer ${jwt.sign({ id: 'x', role: 'superadmin' }, 'test-secret')}` };

  try {
    // Image
    const jpg = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#123456' } }).jpeg().toBuffer();
    let fd = new FormData();
    fd.append('image', new Blob([jpg], { type: 'image/jpeg' }), 'photo.jpg');
    let res = await fetch(base, { method: 'POST', headers: auth, body: fd });
    let data = await res.json();
    check('image upload → 200 with R2 URL', res.status === 200 && /^https:\/\/media\.example\.com\/images\/[0-9a-f-]{36}\.jpg$/.test(data.imageUrl), JSON.stringify(data));
    check('image stored in 3 sizes', written.filter((k) => k.startsWith('images/')).length === 3);

    // Video + poster
    written.length = 0;
    const poster = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#000' } }).jpeg().toBuffer();
    fd = new FormData();
    fd.append('video', new Blob([Buffer.alloc(32 * 1024, 1)], { type: 'video/mp4' }), 'clip.mp4');
    fd.append('poster', new Blob([poster], { type: 'image/jpeg' }), 'poster.jpg');
    res = await fetch(`${base}/video`, { method: 'POST', headers: auth, body: fd });
    data = await res.json();
    check('video upload → 200 with R2 URL', res.status === 200 && /\/videos\/[0-9a-f-]{36}\.mp4$/.test(data.videoUrl), JSON.stringify(data));
    check('video and poster stored', written.some((k) => /^videos\/.+\.mp4$/.test(k)) && written.some((k) => k.endsWith('_poster.webp')), written.join(', '));

    // Video without poster still works
    written.length = 0;
    fd = new FormData();
    fd.append('video', new Blob([Buffer.alloc(1024, 1)], { type: 'video/quicktime' }), 'clip.mov');
    res = await fetch(`${base}/video`, { method: 'POST', headers: auth, body: fd });
    check('video without poster → 200, .mov kept', res.status === 200 && written.some((k) => k.endsWith('.mov')) && !written.some((k) => k.includes('_poster')));

    // Rejections
    fd = new FormData();
    fd.append('image', new Blob(['hello'], { type: 'text/plain' }), 'a.txt');
    res = await fetch(base, { method: 'POST', headers: auth, body: fd });
    check('non-image rejected with 400', res.status === 400);
    fd = new FormData();
    fd.append('video', new Blob(['x'], { type: 'application/x-msdownload' }), 'evil.exe');
    res = await fetch(`${base}/video`, { method: 'POST', headers: auth, body: fd });
    check('non-video rejected with 400', res.status === 400);
    res = await fetch(base, { method: 'POST', body: new FormData() });
    check('upload without login → 401', res.status === 401);
  } catch (e) {
    check('no exception', false, e.stack);
  } finally {
    server.close();
    console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
    process.exit(failures ? 1 : 0);
  }
})();
