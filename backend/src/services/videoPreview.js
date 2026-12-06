// Short, light preview of a video for the home page: first 30 seconds, no audio,
// longest side 960px, H.264. Measured on the 2-minute pinned ad: 39.4 MB → 2.0 MB,
// about 1 second of encoding. The full video stays as uploaded for the ad page.
const { execFile } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

const PREVIEW_SECONDS = 30;

/** Writes the preview of `inputPath` to `outputPath`. Rejects if ffmpeg fails. */
function createPreview(inputPath, outputPath) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-t', String(PREVIEW_SECONDS), '-i', inputPath,
    '-an', // no audio: it autoplays muted anyway
    // Longest side max 960px, never upscaled, even dimensions for H.264
    '-vf', "scale='if(gt(iw,ih),min(960,iw),-2)':'if(gt(iw,ih),-2,min(960,ih))'",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', // playable while downloading
    outputPath,
  ];
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, args, { timeout: 5 * 60 * 1000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`ffmpeg failed: ${stderr || err.message}`));
      else resolve(outputPath);
    });
  });
}

module.exports = { createPreview, PREVIEW_SECONDS };
