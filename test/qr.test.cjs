const assert = require('node:assert/strict');
const { test } = require('node:test');
const QR = require('../server/public/qr.js');

const filler = 'https://shop.dev.example.com/orders/2026/12/' + 'review-the-deployed-result-of-this-run/'.repeat(9);
const address = length => filler.slice(0, length);
/** The modules of a code, row by row and eight to a byte, the first at the highest bit. */
const hex = code => Buffer.from(Array.from({ length: Math.ceil(code.modules.length / 8) }, (_, at) => {
  let byte = 0;
  for (let bit = 0; bit < 8; bit++) byte = byte << 1 | (code.modules[at * 8 + bit] ?? 0);
  return byte;
})).toString('hex');

/**
 * Each pattern was compared once, module by module, with the symbol that the npm package `qrcode` 1.5.4 makes of the
 * same bytes in byte mode at level M (`QRCode.create([{ data: Buffer.from(text), mode: 'byte' }], { errorCorrectionLevel: 'M' })`):
 * the same version, the same mask, the same modules. Each was also read back to its text by the decoder `jsQR` 1.4.0.
 * A wrong code looks like a right one, so the proof is kept here. Neither package is a dependency of this repository.
 */
const checked = [
  { length: 20, version: 2, mask: 4, modules: 'fea7bfc136106e948bb759d5dbac12ec15b107faaafe0160008bd0fcd0e3c68cc65f91856862aa667e295c482a7ef81baa76fa2cfe0043443fa02a104d51ebab6ffdd1479ee87895042abefeec2380' },
  { length: 80, version: 5, mask: 2, modules: 'fe51bb0bfc11db13906eb36964bb75b2b5b5dbaa4ddcaec178171d07faaaaaafe01321c300be06c27be2ae38ea6a9af2f81ede48b21c3b152a1e2f7ff2e11ca4892af79bdf65ae9187720e866bf6b0a21fd9409bfa12ac67cb911f7614a0072f6a3af52eb420da5c1a473abe1295707a53c067ae4ef88a4828fd79875f3a5e7c3a19b7fe96fe805d0c8c6bf8c5b8aab056c7c71bbacb33ffadd53dccb7eeb98aa50704717c7d1fe90f2f6f80' },
  { length: 200, version: 10, mask: 6, modules: 'fea53ce322af3fc15ceae0d8e4906eb3df8d1147cbb747e8e1d7df25dbaf50ebf8f292ec116a11105e9107faaaaaaaaaaafe00a02a460763009fa0267e5c804b8645cb7bf1ffff1c8a94c46817e33f19be1bf403ce5b26109d888ef6de6be40896db6da989ccc9e74b37989afab6a888ee4d1bd7be24ce3c404afd197f7e5f4062c83b23234122fdaa556d8856ebddac770285da10824a376ee9f37f43398edd9d81685b5a32d5a40e5887cb501b0e2aab68a25b134ba93ad223e74f8fa2827f0d1118ec6c8e11f0afa262b9e3ca99c6b27f1761fc6ebfd81cff2677efab72cd12c5e68d8b2ff3c608b69134ca0f4d7bd75741b810369e77f9c08e33319ce5d746fa21578e8cb159056506f0d9e03adb926d5b5a2208501477288083bd168d62799a790c2c0cdd4cfe9b1ddee4af2c83117ba295e9f8b2de3ad3e811e031cb4043c186adf9fd7bd2984e837da13bd7f0fc0557a2f8f50386ba7ecc89fd805f5f5145b6c73fb59b3ab5902bd05afc944aa8d1ebadc1dff8a38f95d69cd1116991a2e86e84ab4133bf04e25a4ec5a36ffe8b61142e87e800' }
];

test('the modules of an address of 20, 80, and 200 characters equal the patterns that were checked against a reference encoder', () => {
  for (const { length, version, mask, modules } of checked) {
    const text = address(length);
    assert.equal(text.length, length);
    const code = QR.matrix(text);
    assert.deepEqual([code.version, code.mask, code.size], [version, mask, version * 4 + 17], `${length} characters`);
    assert.equal(hex(code), modules, `${length} characters`);
  }
});

test('the mask is chosen by the standard\'s rule for the share of dark modules, where the reference encoder differs', () => {
  // ISO/IEC 18004 counts no points from 45% to 55% dark. qrcode 1.5.4 counts 10 from just over 50% and picks mask 0 here,
  // a symbol with 49.94% dark modules; the modules of either mask are otherwise the same as the reference's.
  const code = QR.matrix('https://shop10.dev.example.com/');
  assert.deepEqual([code.version, code.mask], [3, 2]);
  const dark = code.modules.reduce((sum, bit) => sum + bit, 0) / code.modules.length;
  assert.ok(dark > 0.5 && dark < 0.55, String(dark));
});

test('an address of up to 213 bytes gets the smallest version that holds it, and a longer one gets no code', () => {
  for (const [length, version] of [[0, 1], [14, 1], [15, 2], [26, 2], [27, 3], [62, 4], [84, 5], [106, 6], [122, 7], [152, 8], [180, 9], [181, 10], [213, 10]]) {
    const code = QR.matrix(address(length));
    assert.equal(code.version, version, `${length} bytes`);
    assert.equal(code.size, version * 4 + 17);
    assert.equal(code.modules.length, code.size ** 2);
    assert.ok(code.mask >= 0 && code.mask <= 7);
  }
  assert.equal(QR.matrix(address(214)), null);
  assert.equal(QR.matrix(address(300)), null);
  // The limit counts bytes of UTF-8, not characters.
  assert.equal(QR.matrix(`https://x.example/${'đ'.repeat(97)}`).version, 10, '212 bytes in 115 characters');
  assert.equal(QR.matrix(`https://x.example/${'đ'.repeat(98)}`), null, '214 bytes in 116 characters');
});

test('every code has the three finder patterns, the timing lines, and the dark module where a reader looks for them', () => {
  for (const length of [1, 40, 100, 150, 213]) {
    const { size, modules } = QR.matrix(address(length));
    const at = (row, col) => modules[row * size + col];
    for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      for (let row = 0; row < 7; row++) for (let col = 0; col < 7; col++) {
        const ring = Math.max(Math.abs(row - 3), Math.abs(col - 3));
        assert.equal(at(top + row, left + col), ring === 2 ? 0 : 1, `finder at ${top},${left}`);
      }
    }
    for (let line = 8; line < size - 8; line++) assert.deepEqual([at(6, line), at(line, 6)], [1 - line % 2, 1 - line % 2], 'timing');
    assert.equal(at(size - 8, 8), 1, 'the dark module');
  }
});
