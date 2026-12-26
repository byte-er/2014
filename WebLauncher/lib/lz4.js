'use strict';
// LZ4 block-format decompressor.
// Matches LZ4_decompress_safe() as used by App/v8xml/SerializerBinary.cpp (readChunk).
function lz4Decompress(src, destSize) {
  const dst = new Uint8Array(destSize);
  let s = 0;
  let d = 0;
  while (s < src.length) {
    const token = src[s++];

    // Literal run.
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b;
      do { b = src[s++]; litLen += b; } while (b === 255);
    }
    for (let i = 0; i < litLen; i++) dst[d++] = src[s++];

    // A block may legally end right after a literal run.
    if (s >= src.length || d >= destSize) break;

    // Match: 2-byte little-endian back-offset.
    const lo = src[s++];
    const hi = src[s++];
    const offset = lo | (hi << 8);
    if (offset === 0) throw new Error('lz4: zero match offset at ' + s);

    let matchLen = (token & 15) + 4;
    if ((token & 15) === 15) {
      let b;
      do { b = src[s++]; matchLen += b; } while (b === 255);
    }

    // Overlapping copies are legal and must be byte-by-byte.
    let m = d - offset;
    if (m < 0) throw new Error('lz4: match offset before start of output');
    for (let i = 0; i < matchLen; i++) dst[d++] = dst[m++];
  }
  if (d !== destSize) throw new Error('lz4: produced ' + d + ' bytes, expected ' + destSize);
  return dst;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { lz4Decompress };
else if (typeof window !== 'undefined') window.LZ4 = { lz4Decompress };
