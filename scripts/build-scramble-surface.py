"""Derive the bounded pedestrian-green detour surface from the committed Shibuya map."""
import hashlib
import json
from pathlib import Path

from shapely import difference, intersection, normalize, union_all
from shapely.geometry import LineString, Polygon


ROOT = Path(__file__).resolve().parents[1]
sources = {}


def read_source(path):
    data = (ROOT / path).read_bytes()
    sources[path] = hashlib.sha256(data).hexdigest()
    return json.loads(data)


def xy(point):
    return point['x'], point['z']


def polygon(item):
    shell, *holes = [[xy(p) for p in ring] for ring in item['rings']]
    return Polygon(shell, holes)


def main():
    ground = read_source('src/scenarios/data/shibuya-map.json')
    layout = read_source('data/shibuya/layout.json')
    markings = read_source('data/shibuya/road-markings.json')
    stripes = [LineString([xy(m['from']), xy(m['to'])]).buffer(m['width'] / 2, cap_style='flat')
               for m in layout['crosswalks']]
    # Include enough of each bank for a whole body to land beyond a waiting queue.
    bounds = union_all(stripes).convex_hull.buffer(5, join_style='mitre')
    # The source polygons use 0.1 mm coordinates. Snap their common curb before unioning.
    grid = 0.0001
    ground_surface = union_all([polygon(p) for p in ground['roads'] + ground['sidewalks']], grid_size=grid)
    islands = union_all([Polygon(m['points']) for m in markings['surfaces'] if m['kind'] == 'island'])
    surface = normalize(difference(intersection(ground_surface, bounds, grid_size=grid), islands, grid_size=grid))
    polygons = [surface] if surface.geom_type == 'Polygon' else surface.geoms
    output = [{'rings': [[{'x': round(x, 4), 'z': round(z, 4)} for x, z in list(ring.coords)[:-1]]
                         for ring in [p.exterior, *p.interiors]]} for p in polygons]
    path = ROOT / 'src/scenarios/data/scramble-detours.json'
    with path.open('w', encoding='utf-8', newline='\n') as out:
        out.write(json.dumps({'sources': sources, 'polygons': output}, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()
