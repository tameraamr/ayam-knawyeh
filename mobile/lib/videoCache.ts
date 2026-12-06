import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';

// Our own small cache for the home ad preview (~2 MB): the first launch streams it and
// saves a copy, later launches play the copy, so it no longer downloads every time.
// expo-video's built-in cache (useCaching) was tested and is NOT used: on iOS the second
// launch found an empty cache file and the video failed to play.
// Only the 30 s previews are cached: saving a full video (up to 200 MB) would download it
// twice the first time. Cap 200 MB (the largest video the admin accepts): beyond it the
// oldest copies are deleted, so it can never fill the phone.
export const VIDEO_CACHE_BYTES = 200 * 1024 * 1024;

const cacheDir = () => new Directory(Paths.cache, 'video-previews');
const fileFor = (uri: string) => new File(cacheDir(), uri.split('?')[0].split('/').pop() || 'video.mp4');
const downloading = new Set<string>();

/** The saved copy if there is one; otherwise the network URL, and a copy is saved for next time. */
export function cachedVideoUri(uri: string): string {
  if (Platform.OS === 'web') return uri;
  try {
    const file = fileFor(uri);
    if (file.exists && (file.size ?? 0) > 0) return file.uri;
    saveCopy(uri);
  } catch (e) {
    console.warn('Video cache unavailable', e);
  }
  return uri;
}

async function saveCopy(uri: string) {
  if (downloading.has(uri)) return;
  downloading.add(uri);
  const dir = cacheDir();
  const file = fileFor(uri);
  const part = new File(dir, `${file.name}.part`); // never play a half-downloaded file
  try {
    dir.create({ idempotent: true, intermediates: true });
    if (part.exists) part.delete();
    await File.downloadFileAsync(uri, part);
    if (file.exists) file.delete();
    part.move(file);
    trimCache(dir);
  } catch (e) {
    try { if (part.exists) part.delete(); } catch {}
    console.warn('Could not save video copy', uri, e);
  } finally {
    downloading.delete(uri);
  }
}

/** Deletes the oldest copies while the folder is over the cap. */
function trimCache(dir: Directory) {
  const files = dir.list().filter((f): f is File => f instanceof File && !f.name.endsWith('.part'));
  let total = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
  files.sort((a, b) => (a.modificationTime ?? 0) - (b.modificationTime ?? 0));
  for (const f of files) {
    if (total <= VIDEO_CACHE_BYTES) break;
    total -= f.size ?? 0;
    f.delete();
  }
}
