// Small edits to a Windows program (PE) file, done at build time on any system:
// the subsystem (console or window), the signature's removal, and the icon.

const SUBSYSTEM_OFFSET = 68; // in the optional header, the same for PE32 and PE32+

/** Where the headers are: { pe, opt, magic, dirs, sections }. Throws on a file that is not a PE. */
export function peLayout(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error("not a Windows program (no MZ header)");
  }
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x00004550) {
    throw new Error("not a Windows program (no PE signature)");
  }
  const nSections = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  if (magic !== 0x10b && magic !== 0x20b) {
    throw new Error(`unknown optional header (magic 0x${magic.toString(16)})`);
  }
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  const nDirs = buf.readUInt32LE(dirs - 4);
  const sections = [];
  for (let i = 0, s = opt + optSize; i < nSections; i++, s += 40) {
    sections.push({ name: buf.subarray(s, s + 8).toString("latin1").replace(/\0+$/, ""), vsize: buf.readUInt32LE(s + 8), rva: buf.readUInt32LE(s + 12), rawSize: buf.readUInt32LE(s + 16), raw: buf.readUInt32LE(s + 20) });
  }
  return { pe, opt, magic, dirs, nDirs, sections };
}

export function getSubsystem(buf) {
  return buf.readUInt16LE(peLayout(buf).opt + SUBSYSTEM_OFFSET);
}

/** Sets the subsystem in place: 2 = a window program (no console), 3 = a console program. */
export function setSubsystem(buf, value = 2) {
  const { opt } = peLayout(buf);
  buf.writeUInt16LE(value, opt + SUBSYSTEM_OFFSET);
  return buf;
}

/**
 * The file without its Authenticode signature (the certificate table, data directory 4,
 * which is at the end of the file). Injecting into a signed file breaks the signature;
 * a broken signature is worse than none.
 */
export function stripSignature(buf) {
  const { dirs, nDirs } = peLayout(buf);
  if (nDirs <= 4) {
    return buf;
  }
  const at = buf.readUInt32LE(dirs + 4 * 8);
  const size = buf.readUInt32LE(dirs + 4 * 8 + 4);
  if (!at || !size) {
    return buf;
  }
  buf.writeUInt32LE(0, dirs + 4 * 8);
  buf.writeUInt32LE(0, dirs + 4 * 8 + 4);
  return at + size >= buf.length - 8 ? Buffer.from(buf.subarray(0, at)) : buf;
}

function rvaToOffset(layout, rva) {
  for (const s of layout.sections) {
    if (rva >= s.rva && rva < s.rva + Math.max(s.vsize, s.rawSize)) {
      return s.raw + (rva - s.rva);
    }
  }
  throw new Error(`RVA 0x${rva.toString(16)} is in no section`);
}

/** The resources: [{ type, id, lang, entry (file offset of its data entry), data (file offset), size }]. */
export function resources(buf) {
  const layout = peLayout(buf);
  const rva = buf.readUInt32LE(layout.dirs + 2 * 8);
  if (!rva) {
    return [];
  }
  const base = rvaToOffset(layout, rva);
  const out = [];
  const walk = (dirOff, path) => {
    const n = buf.readUInt16LE(dirOff + 12) + buf.readUInt16LE(dirOff + 14);
    for (let i = 0; i < n; i++) {
      const e = dirOff + 16 + i * 8;
      const name = buf.readUInt32LE(e);
      const off = buf.readUInt32LE(e + 4);
      const key = name & 0x80000000 ? `name@${name & 0x7fffffff}` : name;
      if (off & 0x80000000) {
        walk(base + (off & 0x7fffffff), [...path, key]);
      } else {
        const entry = base + off;
        out.push({ type: path[0], id: path[1], lang: key, entry, data: rvaToOffset(layout, buf.readUInt32LE(entry)), size: buf.readUInt32LE(entry + 4) });
      }
    }
  };
  walk(base, []);
  return out;
}

const RT_ICON = 3;
const RT_GROUP_ICON = 14;

/** The program's icon group: [{ width, height, size, id }]. */
export function iconGroup(buf) {
  const res = resources(buf);
  const group = res.find((r) => r.type === RT_GROUP_ICON);
  if (!group) {
    return [];
  }
  const n = buf.readUInt16LE(group.data + 4);
  const out = [];
  for (let i = 0; i < n; i++) {
    const e = group.data + 6 + i * 14;
    out.push({ width: buf[e] || 256, height: buf[e + 1] || 256, size: buf.readUInt32LE(e + 8), id: buf.readUInt16LE(e + 12) });
  }
  return out;
}

/** The bytes of the icon image with this resource id. */
export function iconImage(buf, id) {
  const r = resources(buf).find((x) => x.type === RT_ICON && x.id === id);
  return r ? buf.subarray(r.data, r.data + r.size) : null;
}

/**
 * Replaces the program's icon in place with PNG images ([{ size, png }]): each image goes
 * into one of the existing icon slots that is large enough (so no section has to grow),
 * and the icon group then lists only the new images. Throws when they do not fit.
 */
export function replaceIcon(buf, images) {
  const res = resources(buf);
  const group = res.find((r) => r.type === RT_GROUP_ICON);
  if (!group) {
    throw new Error("the program has no icon to replace");
  }
  const slots = res.filter((r) => r.type === RT_ICON).sort((a, b) => b.size - a.size);
  const wanted = [...images].sort((a, b) => b.png.length - a.png.length);
  if (wanted.length > slots.length || 6 + wanted.length * 14 > group.size) {
    throw new Error("more images than the program has icon slots");
  }
  const used = [];
  for (const img of wanted) {
    const slot = slots.find((s) => !used.includes(s) && s.size >= img.png.length);
    if (!slot) {
      throw new Error(`no icon slot is large enough for the ${img.size}px image (${img.png.length} bytes)`);
    }
    used.push(slot);
    buf.fill(0, slot.data, slot.data + slot.size);
    img.png.copy(buf, slot.data);
    buf.writeUInt32LE(img.png.length, slot.entry + 4);
    img.slot = slot;
  }
  const order = [...wanted].sort((a, b) => b.size - a.size);
  buf.fill(0, group.data, group.data + group.size);
  buf.writeUInt16LE(0, group.data);
  buf.writeUInt16LE(1, group.data + 2);
  buf.writeUInt16LE(order.length, group.data + 4);
  order.forEach((img, i) => {
    const e = group.data + 6 + i * 14;
    buf[e] = img.size >= 256 ? 0 : img.size;
    buf[e + 1] = img.size >= 256 ? 0 : img.size;
    buf[e + 2] = 0;
    buf[e + 3] = 0;
    buf.writeUInt16LE(1, e + 4);
    buf.writeUInt16LE(32, e + 6);
    buf.writeUInt32LE(img.png.length, e + 8);
    buf.writeUInt16LE(img.slot.id, e + 12);
  });
  buf.writeUInt32LE(6 + order.length * 14, group.entry + 4);
  return buf;
}

/** An .ico file of PNG images ([{ size, png }]). */
export function icoFile(images) {
  const head = Buffer.alloc(6 + images.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let off = head.length;
  images.forEach((img, i) => {
    const e = 6 + i * 16;
    head[e] = img.size >= 256 ? 0 : img.size;
    head[e + 1] = img.size >= 256 ? 0 : img.size;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(img.png.length, e + 8);
    head.writeUInt32LE(off, e + 12);
    off += img.png.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.png)]);
}

/** A macOS .icns file of PNG images ([{ size, png }], sizes 16 to 1024). */
export function icnsFile(images) {
  const by = new Map(images.map((i) => [i.size, i.png]));
  const types = [
    ["icp4", 16],
    ["icp5", 32],
    ["icp6", 64],
    ["ic07", 128],
    ["ic08", 256],
    ["ic09", 512],
    ["ic10", 1024],
    ["ic11", 32],
    ["ic12", 64],
    ["ic13", 256],
    ["ic14", 512],
  ];
  const parts = [];
  for (const [type, size] of types) {
    const png = by.get(size);
    if (!png) {
      continue;
    }
    const h = Buffer.alloc(8);
    h.write(type, 0, "latin1");
    h.writeUInt32BE(png.length + 8, 4);
    parts.push(h, png);
  }
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.write("icns", 0, "latin1");
  h.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([h, body]);
}
