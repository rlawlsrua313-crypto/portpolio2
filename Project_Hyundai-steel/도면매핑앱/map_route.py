"""통로 선(노드+선)을 따라 출발점에서 도착점까지 최단 길을 구한다(다익스트라)."""
from __future__ import annotations

import heapq
import math

_S = "start"
_G = "goal"


def _nearest_on_edges(p, segs):
    """가장 가까운 선분 위의 점 -> (선분 번호, 점). 선분이 없으면 None."""
    best = None
    for i, (a, b, ax, ay, bx, by) in enumerate(segs):
        dx, dy = bx - ax, by - ay
        t = ((p[0] - ax) * dx + (p[1] - ay) * dy) / (dx * dx + dy * dy)
        t = max(0.0, min(1.0, t))
        q = (ax + t * dx, ay + t * dy)
        d = math.dist(p, q)
        if best is None or d < best[0]:
            best = (d, i, q)
    return None if best is None else (best[1], best[2])


def _dedupe(points):
    out = []
    for pt in points:
        if not out or out[-1] != pt:
            out.append(pt)
    return out


def route(nodes, edges, start, goal) -> dict:
    s = (float(start[0]), float(start[1]))
    g = (float(goal[0]), float(goal[1]))
    fallback = {
        "points": [[s[0], s[1]], [g[0], g[1]]],
        "length": math.dist(s, g),
        "no_path": True,
    }
    pos = {k: (float(v[0]), float(v[1])) for k, v in nodes.items()}
    segs = []
    for a, b in edges:
        if a in pos and b in pos and pos[a] != pos[b]:
            segs.append((a, b, pos[a][0], pos[a][1], pos[b][0], pos[b][1]))
    if not segs:
        return fallback

    ps_i, ps = _nearest_on_edges(s, segs)
    pg_i, pg = _nearest_on_edges(g, segs)

    coord = dict(pos)
    coord[_S] = ps
    coord[_G] = pg
    adj: dict = {}

    def link(u, v):
        w = math.dist(coord[u], coord[v])
        adj.setdefault(u, []).append((v, w))
        adj.setdefault(v, []).append((u, w))

    for a, b, *_ in segs:
        link(a, b)
    for tmp, i in ((_S, ps_i), (_G, pg_i)):
        a, b = segs[i][0], segs[i][1]
        link(tmp, a)
        link(tmp, b)
    if ps_i == pg_i:
        link(_S, _G)

    dist = {_S: 0.0}
    prev: dict = {}
    heap = [(0.0, 0, _S)]
    counter = 0
    while heap:
        d, _, u = heapq.heappop(heap)
        if d > dist.get(u, math.inf):
            continue
        if u == _G:
            break
        for v, w in adj.get(u, ()):
            nd = d + w
            if nd < dist.get(v, math.inf):
                dist[v] = nd
                prev[v] = u
                counter += 1
                heapq.heappush(heap, (nd, counter, v))
    if _G not in dist:
        return fallback

    chain = [_G]
    while chain[-1] != _S:
        chain.append(prev[chain[-1]])
    chain.reverse()
    pts = [s] + [coord[k] for k in chain] + [g]
    pts = _dedupe(pts)
    length = sum(math.dist(a, b) for a, b in zip(pts, pts[1:]))
    return {
        "points": [[x, y] for x, y in pts],
        "length": length,
        "no_path": False,
    }
