// GLSL ソース中の iTime の使われ方から、動画として書き出すのに良さそうな
// 長さ(秒)を推定する。
//
// 考え方: sin(iTime*c+...) / cos(iTime*c+...) は周期 2π/|c| 、
// mod(iTime*c, m) は周期 m/|c| で元に戻る。ソース中に出てくる
// iTime の係数(float t = iTime*0.5; のような1段階のエイリアスも追跡)を
// 集めて、その中で最も遅い(周期が長い)成分の周期を「自然な長さ」とみなす。
//
// 注意: これはあくまでヒューリスティックな推定。fbm/ノイズやレイマーチを
// 使うシェーダーは数学的に厳密な周期を持たないことが多く、このツールだけで
// 完全なシームレスループを保証することはできない。実際のループの継ぎ目を
// 目立たなくするのは build-movies.mjs 側のクロスフェード処理が担っている。
const TWO_PI = Math.PI * 2;
const DEFAULT_SECONDS = 15;
const MIN_SECONDS = 8;
const MAX_SECONDS = 20;

function collectDirectCoefficients(source, name) {
  const coeffs = [];
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `iTime * 0.5`, `t*2.0` 等
  for (const m of source.matchAll(new RegExp(`\\b${escaped}\\s*\\*\\s*([0-9]*\\.?[0-9]+)`, "g"))) {
    coeffs.push(parseFloat(m[1]));
  }
  // `0.5 * iTime`, `2.0 * t` 等 (逆順)
  for (const m of source.matchAll(new RegExp(`([0-9]*\\.?[0-9]+)\\s*\\*\\s*\\b${escaped}\\b`, "g"))) {
    coeffs.push(parseFloat(m[1]));
  }
  // 係数なしでそのまま使われている場合 (係数 1 とみなす)
  if (new RegExp(`\\b${escaped}\\b`).test(source)) coeffs.push(1);
  return coeffs;
}

function collectAliases(source) {
  // float t = iTime * 0.5;  /  float t = iTime;
  const aliases = [];
  const re = /\b(?:float|highp\s+float|mediump\s+float)\s+(\w+)\s*=\s*iTime\s*(?:\*\s*([0-9]*\.?[0-9]+))?\s*[;+\-]/g;
  for (const m of source.matchAll(re)) {
    aliases.push({ name: m[1], factor: m[2] ? parseFloat(m[2]) : 1 });
  }
  return aliases;
}

function collectModPeriods(source, names) {
  // mod(iTime * 0.4 + x, 1.2) / mod(t, 3.0) 等 → 周期 = modulus / |coeff|
  const periods = [];
  for (const name of names) {
    const escaped = name.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`mod\\s*\\(\\s*${escaped}\\b(?:\\s*\\*\\s*([0-9]*\\.?[0-9]+))?[^,]*,\\s*([0-9]*\\.?[0-9]+)\\s*\\)`, "g");
    for (const m of source.matchAll(re)) {
      const localCoeff = m[1] ? parseFloat(m[1]) : 1;
      const modulus = parseFloat(m[2]);
      const effectiveCoeff = localCoeff * name.factor;
      if (effectiveCoeff > 0 && modulus > 0) periods.push(modulus / effectiveCoeff);
    }
  }
  return periods;
}

export function estimateLoopDurationSeconds(glslSource, { fallback = DEFAULT_SECONDS } = {}) {
  if (!glslSource || !glslSource.includes("iTime")) return fallback;

  const aliases = collectAliases(glslSource);
  const timeNames = [{ name: "iTime", factor: 1 }, ...aliases];

  const angularPeriods = [];
  for (const { name, factor } of timeNames) {
    for (const coeff of collectDirectCoefficients(glslSource, name)) {
      const effective = coeff * factor;
      if (effective > 0) angularPeriods.push(TWO_PI / effective);
    }
  }
  const modPeriods = collectModPeriods(glslSource, timeNames);

  const periods = [...angularPeriods, ...modPeriods].filter((p) => Number.isFinite(p) && p > 0.05 && p < 600);
  if (!periods.length) return fallback;

  // 最も遅い(周期が長い)成分を「その絵の自然な一巡」とみなす。
  const dominant = Math.max(...periods);
  const rounded = Math.round(dominant);
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, rounded || fallback));
}
