#!/usr/bin/env python3
"""生成 AcShell 应用图标：纯 Python 实现 SDF 抗锯齿，不依赖 Pillow。"""
import math
import struct
import zlib

S = 1024  # 输出尺寸
OUT = "src-tauri/icons/source.png"


def lerp(a, b, t):
    return a + (b - a) * t


def sd_round_box(px, py, cx, cy, hw, hh, r):
    qx = abs(px - cx) - hw + r
    qy = abs(py - cy) - hh + r
    ox, oy = max(qx, 0.0), max(qy, 0.0)
    return math.hypot(ox, oy) + min(max(qx, qy), 0.0) - r


def sd_segment(px, py, ax, ay, bx, by):
    pax, pay = px - ax, py - ay
    bax, bay = bx - ax, by - ay
    denom = bax * bax + bay * bay
    h = 0.0 if denom == 0 else max(0.0, min(1.0, (pax * bax + pay * bay) / denom))
    return math.hypot(pax - bax * h, pay - bay * h)


def coverage(d, soft=1.2):
    # d < 0 在形状内部
    return max(0.0, min(1.0, 0.5 - d / soft))


def over(dst, color, alpha):
    r, g, b = dst
    cr, cg, cb = color
    return (lerp(r, cr, alpha), lerp(g, cg, alpha), lerp(b, cb, alpha))


def rounded_rect_image(size, radius, fill, border_color, border_width):
    img = [(0.0, 0.0, 0.0)] * (size * size)
    c = (size - 1) / 2
    hw = hh = size / 2 - 24
    for y in range(size):
        for x in range(size):
            d = sd_round_box(x, y, c, c, hw, hh, radius)
            a = coverage(d)
            if a <= 0:
                continue
            col = fill
            if border_width > 0:
                bd = abs(d + border_width / 2) - border_width / 2
                ba = coverage(bd)
                col = over(fill, border_color, ba)
            img[y * size + x] = over((0, 0, 0), col, a)
    return img


def gradient(a, b, t):
    return (lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t))


def main():
    bg_top = (18, 26, 38)
    bg_bottom = (8, 11, 16)
    accent_hi = (94, 240, 200)
    accent_lo = (24, 170, 140)

    radius = 210
    img = [(0.0, 0.0, 0.0, 0.0)] * (S * S)
    cx = cy = (S - 1) / 2
    hw = hh = S / 2 - 16

    # 背景：圆角方形 + 竖向渐变；圆角外透明，避免图标四角出现黑色方块
    for y in range(S):
        t = y / (S - 1)
        base = gradient(bg_top, bg_bottom, t)
        for x in range(S):
            d = sd_round_box(x, y, cx, cy, hw, hh, radius)
            a = coverage(d, 1.6)
            if a > 0:
                img[y * S + x] = (base[0], base[1], base[2], a)

    # 内层描边
    for y in range(S):
        for x in range(S):
            ring = abs(sd_round_box(x, y, cx, cy, hw - 34, hh - 34, radius - 30)) - 4
            a = coverage(ring, 1.4) * 0.55
            if a > 0:
                idx = y * S + x
                cur = img[idx]
                rgb = over(cur[:3], (60, 220, 185), a)
                img[idx] = (rgb[0], rgb[1], rgb[2], cur[3] if cur[3] > 0 else a)

    stroke = 52.0
    # ">" 折线
    seg1 = ((356, 340), (556, 512))
    seg2 = ((556, 512), (356, 684))
    # 光标底座 "_"
    seg3 = ((624, 700), (772, 700))

    for y in range(S):
        for x in range(S):
            idx = y * S + x
            cur = img[idx]
            d = min(
                sd_segment(x, y, seg1[0][0], seg1[0][1], seg1[1][0], seg1[1][1]) - stroke / 2,
                sd_segment(x, y, seg2[0][0], seg2[0][1], seg2[1][0], seg2[1][1]) - stroke / 2,
                sd_segment(x, y, seg3[0][0], seg3[0][1], seg3[1][0], seg3[1][1]) - stroke / 2,
            )
            a = coverage(d, 1.6)
            if a > 0:
                t = max(0.0, min(1.0, (y - 300) / 440))
                col = gradient(accent_hi, accent_lo, t)
                rgb = over(cur[:3], col, a)
                img[idx] = (rgb[0], rgb[1], rgb[2], cur[3] if cur[3] > 0 else a)

    raw = bytearray()
    for y in range(S):
        raw.append(0)  # 每行 filter=0
        for x in range(S):
            r, g, b, a = img[y * S + x]
            raw.extend(
                (
                    int(r + 0.5),
                    int(g + 0.5),
                    int(b + 0.5),
                    max(0, min(255, int(a * 255 + 0.5))),
                )
            )

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", S, S, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")

    import os
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "wb") as f:
        f.write(png)
    print("written", OUT, len(png), "bytes")


if __name__ == "__main__":
    main()
