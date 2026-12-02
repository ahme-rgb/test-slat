from pathlib import Path
import struct
import zlib

ROOT = Path(__file__).resolve().parent


def chunk(kind, content):
    return (
        struct.pack(">I", len(content))
        + kind
        + content
        + struct.pack(">I", zlib.crc32(kind + content) & 0xFFFFFFFF)
    )


def make_icon(size):
    background = (14, 17, 22)
    surface = (26, 31, 41)
    steel = (59, 130, 246)
    silver = (230, 237, 243)
    raw = bytearray()

    for py in range(size):
        raw.append(0)  # No PNG row filter.
        y = (py + 0.5) / size
        for px in range(size):
            x = (px + 0.5) / size
            color = background
            if 0.20 <= x < 0.80 and 0.20 <= y < 0.80:
                color = surface
            if 0.30 <= x < 0.70 and 0.34 <= y < 0.43:
                color = steel
            if 0.30 <= x < 0.60 and 0.55 <= y < 0.64:
                color = silver
            raw.extend(color)

    header = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", header)
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    (ROOT / f"icon-{size}.png").write_bytes(png)


for dimension in (180, 192, 512):
    make_icon(dimension)

print("Created icon-180.png, icon-192.png, and icon-512.png.")