#!/usr/bin/env node
// v4.15: writes the H.264 playback copy (playback/{uid}/{momentId}/{sha256}.mp4) for every stored clip whose picture
// browsers may not show (iPhone HEVC). The clips themselves are only read, never changed: they are the evidence.
// Needs ffmpeg on PATH (or FFMPEG=/path/to/ffmpeg) and Application Default Credentials for the project.
//   npm run build && node functions/scripts/backfill-playback.mjs --dry-run     # list what would be converted
//   node functions/scripts/backfill-playback.mjs                                # convert and upload
//   options: --project verified-99e74  --bucket <name>  --force (redo existing copies)  --only <momentId>
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);

const PROJECT = opt("--project", process.env.GCLOUD_PROJECT || "verified-99e74");
const BUCKET = opt("--bucket", `${PROJECT}.firebasestorage.app`);
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const DRY = flag("--dry-run");
const FORCE = flag("--force");
const ONLY = opt("--only", null);

const { initializeApp } = require("firebase-admin/app");
const { getStorage } = require("firebase-admin/storage");
const { needsPlaybackCopy, playbackPathOf, probeCodec, transcodeForPlayback } = require("../lib/playback.js"); // npm run build first

initializeApp({ projectId: PROJECT, storageBucket: BUCKET });
const bucket = getStorage().bucket();
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

const [files] = await bucket.getFiles({ prefix: "clips/" });
const clips = files.filter((f) => playbackPathOf(f.name) && (!ONLY || f.name.includes(`/${ONLY}/`)));
console.log(`${DRY ? "[dry run] " : ""}${clips.length} clips in gs://${BUCKET}/clips/`);

let made = 0;
let skipped = 0;
let failed = 0;
for (const f of clips) {
  const dst = playbackPathOf(f.name);
  const tmp = await mkdtemp(join(tmpdir(), "playback-"));
  try {
    if (!FORCE && (await bucket.file(dst).exists())[0]) {
      skipped++;
      continue;
    }
    const src = join(tmp, "clip");
    const out = join(tmp, "playback.mp4");
    await f.download({ destination: src });
    const codec = await probeCodec(FFMPEG, src);
    if (!needsPlaybackCopy(codec)) {
      skipped++;
      continue;
    }
    if (DRY) {
      console.log(`  would convert  ${codec}  ${mb(Number(f.metadata.size))}  ${f.name}`);
      made++;
      continue;
    }
    await transcodeForPlayback(FFMPEG, src, out, 30 * 60_000);
    await bucket.upload(out, {
      destination: dst,
      metadata: {
        contentType: "video/mp4",
        cacheControl: "private, max-age=31536000, immutable",
        metadata: { source: f.name, sourceCodec: codec ?? "unknown" },
      },
    });
    console.log(`  converted  ${codec}  ${mb(Number(f.metadata.size))} -> ${mb((await stat(out)).size)}  ${dst}`);
    made++;
  } catch (e) {
    failed++;
    console.error(`  FAILED  ${f.name}: ${String(e).slice(0, 300)}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
console.log(`${DRY ? "would convert" : "converted"} ${made} · already playable or done ${skipped} · failed ${failed}`);
process.exit(failed ? 1 : 0);
