import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE_COLORS, customAccent, normalizeAccent, customTheme } from '../../src/ui/appearance.ts';
import { WelcomeSnowField } from '../../src/ui/welcome-snow.ts';

test('custom accent input accepts hex and leaves invalid values unapplied', () => {
  assert.equal(normalizeAccent(' #aBc '), '#aabbcc');
  for (const value of ['', '#12', '#abcd', 'red', '#ffgg00', 'url(x)']) assert.equal(customAccent(value), null);
});

test('extreme custom colors remain readable on both selected panel surfaces', () => {
  const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const luminance = (rgb: number[]) => rgb.map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [.2126, .7152, .0722][i], 0);
  for (const color of ['#000000', '#ffffff', '#ffff00', '#0000ff', '#ff0000', '#00ff00', '#808080']) {
    const accent = customAccent(color)!;
    assert.equal(accent.color, color);
    for (const [variant, surface] of [[accent.light, '#f0f1f3'], [accent.dark, '#27292e']]) {
      const foreground = rgb(variant), panel = rgb(surface);
      const selected = panel.map((c, i) => c * .85 + foreground[i] * .15);
      const a = luminance(foreground), b = luminance(selected);
      assert.ok((Math.max(a,b) + .05) / (Math.min(a,b) + .05) >= 4.5, `${color} on ${surface}`);
    }
  }
});


test('custom base palettes keep reading layers and accent selections readable for extreme seeds', () => {
  const l = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
  const ratio = (a: string, b: string) => (Math.max(l(a), l(b)) + .05) / (Math.min(l(a), l(b)) + .05);
  assert.equal(new Set(BASE_COLORS.map(c => c.color)).size, 12);
  for (const seed of ['#000000', '#ffffff', '#ffff00', '#0000ff', '#ff0000', '#00ff00', '#808080', ...BASE_COLORS.map(c => c.color)]) {
    const palette = customTheme(seed)!;
    assert.equal(palette.color, seed);
    assert.notEqual(palette.colors.surface, palette.colors.panel);
    for (const bg of ['surface', 'panel', 'table', 'group', 'hover', 'input', 'preview', 'viewport'] as const) {
      for (const fg of ['text', 'secondary', 'subtle'] as const) assert.ok(ratio(palette.colors[fg], palette.colors[bg]) >= 4.5, `${seed}: ${fg} on ${bg}`);
      for (const accent of ['#007aff', '#000000', '#ffffff', '#ff0000']) assert.ok(ratio(palette.accent(accent), palette.colors[bg]) >= 4.5, `${seed}: ${accent} on ${bg}`);
    }
  }
  for (const bad of ['red', '#oops', 'url(x)', '']) assert.equal(customTheme(bad), null);
});

test('welcome snow field stays bounded, tapers at edges, accumulates naturally and survives resize', () => {
  const snow = new WelcomeSnowField(42);
  snow.resize(0, 0);
  assert.equal(snow.count, 0);
  assert.equal(snow.cols, 0);

  snow.resize(960, 640);
  assert.ok(snow.count >= 32 && snow.count <= 84, `bounded flake budget: ${snow.count}`);
  assert.ok(snow.driftAt(0) < 0.5 && snow.driftAt(960) < 0.5, 'snowbank tapers smoothly at edges');
  const initialMid = snow.driftAt(480);
  assert.ok(initialMid > 1.5 && initialMid < snow.maxDrift, `seeded baseline drift: ${initialMid}`);
  let initialSum = 0;
  for (let i = 0; i < snow.cols; i++) initialSum += snow.drift[i];
  const initialMean = initialSum / snow.cols;

  // Simulate ~40 seconds of gentle snowfall at 30 fps.
  for (let i = 0; i < 1200; i++) snow.step(1 / 30);
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < snow.cols; i++) {
    const v = snow.drift[i];
    assert.ok(Number.isFinite(v) && v >= 0 && v <= snow.maxDrift + 1e-4, `drift[${i}]=${v} stays within cap`);
    if (v > peak) peak = v;
    sum += v;
  }
  const meanAfter = sum / snow.cols;
  assert.ok(meanAfter > initialMean + 0.6, `accumulated snow grows over time (${initialMean.toFixed(2)} -> ${meanAfter.toFixed(2)})`);
  assert.ok(peak <= snow.maxDrift + 1e-4, `peak drift stays bounded (${peak.toFixed(2)} <= ${snow.maxDrift})`);

  const beforeResizeMid = snow.driftAt(480);
  // Repeated horizontal resizes (e.g. toggling sidebars) must preserve snowdrift height.
  for (const w of [720, 960, 680, 960]) snow.resize(w, 640);
  assert.ok(snow.driftAt(480) > beforeResizeMid * 0.9, `horizontal resize preserves snowdrift height (${beforeResizeMid.toFixed(2)} -> ${snow.driftAt(480).toFixed(2)})`);

  snow.resize(480, 400);
  assert.ok(snow.count >= 32 && snow.count <= 84);
  assert.ok(snow.driftAt(240) > 1 && snow.driftAt(240) <= snow.maxDrift + 1e-4);
  assert.ok(snow.driftAt(0) < 0.5 && snow.driftAt(480) < 0.5);
});
