import { describe, expect, it } from "vitest";
import { needsPlaybackCopy, playbackArgs, playbackPath, playbackPathOf, videoCodecOf } from "../src/playback";

const SHA = "a".repeat(64);

describe("v4.15 playback copies", () => {
  it("sits beside the clip under playback/, always .mp4", () => {
    expect(playbackPath("u1", "m1", SHA)).toBe(`playback/u1/m1/${SHA}.mp4`);
    expect(playbackPathOf(`clips/u1/m1/${SHA}.mov`)).toBe(`playback/u1/m1/${SHA}.mp4`);
    expect(playbackPathOf(`clips/u1/m1/${SHA}.webm`)).toBe(`playback/u1/m1/${SHA}.mp4`);
    expect(playbackPathOf(`playback/u1/m1/${SHA}.mp4`)).toBeNull(); // a copy never gets a copy
    expect(playbackPathOf("clips/u1/m1/clip.mov")).toBeNull();
  });
  it("reads the video codec from ffmpeg's banner", () => {
    const iphone = "  Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 1920x1080, 16 Mb/s\n  Stream #0:1: Audio: aac (LC)";
    expect(videoCodecOf(iphone)).toBe("hevc");
    expect(videoCodecOf("  Stream #0:0: Video: h264 (High) (avc1 / 0x31637661), yuv420p")).toBe("h264");
    expect(videoCodecOf("  Stream #0:0(eng): Video: vp8, yuv420p(tv), 720x1280")).toBe("vp8");
    expect(videoCodecOf("  Stream #0:0: Audio: aac (LC)")).toBeNull();
  });
  it("copies only what browsers may not show", () => {
    expect(needsPlaybackCopy("hevc")).toBe(true);
    expect(needsPlaybackCopy(null)).toBe(true);
    for (const c of ["h264", "vp8", "vp9", "av1"]) expect(needsPlaybackCopy(c)).toBe(false);
  });
  it("encodes H.264 + AAC, fast start, never changing time", () => {
    const a = playbackArgs("in.mov", "out.mp4");
    expect(a).toContain("libx264");
    expect(a).toContain("yuv420p");
    expect(a).toContain("+faststart");
    expect(a.join(" ")).not.toMatch(/setpts|atempo|-r /);
    expect(a[a.length - 1]).toBe("out.mp4");
  });
});
