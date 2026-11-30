// v4.15 playback copies. A chained clip is evidence: its bytes are what the chain's SHA-256 commits to, so it is never
// changed. Some clips (iPhone HEVC .mov from builds before v4.14) cannot be shown by every browser, so the server
// writes a derived H.264/AAC MP4 beside it, at playback/{uid}/{momentId}/{sha256}.mp4, for players only. The seal, the
// video review and the ladder keep reading the original.
import { spawn } from "node:child_process";
import { parseClipPath } from "./video";

/** Video codecs every current browser decodes inside the container we store them in. */
const PLAYABLE = ["h264", "vp8", "vp9", "av1"];

/** Longest side of a playback copy, in pixels (the original keeps full resolution). */
export const PLAYBACK_MAX_SIDE = 1280;

export function playbackPath(uid: string, momentId: string, sha256: string): string {
  return `playback/${uid}/${momentId}/${sha256}.mp4`;
}

/** The playback path for a clip path (`clips/{uid}/{momentId}/{sha256}.{ext}`); null for anything else. */
export function playbackPathOf(clipName: string | undefined | null): string | null {
  const p = parseClipPath(clipName);
  return p ? playbackPath(p.uid, p.momentId, p.sha256) : null;
}

/** The first video stream's codec from ffmpeg's `-i` banner ("Stream #0:0...: Video: hevc (Main) ..."); null if none. */
export function videoCodecOf(ffmpegBanner: string): string | null {
  const m = /Stream #\d+:\d+[^\n]*?: Video: ([a-z0-9_]+)/i.exec(ffmpegBanner);
  return m ? m[1].toLowerCase() : null;
}

/** True when browsers may fail to show the picture, so a playback copy is worth making. Unknown codec: yes. */
export function needsPlaybackCopy(codec: string | null): boolean {
  return !codec || !PLAYABLE.includes(codec);
}

/**
 * ffmpeg arguments for the playback copy: H.264 (yuv420p) + AAC in MP4, moov atom first so it starts before it has
 * fully downloaded. ffmpeg applies the source's rotation matrix, so the copy's pixels are upright exactly as a browser
 * would show the original; time is never changed. The longest side is capped, never enlarged, and both sides are even.
 */
export function playbackArgs(src: string, dst: string): string[] {
  const s = PLAYBACK_MAX_SIDE;
  const scale = `scale='if(gt(iw,ih),min(${s},iw),-2)':'if(gt(iw,ih),-2,min(${s},ih))'`;
  return [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", src,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", scale,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", "-profile:v", "main",
    "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    "-movflags", "+faststart",
    dst,
  ];
}

function run(bin: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => {
      if (stderr.length < 20_000) stderr += String(d);
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

/** The codec of a local file's first video stream (ffmpeg -i prints the banner and exits non-zero without an output). */
export async function probeCodec(ffmpeg: string, src: string): Promise<string | null> {
  const { stderr } = await run(ffmpeg, ["-hide_banner", "-i", src], 60_000);
  return videoCodecOf(stderr);
}

/** Writes the playback copy of a local file. Throws with ffmpeg's message when it fails or runs out of time. */
export async function transcodeForPlayback(ffmpeg: string, src: string, dst: string, timeoutMs = 480_000): Promise<void> {
  const { code, stderr } = await run(ffmpeg, playbackArgs(src, dst), timeoutMs);
  if (code !== 0) throw new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`);
}
