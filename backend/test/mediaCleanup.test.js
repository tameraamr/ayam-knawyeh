// Tests for services/mediaCleanup.js on an in-memory MongoDB with a fake Cloudinary
// (records what would be deleted; nothing real is touched).
const { MongoMemoryServer } = require('mongodb-memory-server');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..');
const mongoose = require(path.join(BACKEND, 'node_modules/mongoose'));
const { v2: cloudinary } = require(path.join(BACKEND, 'node_modules/cloudinary'));
const { parseCloudinaryUrl, mediaOf, deleteUnusedMedia } = require(path.join(BACKEND, 'src/services/mediaCleanup'));
const Article = require(path.join(BACKEND, 'src/models/Article'));
const Ad = require(path.join(BACKEND, 'src/models/Ad'));

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const C = 'https://res.cloudinary.com/demo';
const IMG_A = `${C}/image/upload/v1/ayam_knawyeh_images/a1.jpg`;
const IMG_SHARED = `${C}/image/upload/v1/ayam_knawyeh_images/shared.png`;
const IMG_BODY = `${C}/image/upload/v2/ayam_knawyeh_images/body.webp`;
const VID = `${C}/video/upload/v3/ayam_knawyeh_videos/clip.mp4`;
const FOREIGN = `${C}/image/upload/v1/other_folder/x.jpg`;

(async () => {
  // Pure parsing
  check('parse image', JSON.stringify(parseCloudinaryUrl(IMG_A)) === JSON.stringify({ resourceType: 'image', publicId: 'ayam_knawyeh_images/a1' }));
  check('parse video', parseCloudinaryUrl(VID)?.resourceType === 'video' && parseCloudinaryUrl(VID)?.publicId === 'ayam_knawyeh_videos/clip');
  check('parse transformed url', parseCloudinaryUrl(`${C}/image/upload/f_auto,q_auto,w_320/v1/ayam_knawyeh_images/a1.jpg`)?.publicId === 'ayam_knawyeh_images/a1');
  check('ignore other folders', parseCloudinaryUrl(FOREIGN) === null);
  check('ignore non-cloudinary', parseCloudinaryUrl('https://example.com/a.jpg') === null && parseCloudinaryUrl(null) === null);
  check('mediaOf finds cover, video and HTML images',
    mediaOf({ imageUrl: IMG_A, videoUrl: VID, content: `<p>x</p><img src="${IMG_BODY}">` }).length === 3);

  // With a database
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('cleanup'));
  const destroyed = [];
  cloudinary.uploader.destroy = async (id, opts) => { destroyed.push(`${opts.resource_type}:${id}`); return { result: 'ok' }; };
  process.env.CLOUDINARY_URL = 'cloudinary://fake:fake@demo';

  try {
    const deleted = await Article.create({ title: 't', description: 'd', content: `<img src="${IMG_BODY}">`, imageUrl: IMG_A, videoUrl: VID });
    await Article.create({ title: 'other', description: 'd', content: '<p>x</p>', imageUrl: IMG_SHARED });
    await Ad.create({ title: 'ad', content: `<img src="${IMG_SHARED}">` });

    // Simulate the DELETE route: remove first, then clean up its media + a shared one
    await Article.deleteOne({ _id: deleted._id });
    await deleteUnusedMedia([...mediaOf(deleted), IMG_SHARED, FOREIGN]);

    check('deletes the unused cover image', destroyed.includes('image:ayam_knawyeh_images/a1'));
    check('deletes the unused video as video', destroyed.includes('video:ayam_knawyeh_videos/clip'));
    check('deletes the unused image inside the HTML', destroyed.includes('image:ayam_knawyeh_images/body'));
    check('keeps an image still used by another article/ad', !destroyed.some((d) => d.includes('shared')));
    check('never touches files outside the app folders', !destroyed.some((d) => d.includes('other_folder')));

    delete process.env.CLOUDINARY_URL;
    destroyed.length = 0;
    await deleteUnusedMedia([IMG_A]);
    check('does nothing when Cloudinary is not configured', destroyed.length === 0);
  } catch (e) {
    check('no exception', false, e.stack);
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
    console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
    process.exit(failures ? 1 : 0);
  }
})();
