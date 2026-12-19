"""Geometry diagram shot for Art Minds, rendered by Blender from a JSON scene.

Run (Blender 4.2+ / 5.x, Eevee):
  blender --background --factory-startup --python tools/blender/geometry_diagram.py -- scene.json out_dir [--still FRAME]

The shot explains a painting's geometry with plain shapes only (boxes, planes,
figures as capsules, sight lines, labels) and, optionally, the painting itself
as a flat textured plane that fades out as the camera leaves it. Nothing is
modelled to look painted: the diagram must read as a diagram, never as a
reconstruction of the painted world, and its source (e.g. "after Malcolm Park,
2000") belongs in the scene's caption.

Scene JSON (units are metres, x right, y away from the viewer, z up):
  resolution [w, h], fps, frames,
  painting: {image, center [x,y,z], width, fade: [start_frame, end_frame]}   optional
  floor: {size, step}                                                         optional grid
  boxes: [{name, center, size, color}], planes: [{name, center, size [w,h], rotation_deg [x,y,z], color, alpha}],
  figures: [{name, at [x,y], height, color}],
  lines: [{from, to, color, radius, appear: [start, end]}],
  labels: [{text, at, size, color, appear: [start, end]}],
  camera: {lens, keys: [{frame, location, look_at}]}
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Vector


def _args() -> tuple[dict, Path, int | None]:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if len(argv) < 2:
        raise SystemExit("usage: blender --background --python geometry_diagram.py -- scene.json out_dir [--still FRAME]")
    still = int(argv[argv.index("--still") + 1]) if "--still" in argv else None
    scene_file = Path(argv[0])
    spec = json.loads(scene_file.read_text(encoding="utf-8"))
    spec["_base"] = str(scene_file.parent)
    return spec, Path(argv[1]), still


def _emission(name: str, color: list[float], strength: float = 1.0, alpha: float = 1.0) -> bpy.types.Material:
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    nodes.clear()
    out = nodes.new("ShaderNodeOutputMaterial")
    emit = nodes.new("ShaderNodeEmission")
    emit.inputs["Color"].default_value = (*color[:3], 1.0)
    emit.inputs["Strength"].default_value = strength
    if alpha < 1.0:
        mix = nodes.new("ShaderNodeMixShader")
        clear = nodes.new("ShaderNodeBsdfTransparent")
        mix.inputs["Fac"].default_value = alpha
        links.new(clear.outputs[0], mix.inputs[1])
        links.new(emit.outputs[0], mix.inputs[2])
        links.new(mix.outputs[0], out.inputs["Surface"])
    else:
        links.new(emit.outputs[0], out.inputs["Surface"])
    return material


def _matte(name: str, color: list[float]) -> bpy.types.Material:
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    bsdf = material.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (*color[:3], 1.0)
    bsdf.inputs["Roughness"].default_value = .8
    return material


def _appear(obj: bpy.types.Object, window: list[int] | None) -> None:
    """Grow an object from nothing over [start, end] frames (scale keyframes)."""
    if not window:
        return
    start, end = window
    target = obj.scale.copy()
    obj.scale = (1e-4, 1e-4, 1e-4)
    obj.keyframe_insert("scale", frame=start)
    obj.scale = target
    obj.keyframe_insert("scale", frame=end)


def _look(obj: bpy.types.Object, target: list[float]) -> None:
    direction = Vector(target) - obj.location
    obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def _painting(spec: dict) -> None:
    info = spec.get("painting")
    if not info:
        return
    image = bpy.data.images.load(str(Path(spec["_base"]) / info["image"]))
    w, h = image.size
    width = float(info["width"])
    bpy.ops.mesh.primitive_plane_add(size=1, location=info["center"], rotation=(math.radians(90), 0, 0))
    plane = bpy.context.object
    plane.name = "Painting"
    plane.scale = (width, width * h / w, 1)
    material = bpy.data.materials.new("PaintingTexture")
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    nodes.clear()
    out, tex = nodes.new("ShaderNodeOutputMaterial"), nodes.new("ShaderNodeTexImage")
    emit, clear, mix = nodes.new("ShaderNodeEmission"), nodes.new("ShaderNodeBsdfTransparent"), nodes.new("ShaderNodeMixShader")
    tex.image = image
    links.new(tex.outputs["Color"], emit.inputs["Color"])
    links.new(clear.outputs[0], mix.inputs[1])
    links.new(emit.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], out.inputs["Surface"])
    fade = info.get("fade")
    if fade:
        fac = mix.inputs["Fac"]
        fac.default_value = 1.0
        fac.keyframe_insert("default_value", frame=fade[0])
        fac.default_value = float(info.get("fade_to", 0.0))
        fac.keyframe_insert("default_value", frame=fade[1])
    else:
        mix.inputs["Fac"].default_value = 1.0
    plane.data.materials.append(material)


def _floor(spec: dict) -> None:
    info = spec.get("floor")
    if not info:
        return
    size, step = float(info.get("size", 12)), float(info.get("step", .5))
    cuts = max(1, int(size / step) - 1)
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=cuts + 1, y_subdivisions=cuts + 1, size=size, location=info.get("center", (0, 0, 0)))
    grid = bpy.context.object
    grid.name = "FloorGrid"
    modifier = grid.modifiers.new("Wire", "WIREFRAME")
    modifier.thickness = float(info.get("thickness", .012))
    grid.data.materials.append(_emission("Grid", info.get("color", [.25, .3, .36]), .6))


def _line(start: list[float], end: list[float], color: list[float], radius: float, name: str) -> bpy.types.Object:
    a, b = Vector(start), Vector(end)
    direction = b - a
    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=radius, depth=direction.length, location=a)
    rod = bpy.context.object
    rod.name = name
    rod.rotation_euler = direction.to_track_quat("Z", "Y").to_euler()
    # Shift the cylinder so it starts at `a` and grows towards `b` when scaled in.
    rod.location = a + direction / 2
    rod.data.materials.append(_emission(f"{name}-glow", color, 1.4))
    return rod


def build(spec: dict) -> bpy.types.Scene:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    for engine in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        try:
            scene.render.engine = engine
            break
        except TypeError:
            continue
    w, h = spec.get("resolution", [1080, 1920])
    scene.render.resolution_x, scene.render.resolution_y = int(w), int(h)
    scene.render.fps = int(spec.get("fps", 30))
    scene.frame_start, scene.frame_end = 1, int(spec.get("frames", 180))
    scene.view_settings.view_transform = "Standard"
    world = bpy.data.worlds.new("Wall")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (*spec.get("background", [.018, .02, .024]), 1)
    scene.world = world

    _painting(spec)
    _floor(spec)
    for box in spec.get("boxes", []):
        bpy.ops.mesh.primitive_cube_add(size=1, location=box["center"])
        obj = bpy.context.object
        obj.name = box["name"]
        obj.scale = box["size"]
        obj.data.materials.append(_emission(box["name"], box.get("color", [.8, .8, .8]), .35, box.get("alpha", .55)))
        _appear(obj, box.get("appear"))
    for plane in spec.get("planes", []):
        bpy.ops.mesh.primitive_plane_add(size=1, location=plane["center"], rotation=[math.radians(v) for v in plane.get("rotation_deg", [90, 0, 0])])
        obj = bpy.context.object
        obj.name = plane["name"]
        obj.scale = (plane["size"][0], plane["size"][1], 1)
        obj.data.materials.append(_emission(plane["name"], plane.get("color", [.6, .75, .9]), .5, plane.get("alpha", .35)))
        _appear(obj, plane.get("appear"))
    for figure in spec.get("figures", []):
        height = float(figure.get("height", 1.7))
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=height * .12, depth=height * .78, location=(*figure["at"], height * .39))
        body = bpy.context.object
        body.name = figure["name"]
        bpy.ops.mesh.primitive_uv_sphere_add(radius=height * .085, location=(*figure["at"], height * .88))
        head = bpy.context.object
        head.name = f"{figure['name']}-head"
        material = _matte(figure["name"], figure.get("color", [.75, .75, .78]))
        for part in (body, head):
            part.data.materials.append(material)
            _appear(part, figure.get("appear"))
    for index, line in enumerate(spec.get("lines", [])):
        rod = _line(line["from"], line["to"], line.get("color", [1, .78, .25]), float(line.get("radius", .018)), f"Line{index}")
        window = line.get("appear")
        if window:
            # Grow along the line from its start: scale the rod's length and slide its centre.
            a, b = Vector(line["from"]), Vector(line["to"])
            rod.scale = (1, 1, 1e-4)
            rod.location = a
            rod.keyframe_insert("scale", frame=window[0]); rod.keyframe_insert("location", frame=window[0])
            rod.scale = (1, 1, 1)
            rod.location = a + (b - a) / 2
            rod.keyframe_insert("scale", frame=window[1]); rod.keyframe_insert("location", frame=window[1])

    bpy.ops.object.camera_add()
    camera = bpy.context.object
    scene.camera = camera
    camera.data.lens = float(spec["camera"].get("lens", 35))
    camera.data.sensor_fit = "VERTICAL" if h > w else "HORIZONTAL"
    for key in spec["camera"]["keys"]:
        camera.location = key["location"]
        _look(camera, key["look_at"])
        camera.keyframe_insert("location", frame=key["frame"])
        camera.keyframe_insert("rotation_euler", frame=key["frame"])

    for index, label in enumerate(spec.get("labels", [])):
        curve = bpy.data.curves.new(f"Label{index}", type="FONT")
        curve.body = label["text"]
        curve.align_x, curve.align_y = "CENTER", "BOTTOM"
        curve.size = float(label.get("size", .22))
        text = bpy.data.objects.new(f"Label{index}", curve)
        scene.collection.objects.link(text)
        text.location = label["at"]
        text.data.materials.append(_emission(f"Label{index}", label.get("color", [1, 1, 1]), 1.0))
        constraint = text.constraints.new("TRACK_TO")
        constraint.target, constraint.track_axis, constraint.up_axis = camera, "TRACK_Z", "UP_Y"
        _appear(text, label.get("appear"))

    bpy.ops.object.light_add(type="AREA", location=(2, -4, 6))
    bpy.context.object.data.energy = 900
    bpy.context.object.data.size = 6
    return scene


def main() -> None:
    spec, out_dir, still = _args()
    out_dir.mkdir(parents=True, exist_ok=True)
    scene = build(spec)
    if still is not None:
        scene.frame_set(still)
        scene.render.image_settings.file_format = "PNG"
        scene.render.filepath = str(out_dir / f"still-{still:04d}.png")
        bpy.ops.render.render(write_still=True)
        return
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = str(out_dir / "frame-")
    bpy.ops.render.render(animation=True)


if __name__ == "__main__":
    main()
