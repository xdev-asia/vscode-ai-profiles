'use strict';
/* A QR code of an address, worked out and drawn in the page: no library and no other site, so the address of an
   internal environment stays here. Byte mode, error correction M, versions 1 to 10, which hold up to 213 bytes of
   UTF-8. A longer text gets no code. The page uses QR.svg; the tests read QR.matrix. */
(() => {
  /* Per version at level M: error correction codewords of a block, then groups of [blocks, data codewords of each]. */
  const BLOCKS = [null, [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]], [16, [4, 27]], [18, [4, 31]],
    [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]]];
  /* Rows and columns of the centres of the alignment patterns. */
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const MASKS = [
    (row, col) => (row + col) % 2 === 0, row => row % 2 === 0, (row, col) => col % 3 === 0, (row, col) => (row + col) % 3 === 0,
    (row, col) => (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0, (row, col) => row * col % 2 + row * col % 3 === 0,
    (row, col) => (row * col % 2 + row * col % 3) % 2 === 0, (row, col) => ((row + col) % 2 + row * col % 3) % 2 === 0
  ];
  const dataWords = version => BLOCKS[version].slice(1).reduce((sum, [blocks, words]) => sum + blocks * words, 0);
  /* The mode takes 4 bits and the length 8, or 16 from version 10 on. */
  const holds = version => dataWords(version) - (version < 10 ? 2 : 3);

  /* The field of 256 elements that the error correction counts in: x^8 + x^4 + x^3 + x^2 + 1. */
  const EXP = new Uint8Array(510), LOG = new Uint8Array(256);
  for (let power = 0, value = 1; power < 255; power++) {
    EXP[power] = EXP[power + 255] = value; LOG[value] = power;
    value = value << 1 ^ (value & 128 ? 0x11d : 0);
  }
  const times = (a, b) => a && b ? EXP[LOG[a] + LOG[b]] : 0;

  /* Reed-Solomon: what is left of the data after division by (x - 1)(x - 2)(x - 4)… with `count` factors. */
  function correction(data, count) {
    let divisor = [1];
    for (let power = 0; power < count; power++) {
      const next = new Array(divisor.length + 1).fill(0);
      divisor.forEach((value, at) => { next[at] ^= value; next[at + 1] ^= times(value, EXP[power]); });
      divisor = next;
    }
    const rest = new Array(count).fill(0);
    for (const byte of data) {
      const factor = byte ^ rest.shift();
      rest.push(0);
      for (let at = 0; at < count; at++) rest[at] ^= times(divisor[at + 1], factor);
    }
    return rest;
  }

  function utf8(text) {
    const bytes = [];
    for (const character of String(text)) {
      let code = character.codePointAt(0);
      // Half of a pair alone is no character.
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | code >> 6, 0x80 | code & 63);
      else if (code < 0x10000) bytes.push(0xe0 | code >> 12, 0x80 | code >> 6 & 63, 0x80 | code & 63);
      else bytes.push(0xf0 | code >> 18, 0x80 | code >> 12 & 63, 0x80 | code >> 6 & 63, 0x80 | code & 63);
    }
    return bytes;
  }

  /* The codewords in the order they are drawn: the data of every block taken in turn, then the error correction. */
  function codewords(bytes, version) {
    const [extra, ...groups] = BLOCKS[version], capacity = dataWords(version), bits = [];
    const put = (value, length) => { for (let bit = length - 1; bit >= 0; bit--) bits.push(value >> bit & 1); };
    put(4, 4);
    put(bytes.length, version < 10 ? 8 : 16);
    for (const byte of bytes) put(byte, 8);
    put(0, Math.min(4, capacity * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let at = 0; at < bits.length; at += 8) data.push(bits.slice(at, at + 8).reduce((byte, bit) => byte << 1 | bit, 0));
    for (let pad = 0xec; data.length < capacity; pad ^= 0xfd) data.push(pad);
    const blocks = [];
    let from = 0;
    for (const [count, words] of groups) for (let block = 0; block < count; block++, from += words) blocks.push(data.slice(from, from + words));
    const checks = blocks.map(block => correction(block, extra)), words = [];
    for (let at = 0; at < blocks[blocks.length - 1].length; at++) for (const block of blocks) if (at < block.length) words.push(block[at]);
    for (let at = 0; at < extra; at++) for (const check of checks) words.push(check[at]);
    return words;
  }

  /* The four rules of the standard for how hard a masked symbol is to read; the mask with the fewest points is used. */
  function penalty(modules, size) {
    let points = 0, dark = 0;
    for (let line = 0; line < size; line++) {
      for (const read of [at => modules[line * size + at], at => modules[at * size + line]]) {
        let run = 0, last = -1, seen = 0;
        for (let at = 0; at < size; at++) {
          const cell = read(at);
          // Five or more of one colour in a row.
          if (cell === last) run++;
          else { if (run >= 5) points += run - 2; last = cell; run = 1; }
          // The 1:1:3:1:1 of a finder pattern with four light modules beside it.
          seen = (seen << 1 & 0x7ff) | cell;
          if (at >= 10 && (seen === 0x5d0 || seen === 0x05d)) points += 40;
        }
        if (run >= 5) points += run - 2;
      }
    }
    // Blocks of two by two of one colour.
    for (let row = 0; row < size - 1; row++) for (let col = 0; col < size - 1; col++) {
      const sum = modules[row * size + col] + modules[row * size + col + 1] + modules[(row + 1) * size + col] + modules[(row + 1) * size + col + 1];
      if (sum === 0 || sum === 4) points += 3;
    }
    // Each full 5% that the share of dark modules is away from 50%, as ISO/IEC 18004 words it: none from 45% to 55%.
    // The npm package qrcode 1.5.4 counts 10 from just over 50%, so for a few texts it picks another mask; both read the same.
    for (const cell of modules) dark += cell;
    return points + Math.floor(Math.abs(dark * 20 - modules.length * 10) / modules.length) * 10;
  }

  /* The modules of the code of `text`, row by row, 1 for dark: { version, mask, size, modules }. null when it does not fit. */
  function matrix(text) {
    const bytes = utf8(text), version = BLOCKS.findIndex((entry, at) => entry && bytes.length <= holds(at));
    if (version < 0) return null;
    const size = version * 4 + 17, modules = new Uint8Array(size * size), fixed = new Uint8Array(size * size);
    const set = (row, col, dark) => { modules[row * size + col] = dark ? 1 : 0; fixed[row * size + col] = 1; };
    // The three finder patterns, each with the light line that separates it.
    for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      for (let row = top - 1; row <= top + 7; row++) for (let col = left - 1; col <= left + 7; col++) {
        if (row < 0 || col < 0 || row >= size || col >= size) continue;
        const ring = Math.max(Math.abs(row - top - 3), Math.abs(col - left - 3));
        set(row, col, ring !== 2 && ring !== 4);
      }
    }
    for (let at = 8; at < size - 8; at++) { set(6, at, at % 2 === 0); set(at, 6, at % 2 === 0); }
    const centres = ALIGN[version], end = centres.length - 1;
    centres.forEach((row, i) => centres.forEach((col, j) => {
      // A finder pattern stands in three of the corners.
      if ((i === 0 && (j === 0 || j === end)) || (i === end && j === 0)) return;
      for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(row + y, col + x, Math.max(Math.abs(y), Math.abs(x)) !== 1);
    }));
    if (version >= 7) {
      // The version, six bits and twelve that check them, beside two finder patterns.
      let rest = version << 12;
      for (let bit = 17; bit >= 12; bit--) if (rest >> bit & 1) rest ^= 0x1f25 << bit - 12;
      const bits = version << 12 | rest;
      for (let bit = 0; bit < 18; bit++) {
        const a = Math.floor(bit / 3), b = bit % 3 + size - 11, dark = bits >> bit & 1;
        set(a, b, dark); set(b, a, dark);
      }
    }
    /* The level (M is 00) and the mask, five bits and ten that check them, written twice. */
    const format = mask => {
      let rest = mask << 10;
      for (let bit = 14; bit >= 10; bit--) if (rest >> bit & 1) rest ^= 0x537 << bit - 10;
      const bits = (mask << 10 | rest) ^ 0x5412;
      for (let bit = 0; bit < 15; bit++) {
        const dark = bits >> bit & 1;
        set(bit < 6 ? bit : bit < 8 ? bit + 1 : size - 15 + bit, 8, dark);
        set(8, bit < 8 ? size - 1 - bit : bit < 9 ? 7 : 14 - bit, dark);
      }
      set(size - 8, 8, 1);
    };
    format(0);
    // The data goes up and down in columns of two from the bottom right, around everything set so far.
    const words = codewords(bytes, version);
    let bit = 0;
    for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
      if (right === 6) right--;
      for (let step = 0; step < size; step++) {
        const row = up ? size - 1 - step : step;
        for (const col of [right, right - 1]) {
          if (fixed[row * size + col]) continue;
          // The few modules after the last codeword stay light.
          modules[row * size + col] = words[bit >> 3] >> (7 - (bit & 7)) & 1;
          bit++;
        }
      }
    }
    let best = null;
    for (let mask = 0; mask < 8; mask++) {
      format(mask);
      const tried = modules.slice();
      for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (!fixed[row * size + col] && MASKS[mask](row, col)) tried[row * size + col] ^= 1;
      const points = penalty(tried, size);
      if (!best || points < best.points) best = { mask, points, modules: tried };
    }
    return { version, mask: best.mask, size, modules: best.modules };
  }

  /* The code as an SVG element `pixels` wide: dark on white whatever the theme, with the four light modules around it
     that a reader needs. null when the text does not fit. */
  function svg(text, pixels = 148) {
    const code = matrix(text);
    if (!code) return null;
    const NS = 'http://www.w3.org/2000/svg', { size, modules } = code, edge = 4, box = size + edge * 2;
    let path = '';
    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
      if (!modules[row * size + col]) continue;
      let width = 1;
      while (col + width < size && modules[row * size + col + width]) width++;
      path += `M${col + edge} ${row + edge}h${width}v1h-${width}z`;
      col += width;
    }
    const make = (tag, attrs) => { const node = document.createElementNS(NS, tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); return node; };
    const node = make('svg', { class: 'qr', viewBox: `0 0 ${box} ${box}`, width: pixels, height: pixels, role: 'img', 'shape-rendering': 'crispEdges' });
    node.append(make('rect', { width: box, height: box, fill: '#fff' }), make('path', { d: path, fill: '#000' }));
    return node;
  }

  const QR = { matrix, svg };
  if (typeof module === 'object' && module.exports) module.exports = QR;
  else globalThis.QR = QR;
})();
