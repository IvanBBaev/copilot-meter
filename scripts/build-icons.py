#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Build images/icons.woff: the status-bar lamp glyphs, drawn as plain outlines.

Run: python3 scripts/build-icons.py   (needs fontTools)
Glyphs live in the Private Use Area and are referenced from package.json "icons".
"""
import math
import os

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

EM = 1000
STROKE = 78


def area(poly):
    return sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(poly, poly[1:] + poly[:1])) / 2


def oriented(poly, hole=False):
    # TrueType fills clockwise contours; holes run counter-clockwise.
    clockwise = area(poly) < 0
    return poly if clockwise != hole else poly[::-1]


def regular(cx, cy, r, n, start=90.0):
    return [(cx + r * math.cos(math.radians(start + i * 360 / n)),
             cy + r * math.sin(math.radians(start + i * 360 / n))) for i in range(n)]


def ring(poly, center, inradius, width=STROKE):
    """Outline of a tangential polygon: shrinking about the incenter keeps the width uniform."""
    k = (inradius - width) / inradius
    cx, cy = center
    inner = [(cx + (x - cx) * k, cy + (y - cy) * k) for x, y in poly]
    return [oriented(poly), oriented(inner, hole=True)]


def circle_ring(cx, cy, r, width=STROKE):
    n = 96
    return ring(regular(cx, cy, r, n), (cx, cy), r * math.cos(math.pi / n), width)


def stroke(points, width=STROKE, caps=True):
    """Outline of an open polyline with mitred joins and round caps."""
    h = width / 2
    normals = []
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        normals.append((-dy / length, dx / length))
    left, right = [], []
    for i, (x, y) in enumerate(points):
        if i == 0:
            nx, ny = normals[0]
            scale = h
        elif i == len(points) - 1:
            nx, ny = normals[-1]
            scale = h
        else:
            ax, ay = normals[i - 1]
            bx, by = normals[i]
            nx, ny = ax + bx, ay + by
            length = math.hypot(nx, ny)
            nx, ny = nx / length, ny / length
            scale = h / max(0.3, nx * bx + ny * by)
        left.append((x + nx * scale, y + ny * scale))
        right.append((x - nx * scale, y - ny * scale))

    def cap(p, n, sign):
        ang = math.atan2(n[1], n[0])
        return [(p[0] + h * math.cos(ang - sign * math.pi * t / 8), p[1] + h * math.sin(ang - sign * math.pi * t / 8))
                for t in range(1, 8)]

    outline = left
    if caps:
        outline = outline + cap(points[-1], normals[-1], 1)
    outline = outline + right[::-1]
    if caps:
        n0 = (-normals[0][0], -normals[0][1])
        outline = outline + cap(points[0], n0, 1)
    return [oriented(outline)]


def arc(cx, cy, r, a0, a1, steps=40):
    return [(cx + r * math.cos(math.radians(a0 + (a1 - a0) * t / steps)),
             cy + r * math.sin(math.radians(a0 + (a1 - a0) * t / steps))) for t in range(steps + 1)]


def dot(cx, cy, r):
    return [oriented(regular(cx, cy, r, 32))]


C = 500, 500
R = 460


def dollar():
    r = 112
    top = arc(500, 612, r, 25, 270)
    bottom = arc(500, 388, r, 90, -155)
    s = top + bottom[1:]
    return circle_ring(*C, R) + stroke(s, 74) + stroke([(500, 724), (500, 800)], 74) + stroke([(500, 200), (500, 276)], 74)


def warning():
    tri = [(500, 930), (40, 110), (960, 110)]
    a, b, c = (math.dist(tri[1], tri[2]), math.dist(tri[0], tri[2]), math.dist(tri[0], tri[1]))
    p = a + b + c
    incenter = ((a * tri[0][0] + b * tri[1][0] + c * tri[2][0]) / p, (a * tri[0][1] + b * tri[1][1] + c * tri[2][1]) / p)
    s = p / 2
    inradius = math.sqrt((s - a) * (s - b) * (s - c) / s)
    return ring(tri, incenter, inradius) + stroke([(500, 640), (500, 420)], 82) + dot(500, 285, 50)


def stop():
    octagon = regular(*C, R, 8, start=22.5)
    return ring(octagon, C, R * math.cos(math.pi / 8)) + stroke([(320, 500), (680, 500)], 86)


def clock():
    return circle_ring(*C, R) + stroke([(500, 760), (500, 500), (680, 400)], 78)


GLYPHS = [('dollar', 0xE001, dollar), ('warning', 0xE002, warning), ('stop', 0xE003, stop), ('clock', 0xE004, clock)]


def glyph(contours):
    pen = TTGlyphPen(None)
    for poly in contours:
        pen.moveTo(tuple(round(v) for v in poly[0]))
        for pt in poly[1:]:
            pen.lineTo(tuple(round(v) for v in pt))
        pen.closePath()
    return pen.glyph()


def main():
    order = ['.notdef'] + [name for name, _, _ in GLYPHS]
    fb = FontBuilder(EM, isTTF=True)
    fb.setupGlyphOrder(order)
    fb.setupCharacterMap({code: name for name, code, _ in GLYPHS})
    glyphs = {'.notdef': TTGlyphPen(None).glyph()}
    for name, _, draw in GLYPHS:
        glyphs[name] = glyph(draw())
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({name: (EM, 0) for name in order})
    fb.setupHorizontalHeader(ascent=EM, descent=0)
    fb.setupNameTable({'familyName': 'Copilot Spend Guard Icons', 'styleName': 'Regular'})
    fb.setupOS2(sTypoAscender=EM, sTypoDescender=0, usWinAscent=EM, usWinDescent=0)
    fb.setupPost()
    fb.font.flavor = 'woff'
    out = os.path.join(os.path.dirname(__file__), '..', 'images', 'icons.woff')
    fb.save(out)
    print('wrote', os.path.normpath(out))


if __name__ == '__main__':
    main()
