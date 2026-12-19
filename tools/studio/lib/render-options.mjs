/** Render options as the Studio render button sends them for a project, so a
 * render from the kit matches one from the app: captions burned into the MP4,
 * the project's saved caption settings, kinetic captions for a Shorts project,
 * 60 fps and music. Anything in `overrides` wins. */
export function renderOptions(project, overrides = {}) {
  const captions = project?.caption_settings || {};
  const shorts = Boolean(project?.presentation?.shorts?.enabled);
  return {
    render_profile: "final",
    fps: 60,
    burn_captions: true,
    caption_position: captions.position || "adaptive",
    caption_size: captions.size || "medium",
    caption_style: captions.style || (shorts ? "kinetic" : "cinematic"),
    editing_quality: project?.editing_settings?.quality || "cinematic",
    use_music: true,
    ...overrides,
  };
}
