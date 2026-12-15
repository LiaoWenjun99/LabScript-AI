# Regenerating the viewer's geometry

The three `.glb` files the viewer loads are **not committed** — together they are
~49 MB of exported geometry, and this repository deliberately keeps bulk out
(see the "Local bulk" block in `.gitignore`). They are derived files; these
scripts are the derivation.

Source: `NUS_Biofoundry_3D_Model/NUS_Biofoundry_Workstation.blend`, supplied with
LabScript-AI. Its own guide says *"Photo-based layout. Dimensions and some device
identities are approximate."* That caveat propagates to everything below.

```sh
BLEND=NUS_Biofoundry_3D_Model/NUS_Biofoundry_Workstation.blend
OUT=biomek-viewer

# whole workstation + the 45 ALP deck positions -> workstation.glb, alp_positions.json
blender --background "$BLEND" --python biomek-tools/blender/export_biomek.py -- "$OUT"

# the i7 again, keeping its empties, so the arm X / pod Y / head Z rig survives
# the round trip -> biomek_deck.glb, rig.json
blender --background "$BLEND" --python biomek-tools/blender/export_rig.py -- "$OUT"

# just the deck tray below the gantry, for the deck-only view. This one takes a
# FILE path, not a directory, plus the z height to cut the gantry off at (in the
# .blend's metres); raise the cut until the tray is whole and the gantry is gone.
blender --background "$BLEND" --python biomek-tools/blender/export_deckplate.py \
        -- "$OUT/biomek_deckplate.glb" 1.05
```

Note that `export_rig.py` rewrites `biomek_deck.glb` over the copy
`export_biomek.py` just wrote. That is deliberate and the order matters: the
viewer needs the version that kept its empties, or the pod rig has nothing to
bind to.

`alp_positions.json` and `rig.json` **are** committed, because they are small and
because the simulator's deck↔model frame is built from them. Re-exporting should
reproduce them; if it does not, the frame has moved and
`biomek-viewer/workcell_nus.json → calibration` needs re-checking against
`biomek-tools/check_arm.mjs`.

The arm is exempted from the viewer's per-axis scenery fit and drawn at uniform
scale — see `unsquashArm` in `viewer.js` and JOURNAL §11.

The arm's **shells** are no longer the `.blend`'s at all. The supplied model has
no PreciseFlex in it, only a labelled stand-in (54 meshes, seven of them printed
lettering), plus a second photo-traced column parented to the enclosure instead
of to the arm. `viewer.js → rebuildArm` hides both and draws
`biomek-viewer/pf400.js` in their place. That means a re-export does **not** have
to preserve the arm's own meshes — but it must preserve the joint *empties*
(`pf400__root`, `pf400__j1_z … j4_wrist`, `pf400__tcp`), because both the
kinematics and the rebuilt shells hang off them. See JOURNAL §12.

Nothing here changes the `.blend`; all three scripts are read-only on it.
