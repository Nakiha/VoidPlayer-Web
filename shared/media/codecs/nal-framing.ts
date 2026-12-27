/** Bounded NAL framing iterator shared by picture admission and diagrams.
 * An Annex-B configuration remains Annex-B; no avcC is fabricated. */
export function isAnnexB(bytes: Uint8Array) {
  if (bytes.length < 3 || bytes[0] !== 0 || bytes[1] !== 0) return false;
  let at = 2;
  while (at < bytes.length && bytes[at] === 0) at++;
  return bytes[at] === 1; // Legal leading_zero_8bits precede the start code.
}
export function nalRanges(codec: string, description: Uint8Array, bytes: Uint8Array) {
  const output: {offset: number; size: number}[] = [];
  const add = (offset: number, size: number) => {
    if (size < (codec === 'h264' ? 1 : 2) || output.length >= 4096) throw new Error('Invalid NAL size/count');
    output.push({offset, size});
  };
  if (['h264', 'hevc', 'vvc'].includes(codec) && isAnnexB(description)) {
    let one = 0;
    while (one < bytes.length && bytes[one] === 0) one++;
    if (one === bytes.length) throw new Error('Missing Annex-B NAL');
    if (one < 2 || bytes[one] !== 1) throw new Error('Invalid Annex-B prefix');
    for (;;) {
      const start = one + 1;
      // A prefix ends with 01 after two or more zero bytes. Search in native
      // code, then trim any leading_zero_8bits or trailing_zero_8bits.
      one = bytes.indexOf(1, start + 2);
      let hits = 0;
      while (one >= 0 && (bytes[one - 1] !== 0 || bytes[one - 2] !== 0)) {
        if (++hits === 16 && one - start < 256) {
          // Avoid a native call per byte for dense 0x01 payloads.
          for (one++; one < bytes.length; one++) {
            if (bytes[one] === 1 && bytes[one - 1] === 0 && bytes[one - 2] === 0) break;
          }
          if (one === bytes.length) one = -1;
          break;
        }
        one = bytes.indexOf(1, one + 1);
      }
      let end = one < 0 ? bytes.length : one - 2;
      while (end > start && bytes[end - 1] === 0) end--;
      add(start, end - start);
      if (one < 0) break;
    }
  } else {
    const lengthSize = ((description[codec === 'h264' ? 4 : codec === 'hevc' ? 21 : 0] ?? 0) & 3) + 1;
    for (let at = 0; at < bytes.length;) {
      if (at+lengthSize > bytes.length) throw new Error('Truncated NAL length');
      let size = 0; for (let i=0; i<lengthSize; i++) size=size*256+bytes[at++];
      if (!size || at+size > bytes.length) throw new Error('Truncated NAL payload');
      add(at, size); at+=size;
    }
  }
  return output;
}
