import { PassThrough } from "node:stream";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { getWavHeader, convertPcmToWav, AudioMonitor, VolumeDetector } from "./audio.js";

// ---------------------------------------------------------------------------
// getWavHeader
// ---------------------------------------------------------------------------

describe("getWavHeader", () => {
  it("returns a 44-byte buffer", () => {
    const h = getWavHeader(0, 16000);
    expect(h.length).toBe(44);
  });

  it("starts with RIFF...WAVE magic", () => {
    const h = getWavHeader(100, 16000);
    expect(h.toString("ascii", 0, 4)).toBe("RIFF");
    expect(h.toString("ascii", 8, 12)).toBe("WAVE");
  });

  it("encodes file size correctly", () => {
    const audioLen = 1024;
    const h = getWavHeader(audioLen, 44100);
    expect(h.readUInt32LE(4)).toBe(36 + audioLen);
  });

  it("writes fmt chunk with PCM format", () => {
    const h = getWavHeader(0, 48000, 2, 16);
    expect(h.toString("ascii", 12, 16)).toBe("fmt ");
    expect(h.readUInt32LE(16)).toBe(16); // fmt chunk size
    expect(h.readUInt16LE(20)).toBe(1); // PCM
    expect(h.readUInt16LE(22)).toBe(2); // channels
    expect(h.readUInt32LE(24)).toBe(48000); // sample rate
    expect(h.readUInt32LE(28)).toBe(48000 * 2 * 2); // byte rate
    expect(h.readUInt16LE(32)).toBe(4); // block align
    expect(h.readUInt16LE(34)).toBe(16); // bits per sample
  });

  it("writes data sub-chunk header", () => {
    const h = getWavHeader(256, 16000);
    expect(h.toString("ascii", 36, 40)).toBe("data");
    expect(h.readUInt32LE(40)).toBe(256);
  });
});

// ---------------------------------------------------------------------------
// convertPcmToWav
// ---------------------------------------------------------------------------

describe("convertPcmToWav", () => {
  it("prepends a 44-byte WAV header to PCM data", () => {
    const pcm = Buffer.alloc(160);
    const wav = convertPcmToWav(pcm, 16000);
    expect(wav.length).toBe(44 + 160);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    // data chunk size matches PCM length
    expect(wav.readUInt32LE(40)).toBe(160);
  });

  it("uses 16000 as default sample rate", () => {
    const wav = convertPcmToWav(Buffer.alloc(0));
    expect(wav.readUInt32LE(24)).toBe(16000);
  });
});

// ---------------------------------------------------------------------------
// AudioMonitor
// ---------------------------------------------------------------------------

describe("AudioMonitor", () => {
  let stream: PassThrough;
  let onStart: ReturnType<typeof vi.fn>;
  let onData: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    stream = new PassThrough();
    onStart = vi.fn();
    onData = vi.fn();
  });

  it("buffers data chunks and flags on first data", () => {
    const monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    stream.emit("data", Buffer.alloc(100));
    expect(monitor.isFlagged()).toBe(true);
    expect(monitor.getBufferFromStart().length).toBe(100);
    monitor.stop();
  });

  it("enforces maxSize by dropping oldest buffers", () => {
    const monitor = new AudioMonitor(stream, 200, { onStart, onData });
    // Push 3 × 100-byte chunks — total 300 exceeds maxSize 200
    stream.emit("data", Buffer.alloc(100, 1));
    stream.emit("data", Buffer.alloc(100, 2));
    stream.emit("data", Buffer.alloc(100, 3));
    const buf = monitor.getBufferFromStart();
    expect(buf.length).toBeLessThanOrEqual(200);
    monitor.stop();
  });

  it("calls onData with buffer when stream ends", () => {
    const _monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    stream.emit("data", Buffer.alloc(50));
    stream.emit("end");
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData.mock.calls[0][0].length).toBe(50);
  });

  it("calls onData on speakingStopped", () => {
    const _monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    stream.emit("data", Buffer.alloc(80));
    stream.emit("speakingStopped");
    expect(onData).toHaveBeenCalledTimes(1);
  });

  it("calls onStart and resets on speakingStarted", () => {
    const monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    stream.emit("data", Buffer.alloc(80));
    expect(monitor.isFlagged()).toBe(true);
    stream.emit("speakingStarted");
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(monitor.isFlagged()).toBe(false);
    expect(monitor.getBufferFromStart().length).toBe(0);
    monitor.stop();
  });

  it("getBufferFromFlag returns data from flag index", () => {
    const monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    expect(monitor.getBufferFromFlag()).toBeNull();
    stream.emit("data", Buffer.alloc(30, 0xaa));
    const flagBuf = monitor.getBufferFromFlag();
    expect(flagBuf).not.toBeNull();
    expect(flagBuf!.length).toBe(30);
    monitor.stop();
  });

  it("reset clears buffers", () => {
    const monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    stream.emit("data", Buffer.alloc(50));
    monitor.reset();
    expect(monitor.isFlagged()).toBe(false);
    expect(monitor.getBufferFromStart().length).toBe(0);
    monitor.stop();
  });

  it("isEnded returns true after end event", () => {
    const monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    expect(monitor.isEnded()).toBe(false);
    stream.emit("end");
    expect(monitor.isEnded()).toBe(true);
    monitor.stop();
  });

  it("ignores speakingStopped/Started after ended", () => {
    const _monitor = new AudioMonitor(stream, 10000, { onStart, onData });
    stream.emit("data", Buffer.alloc(10));
    stream.emit("end");
    onData.mockClear();
    onStart.mockClear();
    stream.emit("speakingStopped");
    stream.emit("speakingStarted");
    expect(onData).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// VolumeDetector
// ---------------------------------------------------------------------------

describe("VolumeDetector", () => {
  it("returns false for silence", () => {
    const vd = new VolumeDetector();
    const silence = Buffer.alloc(320); // 160 zero samples
    expect(vd.push(silence)).toBe(false);
  });

  it("returns true when volume exceeds threshold", () => {
    const vd = new VolumeDetector(3, 0.05);
    // Create loud PCM: 160 samples at ~50% amplitude
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) {
      loud.writeInt16LE(16384, i * 2); // 16384/32768 = 0.5
    }
    // Fill the window
    vd.push(loud);
    vd.push(loud);
    vd.push(loud);
    expect(vd.push(loud)).toBe(true);
  });

  it("reset clears detection state", () => {
    const vd = new VolumeDetector(2, 0.05);
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) {
      loud.writeInt16LE(16384, i * 2);
    }
    vd.push(loud);
    vd.push(loud);
    vd.reset();
    // After reset the window is empty, avg will be low
    const silence = Buffer.alloc(320);
    expect(vd.push(silence)).toBe(false);
  });

  it("sliding window drops old samples", () => {
    const vd = new VolumeDetector(2, 0.3);
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) {
      loud.writeInt16LE(16384, i * 2);
    }
    const silence = Buffer.alloc(320);

    vd.push(loud);
    vd.push(loud);
    // Now push two silence frames to push loud ones out
    vd.push(silence);
    vd.push(silence);
    expect(vd.push(silence)).toBe(false);
  });
});
