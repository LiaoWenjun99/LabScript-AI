"""Re-export the Biomek i7 WITH its empties, so the arm X / pod Y / head Z rig survives.

Run: blender --background <blend> --python export_rig.py -- <outdir>
"""
import sys, json
import bpy
from mathutils import Vector

OUT = sys.argv[sys.argv.index("--") + 1:][0]
scene = bpy.context.scene
col = bpy.data.collections['Biomek i7 liquid handler']

def wbox(objs):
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

print("=== rig report ===")
print("actions in file:", [a.name for a in bpy.data.actions])
rig = {}
for name in ("Biomek arm X", "Biomek MC pod Y", "Biomek MC96 head Z"):
    ob = bpy.data.objects.get(name)
    if ob is None:
        print(f"  MISSING {name!r}")
        continue
    kids = [c for c in ob.children_recursive if c.type == 'MESH']
    lo, hi, n = wbox(kids)
    print(f"  {name!r} type={ob.type} loc={[round(v,4) for v in ob.location]} "
          f"parent={ob.parent.name if ob.parent else None} meshes={n}")
    print(f"      subtree world bbox  min={[round(v,4) for v in lo]} max={[round(v,4) for v in hi]}")
    print(f"      constraints={[c.type for c in ob.constraints]} anim={ob.animation_data is not None}")
    rig[name] = {
        "rest_location": [round(v, 5) for v in ob.location],
        "world_matrix_translation": [round(v, 5) for v in ob.matrix_world.translation],
        "subtree_bbox": {"min": [round(v,5) for v in lo], "max": [round(v,5) for v in hi]},
        "meshes": n,
    }
# head tip plane: lowest z of the head subtree (where tips end)
h = bpy.data.objects.get("Biomek MC96 head Z")
if h:
    lo, hi, _ = wbox([c for c in h.children_recursive if c.type == 'MESH'])
    print(f"  head subtree spans z {round(lo.z,4)} .. {round(hi.z,4)}")

# deck top for reference
dlo, dhi, _ = wbox(col.all_objects)
print("  i7 bbox:", [round(v,4) for v in dlo], [round(v,4) for v in dhi])
rig["_i7_bbox"] = {"min": [round(v,5) for v in dlo], "max": [round(v,5) for v in dhi]}
rig["_note"] = ("Rig found in NUS_Biofoundry_Workstation.blend: 'Biomek arm X' "
                "> 'Biomek MC pod Y' > 'Biomek MC96 head Z'. Blender axes: X=left/right, "
                "Y=front/back, Z=up. glTF export maps to x, -z, y.")
with open(f"{OUT}/rig.json", "w", encoding="utf-8") as fh:
    json.dump(rig, fh, indent=1)
print("wrote rig.json")

# ---- export, keeping empties so the rig nodes survive ----------------------
bpy.ops.object.select_all(action='DESELECT')
kept = 0
for ob in col.all_objects:
    try:
        ob.select_set(True); kept += 1
    except Exception:
        pass
print("selected objects (all types):", kept)
bpy.ops.export_scene.gltf(filepath=f"{OUT}/biomek_deck.glb", export_format='GLB',
                          use_selection=True, export_apply=True,
                          export_cameras=False, export_lights=False)
print("=== DONE ===")
