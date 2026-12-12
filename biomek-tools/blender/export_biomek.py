"""Export the Biomek workstation to GLB and emit the 45 ALP deck positions as JSON.

Run: blender --background <blend> --python export_biomek.py -- <outdir>
"""
import sys, json, re
import bpy
from mathutils import Vector

OUT = sys.argv[sys.argv.index("--") + 1:][0]
scene = bpy.context.scene

def world_bbox(objs):
    lo = Vector((1e18,)*3); hi = Vector((-1e18,)*3); n = 0
    for ob in objs:
        if ob.type != 'MESH':
            continue
        for c in ob.bound_box:
            w = ob.matrix_world @ Vector(c)
            lo = Vector((min(lo[i], w[i]) for i in range(3)))
            hi = Vector((max(hi[i], w[i]) for i in range(3)))
        n += 1
    return lo, hi, n

# ---- 1. ALP deck positions -------------------------------------------------
alps = {}
for ob in scene.objects:
    m = re.fullmatch(r'Biomek ALP (\d+)', ob.name)
    if not m:
        continue
    idx = int(m.group(1))
    members = [ob] + [c for c in ob.children_recursive if c.type == 'MESH']
    lo, hi, n = world_bbox(members)
    if n == 0:
        continue
    alps[idx] = {
        "alp": idx,
        "center": [round(v, 5) for v in ((hi + lo) / 2)],
        "size":   [round(v, 5) for v in (hi - lo)],
        "top_z":  round(hi.z, 5),
        "meshes": n,
    }

ordered = [alps[k] for k in sorted(alps)]
print(f"ALPs found: {len(ordered)}")

# infer the grid from the centres
xs = sorted({round(a["center"][0], 3) for a in ordered})
ys = sorted({round(a["center"][1], 3) for a in ordered})
def cluster(vals, tol=0.02):
    out = []
    for v in vals:
        if not out or abs(v - out[-1][-1]) > tol:
            out.append([v])
        else:
            out[-1].append(v)
    return [sum(g)/len(g) for g in out]
cols, rows = cluster(xs), cluster(ys)
print(f"grid: {len(cols)} columns x {len(rows)} rows")
if len(cols) > 1:
    print("column pitch (mm):", [round((cols[i+1]-cols[i])*1000, 1) for i in range(len(cols)-1)])
if len(rows) > 1:
    print("row pitch (mm):", [round((rows[i+1]-rows[i])*1000, 1) for i in range(len(rows)-1)])

for a in ordered:
    cx, cy = a["center"][0], a["center"][1]
    a["col"] = min(range(len(cols)), key=lambda i: abs(cols[i]-cx)) + 1
    a["row"] = min(range(len(rows)), key=lambda i: abs(rows[i]-cy)) + 1

deck_col = bpy.data.collections['Biomek i7 liquid handler']
d_lo, d_hi, _ = world_bbox(deck_col.all_objects)
s_lo, s_hi, _ = world_bbox(scene.objects)

meta = {
    "source": "NUS_Biofoundry_Workstation.blend",
    "units": "metres",
    "caveat": "Photo-based reconstruction. Dimensions and some device identities are approximate.",
    "scene_bbox": {"min": [round(v,4) for v in s_lo], "max": [round(v,4) for v in s_hi]},
    "biomek_bbox": {"min": [round(v,4) for v in d_lo], "max": [round(v,4) for v in d_hi]},
    "grid": {"columns": len(cols), "rows": len(rows),
             "column_x": [round(v,4) for v in cols], "row_y": [round(v,4) for v in rows]},
    "alps": ordered,
}
with open(f"{OUT}/alp_positions.json", "w", encoding="utf-8") as fh:
    json.dump(meta, fh, indent=1)
print("wrote alp_positions.json")

# ---- 2. GLB exports --------------------------------------------------------
def export(path, objs=None):
    bpy.ops.object.select_all(action='DESELECT')
    if objs is None:
        use_sel = False
    else:
        for ob in objs:
            try: ob.select_set(True)
            except Exception: pass
        use_sel = True
    bpy.ops.export_scene.gltf(filepath=path, export_format='GLB',
                              use_selection=use_sel, export_apply=True,
                              export_cameras=False, export_lights=False)
    print("exported", path)

export(f"{OUT}/workstation.glb")
export(f"{OUT}/biomek_deck.glb", [o for o in deck_col.all_objects if o.type == 'MESH'])
print("=== DONE ===")
