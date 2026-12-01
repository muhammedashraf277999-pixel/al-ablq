#!/usr/bin/env python3
"""Turns app.ico into rsrc_windows_amd64.syso (a COFF object holding the icon resources); `go build` links it into the exe, so Explorer, the taskbar and shortcuts show the icon.
No third-party tool needed:  python3 tools/mksyso.py app.ico rsrc_windows_amd64.syso"""
import struct, sys
ico = open(sys.argv[1], 'rb').read()
_, _, n = struct.unpack_from('<HHH', ico, 0)
imgs = []  # (w,h,colors,planes,bpp,bytes)
for i in range(n):
    w, h, c, _r, pl, bpp, size, off = struct.unpack_from('<BBBBHHII', ico, 6 + 16 * i)
    imgs.append((w, h, c, pl, bpp, ico[off:off + size]))
group = struct.pack('<HHH', 0, 1, n) + b''.join(struct.pack('<BBBBHHIH', w, h, c, 0, pl, bpp, len(d), i + 1) for i, (w, h, c, pl, bpp, d) in enumerate(imgs))
leaves = [(3, i + 1, d) for i, (_w, _h, _c, _p, _b, d) in enumerate(imgs)] + [(14, 1, group)]   # RT_ICON 1..n, RT_GROUP_ICON 1
types = sorted({t for t, _, _ in leaves})
# layout: root dir | per-type dir | per-id dir | data entries | raw data
dsz = lambda k: 16 + 8 * k
root_sz = dsz(len(types)); off = root_sz
type_off = {}; 
for t in types: type_off[t] = off; off += dsz(sum(1 for x in leaves if x[0] == t))
id_off = {}
for (t, i, _d) in leaves: id_off[(t, i)] = off; off += dsz(1)          # language dir (one language)
lang_dir = id_off
ent_off = {}
for (t, i, _d) in leaves: ent_off[(t, i)] = off; off += 16
raw_off = {}
for (t, i, d) in leaves:
    off = (off + 7) & ~7; raw_off[(t, i)] = off; off += len(d)
total = off
buf = bytearray(total)
def put_dir(at, entries):  # entries: [(id, target_offset, is_dir)]
    struct.pack_into('<IIHHHH', buf, at, 0, 0, 4, 0, 0, len(entries))
    for k, (ident, tgt, isdir) in enumerate(sorted(entries)): struct.pack_into('<II', buf, at + 16 + 8 * k, ident, (tgt | 0x80000000) if isdir else tgt)
put_dir(0, [(t, type_off[t], True) for t in types])
for t in types: put_dir(type_off[t], [(i, id_off[(tt, i)], True) for (tt, i, _d) in leaves if tt == t])
for (t, i, _d) in leaves: put_dir(id_off[(t, i)], [(0x409, ent_off[(t, i)], False)])
relocs = []
for (t, i, d) in leaves:
    struct.pack_into('<IIII', buf, ent_off[(t, i)], raw_off[(t, i)], len(d), 0, 0); relocs.append(ent_off[(t, i)])
    buf[raw_off[(t, i)]:raw_off[(t, i)] + len(d)] = d
sec_ptr = 20 + 40; reloc_ptr = sec_ptr + total; sym_ptr = reloc_ptr + 10 * len(relocs)
out = struct.pack('<HHIIIHH', 0x8664, 1, 0, sym_ptr, 1 + 1, 0, 0)
out += struct.pack('<8sIIIIIIHHI', b'.rsrc', 0, 0, total, sec_ptr, reloc_ptr, 0, len(relocs), 0, 0x40000040)
out += bytes(buf)
out += b''.join(struct.pack('<IIH', r, 0, 3) for r in relocs)          # IMAGE_REL_AMD64_ADDR32NB against symbol 0 (the .rsrc section)
out += struct.pack('<8sIhHBB', b'.rsrc', 0, 1, 0, 3, 1) + struct.pack('<IHHIHBBB', total, len(relocs), 0, 0, 0, 0, 0, 0)[:18]
out += struct.pack('<I', 4)
open(sys.argv[2], 'wb').write(out)
print('wrote', sys.argv[2], len(out), 'bytes,', n, 'icon sizes')
