"""Export only the Biomek deck tray (below the gantry) as GLB."""
import sys, bpy
from mathutils import Vector
OUT = sys.argv[sys.argv.index("--")+1:][0]
Z_CUT = float(sys.argv[sys.argv.index("--")+1:][1])
scene = bpy.context.scene
col = bpy.data.collections['Biomek i7 liquid handler']
def zmin(ob): return min((ob.matrix_world @ Vector(c)).z for c in ob.bound_box)
keep = [o for o in col.all_objects if o.type=='MESH' and zmin(o) <= Z_CUT]
print(f"keeping {len(keep)} of {len([o for o in col.all_objects if o.type=='MESH'])} meshes below z={Z_CUT}")
bpy.ops.object.select_all(action='DESELECT')
for o in keep:
    try: o.select_set(True)
    except Exception: pass
bpy.ops.export_scene.gltf(filepath=OUT, export_format='GLB', use_selection=True,
                          export_apply=True, export_cameras=False, export_lights=False)
print("exported", OUT)
