// Ask Cloudinary for media sized for the screen instead of the original upload.
// Originals are often 0.5–8 MB photos and 30–80 MB videos; the free plan allows
// 25 GB of traffic a month, and users pay for mobile data too.
// URLs that aren't Cloudinary (or are malformed) are returned unchanged.

const IMAGE_UPLOAD = '/image/upload/';
const VIDEO_UPLOAD = '/video/upload/';

// Files on Cloudflare R2 (backend/src/services/storage.js) are stored pre-sized:
//   .../images/<uuid>.jpg  → .../images/<uuid>_w1080.webp and _w320.webp
//   .../videos/<uuid>.mp4  → .../videos/<uuid>_poster.webp
const R2_IMAGE = /(\/images\/[0-9a-f-]{36})\.jpg$/i;
const R2_VIDEO = /(\/videos\/[0-9a-f-]{36})\.[a-z0-9]+$/i;

function r2ImageVariant(url: string, width: number): string {
  return url.replace(R2_IMAGE, `$1_w${width <= IMAGE_WIDTH.thumb ? IMAGE_WIDTH.thumb : IMAGE_WIDTH.card}.webp`);
}

/** Standard widths (px) so each size is generated once and then cached by the CDN. */
export const IMAGE_WIDTH = {
  thumb: 320,   // list rows (96pt × 3x)
  card: 1080,   // carousel, ad card, article cover
} as const;

function isCloudinary(url?: string | null): url is string {
  return !!url && url.includes('res.cloudinary.com');
}

/** Resized, auto format (WebP/AVIF) and auto quality version of a Cloudinary image. */
export function cdnImage(url: string | undefined | null, width: number): string | undefined {
  if (!url) return undefined;
  if (R2_IMAGE.test(url)) return r2ImageVariant(url, width);
  if (!isCloudinary(url) || !url.includes(IMAGE_UPLOAD)) return url;
  return url.replace(IMAGE_UPLOAD, `${IMAGE_UPLOAD}f_auto,q_auto,c_limit,w_${width}/`);
}

/** A still frame (JPEG) of a Cloudinary video, to show instead of autoplaying it. */
export function videoPoster(url: string | undefined | null, width: number = IMAGE_WIDTH.card): string | undefined {
  if (url && R2_VIDEO.test(url)) return url.replace(R2_VIDEO, '$1_poster.webp');
  if (!isCloudinary(url) || !url.includes(VIDEO_UPLOAD)) return undefined;
  return url
    .replace(VIDEO_UPLOAD, `${VIDEO_UPLOAD}so_1,w_${width},c_limit,q_auto,f_jpg/`)
    .replace(/\.[a-zA-Z0-9]+$/, '.jpg');
}

/** Light 30 s preview (no audio, ~1–4 MB) the backend makes for R2 videos, used on the
 * home page instead of the full video. Undefined for non-R2 videos (no preview exists). */
export function videoPreview(url: string | undefined | null): string | undefined {
  return url && R2_VIDEO.test(url) ? url.replace(R2_VIDEO, '$1_preview.mp4') : undefined;
}

/** Rewrites Cloudinary and R2 <img> sources inside article HTML to the card width. */
export function optimizeHtmlImages(html: string): string {
  return html
    .replace(
      /(https:\/\/res\.cloudinary\.com\/[^"'\s)]*?\/image\/upload\/)(?!f_auto)/g,
      `$1f_auto,q_auto,c_limit,w_${IMAGE_WIDTH.card}/`
    )
    .replace(/(https:\/\/[^"'\s)]+\/images\/[0-9a-f-]{36})\.jpg(?=["'\s)])/gi, `$1_w${IMAGE_WIDTH.card}.webp`);
}
