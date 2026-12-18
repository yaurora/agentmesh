precision highp float;

/** @resolution */
uniform vec2 resolution;
/** @time */
uniform float seconds;
/** @label Pulse color
 * @color
 * @default #22D3EE
 */
uniform vec3 tint;

void main() {
  vec2 p = (gl_FragCoord.xy / resolution - 0.5) * vec2(238.0, 140.0);
  // Signed distance from the 182 x 84 node with 13 px corners.
  vec2 q = abs(p) - vec2(78.0, 29.0);
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 13.0;
  float phase = fract(seconds / 2.0 + 0.25);
  float edge = abs(d - (2.0 + 23.0 * phase));
  float ring = (1.0 - smoothstep(0.4, 1.7, edge)) * (1.0 - phase);
  float glow = exp(-max(d, 0.0) / 9.0) * (0.22 + 0.11 * sin(6.283185 * phase));
  float alpha = (glow + 0.65 * ring) * smoothstep(-0.5, 0.5, d);
  gl_FragColor = vec4(tint * alpha, alpha);
}
