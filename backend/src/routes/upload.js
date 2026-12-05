const express = require('express');
const multer = require('multer');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { v2: cloudinary } = require('cloudinary');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const authMiddleware = require('../middleware/auth');
const storage = require('../services/storage');

const router = express.Router();

const MAX_IMAGE_BYTES = (parseInt(process.env.MAX_FILE_SIZE_MB) || 10) * 1024 * 1024;
const MAX_VIDEO_BYTES = (parseInt(process.env.MAX_VIDEO_SIZE_MB) || 200) * 1024 * 1024;
const IMAGE_TYPES = /^image\/(jpeg|png|webp|gif|heic|heif)$/;
const VIDEO_EXT = /^\.(mp4|webm|ogg|mov|avi|m4v)$/i;

// MEDIA_STORAGE=r2 → Cloudflare R2 (services/storage.js). Anything else → Cloudinary,
// exactly as before, so this code can be deployed before the switch.
const useR2 = () => process.env.MEDIA_STORAGE === 'r2' && storage.isConfigured();

// ─── Cloudinary (current) ─────────────────────────────────────────────────────
// Cloudinary automatically picks up the CLOUDINARY_URL environment variable.
const cloudinaryImage = multer({
  storage: new CloudinaryStorage({
    cloudinary,
    params: {
      folder: 'ayam_knawyeh_images',
      allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
      // Lighter originals: max 1600px (never upscaled), automatic quality.
      transformation: [{ width: 1600, height: 1600, crop: 'limit', quality: 'auto' }],
    },
  }),
  limits: { fileSize: MAX_IMAGE_BYTES },
});

const cloudinaryVideo = multer({
  storage: new CloudinaryStorage({
    cloudinary,
    params: { folder: 'ayam_knawyeh_videos', resource_type: 'video', allowed_formats: ['mp4', 'webm', 'ogg', 'mov', 'avi'] },
  }),
  limits: { fileSize: MAX_VIDEO_BYTES },
  // The admin may also send a `poster` frame (used only with R2): skip it here.
  fileFilter: (req, file, cb) => cb(null, file.fieldname === 'video'),
}).fields([{ name: 'video', maxCount: 1 }, { name: 'poster', maxCount: 1 }]);

// ─── R2 ───────────────────────────────────────────────────────────────────────
// Images in memory (max 10 MB) for resizing; videos to a temp file, then streamed.
const r2Image = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (req, file, cb) => cb(IMAGE_TYPES.test(file.mimetype) ? null : new Error('نوع الصورة غير مدعوم'), IMAGE_TYPES.test(file.mimetype)),
});

const r2Video = multer({
  storage: multer.diskStorage({ destination: os.tmpdir() }),
  limits: { fileSize: MAX_VIDEO_BYTES },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'poster') return cb(null, IMAGE_TYPES.test(file.mimetype));
    const ok = VIDEO_EXT.test(path.extname(file.originalname || ''));
    cb(ok ? null : new Error('نوع الفيديو غير مدعوم'), ok);
  },
}).fields([{ name: 'video', maxCount: 1 }, { name: 'poster', maxCount: 1 }]);

// POST /api/upload — single image upload (admin)
router.post('/', authMiddleware, (req, res, next) => {
  if (!useR2()) {
    return cloudinaryImage.single('image')(req, res, (err) => {
      if (err) return next(err);
      if (!req.file) return res.status(400).json({ error: 'لم يتم اختيار ملف' });
      res.json({ imageUrl: req.file.path, filename: req.file.filename, type: 'image' });
    });
  }
  r2Image.single('image')(req, res, async (err) => {
    if (err) return next(err);
    if (!req.file) return res.status(400).json({ error: 'لم يتم اختيار ملف' });
    try {
      const imageUrl = await storage.saveImage(req.file.buffer);
      res.json({ imageUrl, filename: path.basename(imageUrl), type: 'image' });
    } catch (e) {
      console.error('R2 image upload failed:', e);
      res.status(500).json({ error: 'خطأ في رفع الصورة' });
    }
  });
});

// POST /api/upload/video — video upload (admin). With R2, the admin also sends
// `poster`: a still frame taken in the browser, shown instead of autoplaying.
router.post('/video', authMiddleware, (req, res, next) => {
  if (!useR2()) {
    return cloudinaryVideo(req, res, (err) => {
      if (err) return next(err);
      const file = req.files?.video?.[0];
      if (!file) return res.status(400).json({ error: 'لم يتم اختيار ملف فيديو' });
      res.json({ videoUrl: file.path, filename: file.filename, type: 'video' });
    });
  }
  r2Video(req, res, async (err) => {
    const video = req.files?.video?.[0];
    const poster = req.files?.poster?.[0];
    const cleanup = () => [video, poster].forEach((f) => f?.path && fs.unlink(f.path, () => {}));
    if (err) { cleanup(); return next(err); }
    if (!video) { cleanup(); return res.status(400).json({ error: 'لم يتم اختيار ملف فيديو' }); }
    try {
      const posterBuffer = poster ? await fs.promises.readFile(poster.path) : undefined;
      const videoUrl = await storage.saveVideo(video.path, {
        ext: path.extname(video.originalname).slice(1) || 'mp4',
        contentType: video.mimetype || 'video/mp4',
        posterBuffer,
      });
      res.json({ videoUrl, filename: path.basename(videoUrl), type: 'video' });
    } catch (e) {
      console.error('R2 video upload failed:', e);
      res.status(500).json({ error: 'خطأ في رفع الفيديو' });
    } finally {
      cleanup();
    }
  });
});

// Error handler for multer
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `خطأ في رفع الملف: ${err.message}` });
  }
  if (err) return res.status(400).json({ error: err.message });
  next();
});

module.exports = router;
