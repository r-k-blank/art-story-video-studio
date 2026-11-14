// Shared effect math keeps the editor and rendered video visually consistent.
const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, Number(value)));

export const EFFECT_PRESETS = Object.freeze({
  gentle: { background_saturation: .35, background_darkness: .04, edge_feather: 4, fade_seconds: .55 },
  balanced: { background_saturation: .15, background_darkness: .08, edge_feather: 4, fade_seconds: .45 },
  dramatic: { background_saturation: 0, background_darkness: .16, edge_feather: 4, fade_seconds: .4 },
});

export function effectStrength(effect, time) {
  const start = Number(effect.start_seconds), end = Number(effect.end_seconds);
  const duration = end - start;
  if (!(duration > 0) || time <= start || time >= end) return 0;
  const fade = Math.min(duration / 2, Math.max(.01, Number(effect.fade_seconds ?? .45)));
  const t = clamp(Math.min((time - start) / fade, (end - time) / fade));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

export function suggestEffectTiming(playhead, duration, phrase = null) {
  const total = Math.max(.1, Number(duration) || 30);
  const phraseStart = phrase && Number.isFinite(Number(phrase.start)) ? Number(phrase.start) : Number(playhead) || 0;
  const phraseEnd = phrase && Number.isFinite(Number(phrase.end)) ? Number(phrase.end) : phraseStart + 3;
  const length = Math.min(total, 4, Math.max(2.4, phraseEnd - phraseStart + (phrase ? .16 : 0)));
  const start = clamp(phraseStart - (phrase ? .06 : 0), 0, Math.max(0, total - length));
  return { start_seconds: Number(start.toFixed(2)), end_seconds: Number(Math.min(total, start + length).toFixed(2)) };
}

/** Mutates RGBA artwork pixels. Masks are output-sized RGBA arrays with alpha coverage. */
export function compositeEffectPixels(pixels, layers) {
  if (!layers.length) return pixels;
  const maximum = Math.max(...layers.map((layer) => layer.strength));
  if (!(maximum > 0)) return pixels;
  const prepared = layers.map((layer) => ({ ...layer, protection: layer.strength / maximum }));
  const desaturation = Math.max(...layers.map(({ effect, strength }) => clamp(1 - Number(effect.background_saturation ?? .15)) * strength));
  const darkness = Math.max(...layers.map(({ effect, strength }) => clamp(effect.background_darkness ?? .08, 0, .65) * strength));
  const singleMask = prepared.length === 1 ? prepared[0].mask : null;
  for (let index = 0; index < pixels.length; index += 4) {
    let protectedAmount = singleMask ? singleMask[index + 3] / 255 : 0;
    if (!singleMask) for (const layer of prepared) protectedAmount = Math.max(protectedAmount, layer.mask[index + 3] / 255 * layer.protection);
    const outside = 1 - protectedAmount;
    const gray = Math.round(pixels[index] * .299 + pixels[index + 1] * .587 + pixels[index + 2] * .114);
    const saturationMix = outside * desaturation;
    const brightness = 1 - outside * darkness;
    pixels[index] = (pixels[index] + (gray - pixels[index]) * saturationMix) * brightness;
    pixels[index + 1] = (pixels[index + 1] + (gray - pixels[index + 1]) * saturationMix) * brightness;
    pixels[index + 2] = (pixels[index + 2] + (gray - pixels[index + 2]) * saturationMix) * brightness;
  }
  return pixels;
}
