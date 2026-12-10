'use strict';
/**
 * Makes the PNG icons of the operations web from the shapes of public/icon.svg: a rounded square and two polygons.
 * No dependencies: it fills the shapes with 4 by 4 samples per pixel and writes PNG with node:zlib. The PNG files are
 * committed; run this again after a change to icon.svg:
 *
 *   node server/tools/icons.cjs
 */
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { deflateSync } = require('node:zlib');

const publicDir = join(__dirname, '..', 'public');
const samples = 4;
const icons = [
  ['icon-192.png', 192, {}],
  ['icon-512.png', 512, {}],
  // A system that cuts the icon to its own shape keeps a circle of 80% of it: the square fills it all, and the mark is inside that circle.
  ['icon-maskable-512.png', 512, { mark: 0.8, bleed: true }],
  // An iPhone rounds the corners itself and shows a transparent pixel as black.
  ['apple-touch-icon.png', 180, { mark: 0.9, bleed: true }]
];

/** The shapes of the SVG, in its own box: the rect with its corner radius, and each path as a list of points. */
function shapes(svg) {
  const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
  const rect = svg.match(/<rect\b[^>]*>/)?.[0];
  if (!rect) throw new Error('The icon has no rect to draw the square from.');
  const back = { width: Number(attribute(rect, 'width')), height: Number(attribute(rect, 'height')), radius: Number(attribute(rect, 'rx') ?? 0), color: attribute(rect, 'fill') };
  const paths = [...svg.matchAll(/<path\b[^>]*>/g)].map(([tag]) => ({ points: polygon(attribute(tag, 'd') ?? ''), color: attribute(tag, 'fill') }));
  return { back, paths };
}

/** The corners of a path drawn with straight lines only: M, L, H, V and Z, absolute or relative. */
function polygon(d) {
  const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const points = [];
  let x = 0, y = 0, command = '';
  for (let index = 0; index < tokens.length;) {
    if (/[A-Za-z]/.test(tokens[index])) command = tokens[index++];
    const number = () => {
      const value = Number(tokens[index++]);
      if (!Number.isFinite(value)) throw new Error(`The path ${d} is missing a number.`);
      return value;
    };
    const relative = command === command.toLowerCase();
    switch (command.toUpperCase()) {
      case 'M': case 'L': {
        const nx = number(), ny = number();
        x = relative ? x + nx : nx;
        y = relative ? y + ny : ny;
        break;
      }
      case 'H': x = relative ? x + number() : number(); break;
      case 'V': y = relative ? y + number() : number(); break;
      case 'Z':
        if (index < tokens.length && !/[A-Za-z]/.test(tokens[index])) throw new Error(`The path ${d} has numbers after Z.`);
        continue;
      default: throw new Error(`The icon uses a path command this script does not draw: ${command}.`);
    }
    points.push([x, y]);
  }
  return points;
}

/** Whether a point is inside a polygon, by the even-odd rule. */
function inside(points, x, y) {
  let hit = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i], [xj, yj] = points[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function insideRounded(x, y, width, height, radius) {
  if (x < 0 || y < 0 || x > width || y > height) return false;
  const cx = Math.min(Math.max(x, radius), width - radius), cy = Math.min(Math.max(y, radius), height - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
}

const rgb = color => {
  const match = /^#([0-9a-f]{6})$/i.exec(color ?? '');
  if (!match) throw new Error(`The icon has a colour this script does not read: ${color}.`);
  return [0, 2, 4].map(at => parseInt(match[1].slice(at, at + 2), 16));
};

/**
 * The pixels of one icon `size` pixels wide, as RGBA. `mark` scales the two shapes about the centre; `bleed` fills the
 * whole square instead of the rounded one.
 */
function render({ back, paths }, size, { mark = 1, bleed = false } = {}) {
  const pixels = Buffer.alloc(size * size * 4), scale = back.width / size, centre = back.width / 2;
  const colors = [rgb(back.color), ...paths.map(path => rgb(path.color))];
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) / samples) * scale, y = (py + (sy + 0.5) / samples) * scale;
          let color = bleed || insideRounded(x, y, back.width, back.height, back.radius) ? colors[0] : undefined;
          // Each shape is drawn over the ones before it, in the order of the SVG.
          const mx = centre + (x - centre) / mark, my = centre + (y - centre) / mark;
          paths.forEach((path, index) => { if (inside(path.points, mx, my)) color = colors[index + 1]; });
          if (!color) continue;
          covered++;
          for (let channel = 0; channel < 3; channel++) sum[channel] += color[channel];
        }
      }
      const at = (py * size + px) * 4;
      for (let channel = 0; channel < 3; channel++) pixels[at + channel] = covered ? Math.round(sum[channel] / covered) : 0;
      pixels[at + 3] = Math.round(covered / (samples * samples) * 255);
    }
  }
  return pixels;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data) {
  let c = 0xffffffff;
  for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8), tail = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** A PNG file of RGBA pixels, 8 bits a channel, each row without a filter. */
function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = size * 4, rows = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

if (require.main === module) {
  const drawn = shapes(readFileSync(join(publicDir, 'icon.svg'), 'utf8'));
  for (const [name, size, options] of icons) {
    const file = png(size, render(drawn, size, options));
    writeFileSync(join(publicDir, name), file);
    console.log(`${name}: ${size} by ${size}, ${file.length} bytes`);
  }
}

module.exports = { shapes, polygon, render, png };
