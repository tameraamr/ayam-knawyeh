// Ask Cloudinary for media sized for the screen instead of the original upload.
// Originals are often 0.5–8 MB photos and 30–80 MB videos; the free plan allows
// 25 GB of traffic a month, and users pay for mobile data too.
// URLs that aren't Cloudinary (or are malformed) are returned unchanged.

const IMAGE_UPLOAD = '/image/upload/';
const VIDEO_UPLOAD = '/video/upload/';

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
  if (!isCloudinary(url) || !url.includes(IMAGE_UPLOAD)) return url;
  return url.replace(IMAGE_UPLOAD, `${IMAGE_UPLOAD}f_auto,q_auto,c_limit,w_${width}/`);
}

/** A still frame (JPEG) of a Cloudinary video, to show instead of autoplaying it. */
export function videoPoster(url: string | undefined | null, width: number = IMAGE_WIDTH.card): string | undefined {
  if (!isCloudinary(url) || !url.includes(VIDEO_UPLOAD)) return undefined;
  return url
    .replace(VIDEO_UPLOAD, `${VIDEO_UPLOAD}so_1,w_${width},c_limit,q_auto,f_jpg/`)
    .replace(/\.[a-zA-Z0-9]+$/, '.jpg');
}

/** Rewrites Cloudinary <img> sources inside article HTML to the card width. */
export function optimizeHtmlImages(html: string): string {
  return html.replace(
    /(https:\/\/res\.cloudinary\.com\/[^"'\s)]*?\/image\/upload\/)(?!f_auto)/g,
    `$1f_auto,q_auto,c_limit,w_${IMAGE_WIDTH.card}/`
  );
}
