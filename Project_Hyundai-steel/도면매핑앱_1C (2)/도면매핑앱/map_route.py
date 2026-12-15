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


NOTE_NO_START = "설비 안 통로 점 없음"
NOTE_NO_GOAL = "창고 안 통로 점 없음"


def route(nodes, edges, start, goal) -> dict:
    res = route_between(nodes, edges, start, goal, None, None)
    res.pop("notes", None)
    return res


def route_between(nodes, edges, start, goal, starts=None, goals=None) -> dict:
    """start -> goal 최단 길. starts/goals 는 후보 통로 점 번호들.

    후보가 있으면 그 점들 중 가장 짧은 조합으로 잇고(점까지는 직선),
    None 이면 가장 가까운 선 위 점에서 잇는다. 빈 목록 [] 은 '구역 안에 점이 없다'는 뜻으로
    안내(notes)를 남기고 가장 가까운 선 위 점을 쓴다."""
    s = (float(start[0]), float(start[1]))
    g = (float(goal[0]), float(goal[1]))
    pos = {k: (float(v[0]), float(v[1])) for k, v in nodes.items()}
    segs = []
    for a, b in edges:
        if a in pos and b in pos and pos[a] != pos[b]:
            segs.append((a, b, pos[a][0], pos[a][1], pos[b][0], pos[b][1]))

    def fallback(notes):
        return {"points": [[s[0], s[1]], [g[0], g[1]]], "length": math.dist(s, g),
                "no_path": True, "notes": notes}

    def note_list(st, gl):
        out = []
        if starts is not None and not st:
            out.append(NOTE_NO_START)
        if goals is not None and not gl:
            out.append(NOTE_NO_GOAL)
        return out

    if not segs:
        return fallback(note_list([], []))

    # 이어질 수 있는 후보만 쓴다: 선이 있는 점이고, 반대쪽과 같은 덩어리여야 한다
    parent: dict = {}

    def find(x):
        while parent.setdefault(x, x) != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, *_ in segs:
        parent[find(a)] = find(b)
    starts_c = [n for n in (starts or []) if n in parent]
    goals_c = [n for n in (goals or []) if n in parent]
    if starts_c and goals_c:
        common = {find(n) for n in starts_c} & {find(n) for n in goals_c}
        goals_c = [n for n in goals_c if find(n) in common]
        starts_c = [n for n in starts_c if find(n) in common]  # 같은 덩어리가 없으면 비게 된다
        if not starts_c:
            goals_c = [n for n in (goals or []) if n in parent]
    # 후보 없는 쪽의 가장 가까운 선은 반대쪽 후보와 이어지는 덩어리 안에서만 고른다
    keep = {find(n) for n in (starts_c or goals_c)} or None
    sub = [sg for sg in segs if keep is None or find(sg[0]) in keep]
    notes = note_list(starts_c, goals_c)
    starts, goals = starts_c, goals_c

    coord = dict(pos)
    coord[_S] = s
    coord[_G] = g
    adj: dict = {}

    def link(u, v):
        w = math.dist(coord[u], coord[v])
        adj.setdefault(u, []).append((v, w))
        adj.setdefault(v, []).append((u, w))

    for a, b, *_ in segs:
        link(a, b)
    ps_i = pg_i = None
    if starts:
        for n in starts:
            link(_S, n)
    else:
        ps_i, coord[_S] = _nearest_on_edges(s, sub)
        for n in sub[ps_i][:2]:
            link(_S, n)
    if goals:
        for n in goals:
            link(n, _G)
    else:
        pg_i, coord[_G] = _nearest_on_edges(g, sub)
        for n in sub[pg_i][:2]:
            link(_G, n)
    if ps_i is not None and ps_i == pg_i:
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
        return fallback(notes)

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
        "notes": notes,
    }
