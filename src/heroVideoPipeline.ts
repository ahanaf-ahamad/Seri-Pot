import { ASSETS, HERO_SPLIT, COLORS, clamp, isMobilePortrait } from './constants';

/**
 * Hero video progressive WebCodecs MP4 demux + parallel JPEG frame cache + 25fps fallback.
 */

const WORKER_SCRIPT = `
'use strict';

// Nested encoder worker script: converts ImageBitmap -> 1440x810 JPEG Blob via OffscreenCanvas
const ENCODER_CODE = \`
  let canvas = null;
  let ctx = null;
  self.onmessage = async (e) => {
    const { clip, index, bmp } = e.data;
    try {
      if (!canvas) {
        canvas = new OffscreenCanvas(1440, 810);
        ctx = canvas.getContext('2d', { willReadFrequently: true });
      }
      ctx.drawImage(bmp, 0, 0, 1440, 810);
      bmp.close();
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
      self.postMessage({ clip, index, blob });
    } catch (err) {
      try { bmp.close(); } catch (_) {}
      self.postMessage({ clip, index, error: String(err) });
    }
  };
\`;

const encoderUrl = URL.createObjectURL(new Blob([ENCODER_CODE], { type: 'application/javascript' }));
const encoders = [new Worker(encoderUrl), new Worker(encoderUrl), new Worker(encoderUrl)];
let rr = 0;

for (const enc of encoders) {
  enc.onmessage = (e) => {
    const { clip, index, blob, error } = e.data;
    if (blob) {
      self.postMessage({ type: 'frame', clip, index, blob });
    } else if (error) {
      // ignore individual encode errors
    }
  };
}

// Minimal ISO-BMFF (MP4) parser
function u32(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}
function i32(buf, off) {
  return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
}
function u64(buf, off) {
  return u32(buf, off) * 4294967296 + u32(buf, off + 4);
}
function tag(buf, off) {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}
function hex2(n) {
  return n.toString(16).padStart(2, '0').toUpperCase();
}

function iterBoxes(buf, start, end, fn) {
  let off = start;
  while (off + 8 <= end) {
    let size = u32(buf, off);
    const type = tag(buf, off + 4);
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = u64(buf, off + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdr || off + size > end) break;
    fn(type, off + hdr, off + size, off, size);
    off += size;
  }
}

function findBoxRecursive(buf, start, end, target) {
  let found = null;
  iterBoxes(buf, start, end, (type, bodyStart, bodyEnd, boxStart, boxSize) => {
    if (found) return;
    if (type === target) {
      found = { bodyStart, bodyEnd, boxStart, boxSize };
      return;
    }
    if (type === 'moov' || type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl') {
      found = findBoxRecursive(buf, bodyStart, bodyEnd, target);
    }
  });
  return found;
}

function parseVideoTrackFromMoov(moovBuf) {
  const moovBox = findBoxRecursive(moovBuf, 0, moovBuf.length, 'moov');
  if (!moovBox) throw new Error('No moov box found');

  let videoInfo = null;
  iterBoxes(moovBuf, moovBox.bodyStart, moovBox.bodyEnd, (type, tStart, tEnd) => {
    if (type !== 'trak' || videoInfo) return;
    const hdlr = findBoxRecursive(moovBuf, tStart, tEnd, 'hdlr');
    if (!hdlr) return;
    const hdlrType = tag(moovBuf, hdlr.bodyStart + 8);
    if (hdlrType !== 'vide') return;

    const mdhd = findBoxRecursive(moovBuf, tStart, tEnd, 'mdhd');
    let timescale = 60000;
    if (mdhd) {
      const ver = moovBuf[mdhd.bodyStart];
      timescale = ver === 1 ? u32(moovBuf, mdhd.bodyStart + 20) : u32(moovBuf, mdhd.bodyStart + 12);
    }

    const stsd = findBoxRecursive(moovBuf, tStart, tEnd, 'stsd');
    if (!stsd) return;
    let codec = '';
    let description = null;
    let codedWidth = 1920;
    let codedHeight = 1080;

    // stsd body: 4 bytes version/flags + 4 bytes entryCount
    iterBoxes(moovBuf, stsd.bodyStart + 8, stsd.bodyEnd, (sType, sStart, sEnd) => {
      if (codec) return;
      if (sType === 'avc1' || sType === 'avc3' || sType === 'hvc1' || sType === 'hev1') {
        codedWidth = (moovBuf[sStart + 24] << 8) | moovBuf[sStart + 25];
        codedHeight = (moovBuf[sStart + 26] << 8) | moovBuf[sStart + 27];
        // Sample entry has 78 bytes before child boxes
        iterBoxes(moovBuf, sStart + 78, sEnd, (cType, cStart, cEnd) => {
          if (cType === 'avcC') {
            description = moovBuf.slice(cStart, cEnd);
            const prof = hex2(description[1]);
            const compat = hex2(description[2]);
            const level = hex2(description[3]);
            codec = 'avc1.' + prof + compat + level;
          } else if (cType === 'hvcC') {
            description = moovBuf.slice(cStart, cEnd);
            const profileIdc = description[1] & 0x1f;
            codec = sType + '.' + profileIdc + '.6.L93.B0';
          }
        });
      }
    });

    if (!codec || !description) throw new Error('Unsupported video codec in stsd');

    // stsz
    const stsz = findBoxRecursive(moovBuf, tStart, tEnd, 'stsz');
    if (!stsz) throw new Error('Missing stsz');
    const fixedSize = u32(moovBuf, stsz.bodyStart + 4);
    const sampleCount = u32(moovBuf, stsz.bodyStart + 8);
    const sizes = new Uint32Array(sampleCount);
    if (fixedSize !== 0) {
      sizes.fill(fixedSize);
    } else {
      for (let i = 0; i < sampleCount; i++) {
        sizes[i] = u32(moovBuf, stsz.bodyStart + 12 + i * 4);
      }
    }

    // stco or co64
    const stco = findBoxRecursive(moovBuf, tStart, tEnd, 'stco');
    const co64 = findBoxRecursive(moovBuf, tStart, tEnd, 'co64');
    let chunkOffsets = [];
    if (stco) {
      const n = u32(moovBuf, stco.bodyStart + 4);
      chunkOffsets = new Array(n);
      for (let i = 0; i < n; i++) chunkOffsets[i] = u32(moovBuf, stco.bodyStart + 8 + i * 4);
    } else if (co64) {
      const n = u32(moovBuf, co64.bodyStart + 4);
      chunkOffsets = new Array(n);
      for (let i = 0; i < n; i++) chunkOffsets[i] = u64(moovBuf, co64.bodyStart + 8 + i * 8);
    } else {
      throw new Error('Missing stco/co64');
    }

    // stsc
    const stsc = findBoxRecursive(moovBuf, tStart, tEnd, 'stsc');
    if (!stsc) throw new Error('Missing stsc');
    const stscCount = u32(moovBuf, stsc.bodyStart + 4);
    const stscEntries = new Array(stscCount);
    for (let i = 0; i < stscCount; i++) {
      const base = stsc.bodyStart + 8 + i * 12;
      stscEntries[i] = {
        firstChunk: u32(moovBuf, base),
        samplesPerChunk: u32(moovBuf, base + 4),
      };
    }

    // stss (sync samples)
    const stss = findBoxRecursive(moovBuf, tStart, tEnd, 'stss');
    let syncSet = null;
    if (stss) {
      const n = u32(moovBuf, stss.bodyStart + 4);
      syncSet = new Uint8Array(sampleCount);
      for (let i = 0; i < n; i++) {
        const idx = u32(moovBuf, stss.bodyStart + 8 + i * 4) - 1;
        if (idx >= 0 && idx < sampleCount) syncSet[idx] = 1;
      }
    }

    // stts (decode timestamps)
    const stts = findBoxRecursive(moovBuf, tStart, tEnd, 'stts');
    const dtsArr = new Float64Array(sampleCount);
    const durArr = new Float64Array(sampleCount);
    if (stts) {
      const n = u32(moovBuf, stts.bodyStart + 4);
      let si = 0;
      let curDts = 0;
      for (let i = 0; i < n && si < sampleCount; i++) {
        const cnt = u32(moovBuf, stts.bodyStart + 8 + i * 8);
        const delta = u32(moovBuf, stts.bodyStart + 12 + i * 8);
        for (let k = 0; k < cnt && si < sampleCount; k++) {
          dtsArr[si] = (curDts / timescale) * 1e6;
          durArr[si] = (delta / timescale) * 1e6;
          curDts += delta;
          si++;
        }
      }
    }

    // ctts (composition time offset -> PTS)
    const ctts = findBoxRecursive(moovBuf, tStart, tEnd, 'ctts');
    const ptsArr = new Float64Array(sampleCount);
    ptsArr.set(dtsArr);
    if (ctts) {
      const ver = moovBuf[ctts.bodyStart];
      const n = u32(moovBuf, ctts.bodyStart + 4);
      let si = 0;
      for (let i = 0; i < n && si < sampleCount; i++) {
        const cnt = u32(moovBuf, ctts.bodyStart + 8 + i * 8);
        const offset = ver === 0 ? u32(moovBuf, ctts.bodyStart + 12 + i * 8) : i32(moovBuf, ctts.bodyStart + 12 + i * 8);
        const offUs = (offset / timescale) * 1e6;
        for (let k = 0; k < cnt && si < sampleCount; k++) {
          ptsArr[si] = dtsArr[si] + offUs;
          si++;
        }
      }
    }

    // Map samples to file byte offsets
    const samples = new Array(sampleCount);
    let sampleIdx = 0;
    for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
      const chunkNum = c + 1;
      let spc = stscEntries[0].samplesPerChunk;
      for (let e = stscEntries.length - 1; e >= 0; e--) {
        if (chunkNum >= stscEntries[e].firstChunk) {
          spc = stscEntries[e].samplesPerChunk;
          break;
        }
      }
      let off = chunkOffsets[c];
      for (let s = 0; s < spc && sampleIdx < sampleCount; s++) {
        const sz = sizes[sampleIdx];
        samples[sampleIdx] = {
          index: sampleIdx,
          offset: off,
          size: sz,
          key: syncSet ? syncSet[sampleIdx] === 1 : true,
          pts: Math.round(ptsArr[sampleIdx]),
          dur: Math.round(durArr[sampleIdx] || 16667),
        };
        off += sz;
        sampleIdx++;
      }
    }

    // Compute presentation-order index per PTS so B-frames store at exact display index
    const sortedByPts = samples.map((s, idx) => ({ idx, pts: s.pts })).sort((a, b) => a.pts - b.pts);
    const ptsToDisplayIndex = new Map();
    for (let i = 0; i < sortedByPts.length; i++) {
      ptsToDisplayIndex.set(samples[sortedByPts[i].idx].pts + '_' + sortedByPts[i].idx, i);
    }

    videoInfo = {
      codec,
      description,
      codedWidth,
      codedHeight,
      samples,
      sortedPts: sortedByPts.map((x) => samples[x.idx].pts),
    };
  });

  if (!videoInfo) throw new Error('No video track found');
  return videoInfo;
}

async function fetchRange(url, start, end) {
  const res = await fetch(url, {
    headers: { Range: 'bytes=' + start + '-' + end },
  });
  if (!res.ok) throw new Error('Range fetch failed: ' + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function findMoovBuffer(url, totalLen) {
  const tailSize = Math.min(totalLen, 262144);
  const tailStart = totalLen - tailSize;
  const tail = await fetchRange(url, tailStart, totalLen - 1);

  // Search for 'moov' signature
  for (let i = 0; i <= tail.length - 8; i++) {
    if (tail[i + 4] === 0x6d && tail[i + 5] === 0x6f && tail[i + 6] === 0x6f && tail[i + 7] === 0x76) {
      const size = u32(tail, i);
      if (size >= 8 && i + size <= tail.length) {
        return tail.slice(i, i + size);
      }
      if (size >= 8 && tailStart + i + size <= totalLen) {
        return await fetchRange(url, tailStart + i, tailStart + i + size - 1);
      }
    }
  }

  // Fallback: check last 1MB in case moov exceeds 256KB
  if (totalLen > 262144) {
    const bigTailSize = Math.min(totalLen, 1048576);
    const bigTailStart = totalLen - bigTailSize;
    const bigTail = await fetchRange(url, bigTailStart, totalLen - 1);
    for (let i = 0; i <= bigTail.length - 8; i++) {
      if (bigTail[i + 4] === 0x6d && bigTail[i + 5] === 0x6f && bigTail[i + 6] === 0x6f && bigTail[i + 7] === 0x76) {
        const size = u32(bigTail, i);
        if (size >= 8 && i + size <= bigTail.length) {
          return bigTail.slice(i, i + size);
        }
      }
    }
  }

  // Fallback: check head 256KB
  const head = await fetchRange(url, 0, Math.min(totalLen - 1, 262143));
  for (let i = 0; i <= head.length - 8; i++) {
    if (head[i + 4] === 0x6d && head[i + 5] === 0x6f && head[i + 6] === 0x6f && head[i + 7] === 0x76) {
      const size = u32(head, i);
      if (size >= 8 && i + size <= head.length) {
        return head.slice(i, i + size);
      }
      if (size >= 8 && i + size <= totalLen) {
        return await fetchRange(url, i, i + size - 1);
      }
    }
  }

  throw new Error('Could not locate moov atom');
}

async function processClip(clipId, url) {
  if (typeof VideoDecoder === 'undefined') {
    throw new Error('VideoDecoder unavailable');
  }

  const headRes = await fetch(url, { method: 'HEAD' });
  if (!headRes.ok) throw new Error('HEAD failed: ' + headRes.status);
  const lenHeader = headRes.headers.get('content-length');
  const totalLen = lenHeader ? parseInt(lenHeader, 10) : 0;
  if (!totalLen) throw new Error('Missing Content-Length');

  const moovBuf = await findMoovBuffer(url, totalLen);
  const info = parseVideoTrackFromMoov(moovBuf);

  const support = await VideoDecoder.isConfigSupported({
    codec: info.codec,
    description: info.description,
    codedWidth: info.codedWidth,
    codedHeight: info.codedHeight,
  });
  if (!support.supported) {
    throw new Error('Unsupported WebCodecs config: ' + info.codec);
  }

  const samples = info.samples;
  self.postMessage({ type: 'meta', clip: clipId, count: samples.length });

  // Build PTS -> display index lookup (handles B-frames cleanly)
  const sortedPts = info.sortedPts;
  let ptsSearchCursor = 0;
  function matchDisplayIndex(pts) {
    // Fast path near cursor
    for (let i = Math.max(0, ptsSearchCursor - 4); i < Math.min(sortedPts.length, ptsSearchCursor + 8); i++) {
      if (Math.abs(sortedPts[i] - pts) <= 500) {
        ptsSearchCursor = i + 1;
        return i;
      }
    }
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < sortedPts.length; i++) {
      const d = Math.abs(sortedPts[i] - pts);
      if (d < bestDiff) {
        bestDiff = d;
        best = i;
      }
    }
    ptsSearchCursor = best + 1;
    return best;
  }

  let minOff = Infinity;
  let maxEnd = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].offset < minOff) minOff = samples[i].offset;
    const end = samples[i].offset + samples[i].size;
    if (end > maxEnd) maxEnd = end;
  }

  let inFlight = 0;
  let outputResolve = null;
  let decodeError = null;

  const decoder = new VideoDecoder({
    output: async (frame) => {
      const ts = frame.timestamp;
      try {
        const bmp = await createImageBitmap(frame, {
          resizeWidth: 1440,
          resizeHeight: 810,
          resizeQuality: 'high',
        });
        frame.close();
        inFlight--;
        if (outputResolve) {
          const r = outputResolve;
          outputResolve = null;
          r();
        }
        const displayIdx = matchDisplayIndex(ts);
        const enc = encoders[rr % 3];
        rr++;
        enc.postMessage({ clip: clipId, index: displayIdx, bmp }, [bmp]);
      } catch (err) {
        try { frame.close(); } catch (_) {}
        inFlight--;
        if (outputResolve) {
          const r = outputResolve;
          outputResolve = null;
          r();
        }
      }
    },
    error: (err) => {
      decodeError = err;
      if (outputResolve) {
        const r = outputResolve;
        outputResolve = null;
        r();
      }
    },
  });

  decoder.configure({
    codec: info.codec,
    description: info.description,
    codedWidth: info.codedWidth,
    codedHeight: info.codedHeight,
    optimizeForLatency: false,
  });

  const bodyRes = await fetch(url, {
    headers: { Range: 'bytes=' + minOff + '-' + (maxEnd - 1) },
  });
  if (!bodyRes.ok || !bodyRes.body) throw new Error('Body fetch failed: ' + bodyRes.status);

  const isPartial = bodyRes.status === 206;
  let streamCursor = isPartial ? minOff : 0;

  // Ring/growable byte accumulator
  let acc = new Uint8Array(0);
  let accStart = streamCursor;
  let nextSampleIdx = 0;

  const reader = bodyRes.body.getReader();

  while (nextSampleIdx < samples.length) {
    if (decodeError) throw decodeError;

    const { done, value } = await reader.read();
    if (value && value.length) {
      const consumed = samples[nextSampleIdx] ? Math.max(0, samples[nextSampleIdx].offset - accStart) : 0;
      const keepLen = acc.length - consumed;
      const merged = new Uint8Array(Math.max(0, keepLen) + value.length);
      if (keepLen > 0) merged.set(acc.subarray(consumed), 0);
      merged.set(value, Math.max(0, keepLen));
      acc = merged;
      accStart += consumed;
    }

    while (nextSampleIdx < samples.length) {
      if (decodeError) throw decodeError;
      const s = samples[nextSampleIdx];
      const relStart = s.offset - accStart;
      if (relStart < 0) {
        // Already passed (shouldn't happen)
        nextSampleIdx++;
        continue;
      }
      if (relStart + s.size > acc.length) break;

      while (inFlight >= 12 || decoder.decodeQueueSize >= 12) {
        await new Promise((res) => {
          outputResolve = res;
          setTimeout(res, 15);
        });
        if (decodeError) throw decodeError;
      }

      const chunkBytes = acc.subarray(relStart, relStart + s.size);
      const chunk = new EncodedVideoChunk({
        type: s.key ? 'key' : 'delta',
        timestamp: s.pts,
        duration: s.dur,
        data: chunkBytes,
      });
      inFlight++;
      decoder.decode(chunk);
      nextSampleIdx++;
    }

    if (done) break;
  }

  await decoder.flush();
  decoder.close();
  self.postMessage({ type: 'done', clip: clipId });
}

self.onmessage = async (e) => {
  const { clipAUrl, clipBUrl } = e.data;
  try {
    await processClip('A', clipAUrl);
    await processClip('B', clipBUrl);
    self.postMessage({ type: 'allDone' });
  } catch (err) {
    self.postMessage({ type: 'fallback', reason: String(err) });
  }
};
`;

export class HeroVideoPipeline {
  private framesA: (Blob | null)[] = new Array(310).fill(null);
  private framesB: (Blob | null)[] = new Array(310).fill(null);
  private countA = 310;
  private countB = 310;

  // Map from globalFrameIdx -> ImageBitmap
  private bitmaps = new Map<number, ImageBitmap>();
  private decoding = new Set<number>();
  private maxConcurrentDecodes = 10;
  private maxCachedBitmaps = 40;

  private worker: Worker | null = null;
  private lastDrawnGlobalIdx = -1;
  private lastFitKey = '';
  private hasDrawnAnyFrame = false;
  private destroyed = false;
  private onFirstFrame?: () => void;
  private onCacheProgress?: () => void;

  constructor(opts: { onFirstFrame?: () => void; onCacheProgress?: () => void }) {
    this.onFirstFrame = opts.onFirstFrame;
    this.onCacheProgress = opts.onCacheProgress;
  }

  start(): void {
    try {
      const url = URL.createObjectURL(new Blob([WORKER_SCRIPT], { type: 'application/javascript' }));
      this.worker = new Worker(url);
      this.worker.onmessage = (e) => {
        if (this.destroyed) return;
        const msg = e.data;
        if (msg.type === 'meta') {
          if (msg.clip === 'A') {
            this.countA = msg.count;
            if (this.framesA.length !== msg.count) {
              const next = new Array<Blob | null>(msg.count).fill(null);
              for (let i = 0; i < Math.min(this.framesA.length, msg.count); i++) next[i] = this.framesA[i];
              this.framesA = next;
            }
          } else {
            this.countB = msg.count;
            if (this.framesB.length !== msg.count) {
              const next = new Array<Blob | null>(msg.count).fill(null);
              for (let i = 0; i < Math.min(this.framesB.length, msg.count); i++) next[i] = this.framesB[i];
              this.framesB = next;
            }
          }
        } else if (msg.type === 'frame') {
          if (msg.clip === 'A') {
            this.framesA[msg.index] = msg.blob;
          } else {
            this.framesB[msg.index] = msg.blob;
          }
          this.onCacheProgress?.();
        } else if (msg.type === 'fallback') {
          this.runFallback25fps();
        }
      };
      this.worker.onerror = () => {
        if (!this.destroyed) this.runFallback25fps();
      };
      this.worker.postMessage({ clipAUrl: ASSETS.clipA60, clipBUrl: ASSETS.clipB60 });
    } catch {
      this.runFallback25fps();
    }
  }

  private async runFallback25fps(): Promise<void> {
    if (this.destroyed) return;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.countA = 130;
    this.countB = 130;
    this.framesA = new Array(130).fill(null);
    this.framesB = new Array(130).fill(null);

    await this.captureVideo25fps('A', ASSETS.clipA25, 130);
    if (!this.destroyed) {
      await this.captureVideo25fps('B', ASSETS.clipB25, 130);
    }
  }

  private async captureVideo25fps(clip: 'A' | 'B', src: string, expectedCount: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const video = document.createElement('video');
      video.crossOrigin = 'anonymous';
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = src;

      const off = document.createElement('canvas');
      off.width = 1440;
      off.height = 810;
      const octx = off.getContext('2d', { willReadFrequently: true });
      if (!octx) {
        resolve();
        return;
      }

      const targetArr = clip === 'A' ? this.framesA : this.framesB;
      let actualCount = expectedCount;

      const storeFrame = (idx: number): Promise<void> => {
        return new Promise((res) => {
          octx.drawImage(video, 0, 0, 1440, 810);
          off.toBlob(
            (blob) => {
              if (blob && idx >= 0 && idx < targetArr.length && !targetArr[idx]) {
                targetArr[idx] = blob;
                this.onCacheProgress?.();
              }
              res();
            },
            'image/jpeg',
            0.85,
          );
        });
      };

      video.onloadedmetadata = async () => {
        const dur = video.duration || 5.2;
        actualCount = Math.max(1, Math.round(dur * 25));
        if (clip === 'A') this.countA = actualCount;
        else this.countB = actualCount;
        targetArr.length = actualCount;
        targetArr.fill(null);

        video.playbackRate = 2.0;

        const hasRVFC = 'requestVideoFrameCallback' in video;
        if (hasRVFC) {
          const onFrame = (_now: number, meta: VideoFrameCallbackMetadata) => {
            if (this.destroyed) return;
            const idx = clamp(Math.round((meta.mediaTime / dur) * (actualCount - 1)), 0, actualCount - 1);
            void storeFrame(idx);
            if (!video.ended && !video.paused) {
              video.requestVideoFrameCallback(onFrame);
            }
          };
          video.requestVideoFrameCallback(onFrame);
        }

        video.onended = async () => {
          // Fill any gaps by seeking
          for (let i = 0; i < actualCount; i++) {
            if (this.destroyed) break;
            if (!targetArr[i]) {
              video.currentTime = (i / (actualCount - 1)) * dur;
              await new Promise<void>((r) => {
                const h = () => {
                  video.removeEventListener('seeked', h);
                  r();
                };
                video.addEventListener('seeked', h);
              });
              await storeFrame(i);
            }
          }
          video.src = '';
          resolve();
        };

        try {
          await video.play();
        } catch {
          // Fallback to manual seek capture if autoplay blocked
          for (let i = 0; i < actualCount; i++) {
            if (this.destroyed) break;
            video.currentTime = (i / (actualCount - 1)) * dur;
            await new Promise<void>((r) => {
              const h = () => {
                video.removeEventListener('seeked', h);
                r();
              };
              video.addEventListener('seeked', h);
            });
            await storeFrame(i);
          }
          video.src = '';
          resolve();
        }
      };

      video.onerror = () => resolve();
    });
  }

  private pToGlobalIndex(p: number): number {
    const cp = clamp(p, 0, 1);
    if (cp < HERO_SPLIT) {
      const local = cp / HERO_SPLIT;
      return clamp(Math.round(local * (this.countA - 1)), 0, this.countA - 1);
    }
    const local = (cp - HERO_SPLIT) / (1 - HERO_SPLIT);
    return this.countA + clamp(Math.round(local * (this.countB - 1)), 0, this.countB - 1);
  }

  private getBlob(globalIdx: number): Blob | null {
    if (globalIdx < this.countA) return this.framesA[globalIdx] ?? null;
    return this.framesB[globalIdx - this.countA] ?? null;
  }

  private scheduleDecodes(currIdx: number, targetIdx: number): void {
    const total = this.countA + this.countB;
    const minIdx = clamp(Math.min(currIdx, targetIdx) - 2, 0, total - 1);
    const maxIdx = clamp(Math.max(currIdx, targetIdx) + 28, 0, total - 1);

    // Build prioritized list: currIdx first, then towards target, then ahead up to 28, then 2 behind
    const candidates: number[] = [];
    const dir = targetIdx >= currIdx ? 1 : -1;
    const span = Math.abs(targetIdx - currIdx);
    for (let s = 0; s <= span; s++) {
      candidates.push(currIdx + s * dir);
    }
    for (let ahead = 1; ahead <= 28; ahead++) {
      const idx = clamp(currIdx + ahead * dir, minIdx, maxIdx);
      candidates.push(idx);
    }
    for (let behind = 1; behind <= 2; behind++) {
      const idx = clamp(currIdx - behind * dir, 0, total - 1);
      candidates.push(idx);
    }

    const seen = new Set<number>();
    for (const idx of candidates) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      if (this.decoding.size >= this.maxConcurrentDecodes) break;
      if (this.bitmaps.has(idx) || this.decoding.has(idx)) continue;
      const blob = this.getBlob(idx);
      if (!blob) continue;

      this.decoding.add(idx);
      createImageBitmap(blob)
        .then((bmp) => {
          if (this.destroyed) {
            bmp.close();
            return;
          }
          this.decoding.delete(idx);
          this.bitmaps.set(idx, bmp);
          this.evictFarBitmaps(currIdx);
        })
        .catch(() => {
          this.decoding.delete(idx);
        });
    }
  }

  private evictFarBitmaps(centerIdx: number): void {
    if (this.bitmaps.size <= this.maxCachedBitmaps) return;
    const entries = Array.from(this.bitmaps.keys()).sort(
      (a, b) => Math.abs(b - centerIdx) - Math.abs(a - centerIdx),
    );
    while (this.bitmaps.size > this.maxCachedBitmaps && entries.length > 0) {
      const farIdx = entries.shift()!;
      const bmp = this.bitmaps.get(farIdx);
      if (bmp) {
        bmp.close();
        this.bitmaps.delete(farIdx);
      }
    }
  }

  private findClosestCachedBitmap(neededIdx: number): { idx: number; bmp: ImageBitmap } | null {
    const exact = this.bitmaps.get(neededIdx);
    if (exact) return { idx: neededIdx, bmp: exact };

    let bestIdx = -1;
    let bestDist = Infinity;
    for (const key of this.bitmaps.keys()) {
      // Never cross clip A/B boundary when looking for nearest cached frame
      const sameClip =
        (neededIdx < this.countA && key < this.countA) ||
        (neededIdx >= this.countA && key >= this.countA);
      const dist = Math.abs(key - neededIdx) + (sameClip ? 0 : 10000);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = key;
      }
    }
    if (bestIdx >= 0) {
      return { idx: bestIdx, bmp: this.bitmaps.get(bestIdx)! };
    }
    return null;
  }

  /**
   * Computes fitted frame rectangle in viewport px.
   * Shared with the 3D Hero jar pose so the 3D jar aligns pixel-perfectly over clip B's last frame!
   */
  static computeFrameRect(vw: number, vh: number): {
    dx: number;
    dy: number;
    dw: number;
    dh: number;
    mobile: boolean;
  } {
    const mobile = isMobilePortrait(vw, vh);
    const s = mobile
      ? Math.min(1.9 * vw, 1.15 * vh) / 1920
      : Math.max(vw / 1920, vh / 1080);
    const dw = 1920 * s;
    const dh = 1080 * s;
    const dx = (vw - dw) / 2;
    const dy = mobile ? 0.46 * vh - dh / 2 : (vh - dh) / 2;
    return { dx, dy, dw, dh, mobile };
  }

  updateAndDraw(
    canvas: HTMLCanvasElement,
    heroP: number,
    heroTarget: number,
    T: number,
    vw: number,
    vh: number,
  ): void {
    const effectiveP = T > 0 ? 1 : heroP;
    const effectiveTarget = T > 0 ? 1 : heroTarget;
    const neededIdx = this.pToGlobalIndex(effectiveP);
    const targetIdx = this.pToGlobalIndex(effectiveTarget);

    this.scheduleDecodes(neededIdx, targetIdx);

    const closest = this.findClosestCachedBitmap(neededIdx);
    if (!closest) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(vw * dpr);
    const ph = Math.round(vh * dpr);
    const fitKey = `${pw}x${ph}`;

    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    if (closest.idx === this.lastDrawnGlobalIdx && fitKey === this.lastFitKey) {
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { dx, dy, dw, dh, mobile } = HeroVideoPipeline.computeFrameRect(vw, vh);
    ctx.save();
    ctx.scale(dpr, dpr);

    if (mobile) {
      ctx.fillStyle = COLORS.hero;
      ctx.fillRect(0, 0, vw, vh);
    }

    ctx.drawImage(closest.bmp, dx, dy, dw, dh);

    if (mobile) {
      const fadeH = 90;
      const topGrad = ctx.createLinearGradient(0, dy, 0, dy + fadeH);
      topGrad.addColorStop(0, COLORS.hero);
      topGrad.addColorStop(1, 'rgba(222, 213, 196, 0)');
      ctx.fillStyle = topGrad;
      ctx.fillRect(0, dy, vw, fadeH);

      const botGrad = ctx.createLinearGradient(0, dy + dh - fadeH, 0, dy + dh);
      botGrad.addColorStop(0, 'rgba(222, 213, 196, 0)');
      botGrad.addColorStop(1, COLORS.hero);
      ctx.fillStyle = botGrad;
      ctx.fillRect(0, dy + dh - fadeH, vw, fadeH);
    }

    ctx.restore();

    this.lastDrawnGlobalIdx = closest.idx;
    this.lastFitKey = fitKey;

    if (!this.hasDrawnAnyFrame) {
      this.hasDrawnAnyFrame = true;
      this.onFirstFrame?.();
    }
  }

  invalidateDraw(): void {
    this.lastFitKey = '';
  }

  destroy(): void {
    this.destroyed = true;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const bmp of this.bitmaps.values()) {
      bmp.close();
    }
    this.bitmaps.clear();
  }
}
