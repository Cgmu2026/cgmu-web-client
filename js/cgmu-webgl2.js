/**
 * cgmu-webgl2.js
 * Transparent WebGL2 Frost & Gold Ember Particle Overlay (OpenGL ES 3.0 parity)
 * layered cleanly above the official CGMU Frost Citadel banner, plus MU .OZJ/.OZT decoders.
 */

const BG_VS = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const BG_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform float uTime;
uniform vec2 uRes;
out vec4 fragColor;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / min(uRes.x, uRes.y);
  vec3 col = vec3(0.0);
  float alpha = 0.0;

  // Drifting ice-blue frost snow & warm golden arcane sparks
  for (int i = 0; i < 36; i++) {
    float fi = float(i);
    float s = hash(vec2(fi, fi * 1.91));
    bool isGold = mod(fi, 3.0) < 0.5;
    float speed = 0.035 + 0.045 * fract(s * 7.13);
    float y = isGold
      ? (fract(s + uTime * speed) * 1.9 - 0.95)
      : (0.95 - fract(s + uTime * speed) * 1.9);
    float x = (fract(s * 17.3) - 0.5) * 2.4 + sin(uTime * 0.65 + fi) * 0.07;
    float d = length(uv - vec2(x, y));
    float radius = isGold ? 0.015 : 0.011;
    float glow = smoothstep(radius, 0.001, d) * (0.45 + 0.55 * sin(uTime * 2.4 + fi * 1.7));
    vec3 tint = isGold ? vec3(1.0, 0.80, 0.38) : vec3(0.58, 0.84, 1.0);
    col += tint * glow * 0.85;
    alpha = max(alpha, glow * 0.72);
  }

  fragColor = vec4(col, alpha);
}`;

export async function decodeMuOzj(ozjBytes) {
  const u8 = ozjBytes instanceof Uint8Array ? ozjBytes : new Uint8Array(ozjBytes);
  let offset = 24;
  if (u8.length > 26 && !(u8[24] === 0xFF && u8[25] === 0xD8)) {
    offset = -1;
    for (let i = 0; i < Math.min(64, u8.length - 1); i++) {
      if (u8[i] === 0xFF && u8[i + 1] === 0xD8) { offset = i; break; }
    }
    if (offset < 0) throw new Error('Invalid OZJ: JPEG SOI marker not found');
  }
  const blob = new Blob([u8.subarray(offset)], { type: 'image/jpeg' });
  return createImageBitmap(blob);
}

export function decodeMuOzt(oztBytes) {
  const u8 = oztBytes instanceof Uint8Array ? oztBytes : new Uint8Array(oztBytes);
  if (u8.length < 22) throw new Error('OZT too small');
  const tga = u8.subarray(4);
  const idLen = tga[0];
  const imgType = tga[2];
  const width = tga[12] | (tga[13] << 8);
  const height = tga[14] | (tga[15] << 8);
  const bpp = tga[16];
  const desc = tga[17];
  if (imgType !== 2 || (bpp !== 32 && bpp !== 24)) {
    throw new Error(`Unsupported OZT TGA format (type=${imgType}, bpp=${bpp})`);
  }
  const bytesPerPx = bpp / 8;
  const pixelStart = 18 + idLen;
  const rgba = new Uint8Array(width * height * 4);
  const topOrigin = (desc & 0x20) !== 0;

  for (let y = 0; y < height; y++) {
    const dstY = topOrigin ? y : (height - 1 - y);
    for (let x = 0; x < width; x++) {
      const si = pixelStart + (y * width + x) * bytesPerPx;
      const di = (dstY * width + x) * 4;
      rgba[di + 0] = tga[si + 2];
      rgba[di + 1] = tga[si + 1];
      rgba[di + 2] = tga[si + 0];
      rgba[di + 3] = bytesPerPx === 4 ? tga[si + 3] : 255;
    }
  }
  return { width, height, rgba };
}

export class CgmuWebGL2Viewport {
  constructor(canvas, onFps = () => {}) {
    this.canvas = canvas;
    this.onFps = onFps;
    this.gl = null;
    this.program = null;
    this.vao = null;
    this.running = false;
    this.rafId = 0;
    this.rendererInfo = 'Unavailable';
    this.frames = 0;
    this.lastFpsTime = performance.now();
  }

  init() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: false,
      antialias: true,
      depth: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not supported by this browser.');
    this.gl = gl;

    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.rendererInfo = dbg
      ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh));
      }
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, BG_VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, BG_FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog));
    }
    this.program = prog;
    this.vao = gl.createVertexArray();
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    return this.rendererInfo;
  }

  start() {
    if (this.running || !this.gl) return;
    this.running = true;
    const gl = this.gl;
    const uTime = gl.getUniformLocation(this.program, 'uTime');
    const uRes = gl.getUniformLocation(this.program, 'uRes');

    const renderFrame = (now) => {
      if (!this.running) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(2, Math.floor(window.innerWidth * dpr));
      const h = Math.max(2, Math.floor(window.innerHeight * dpr));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }

      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);
      gl.uniform1f(uTime, now * 0.001);
      gl.uniform2f(uRes, w, h);
      gl.bindVertexArray(this.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);

      this.frames++;
      if (now - this.lastFpsTime >= 750) {
        const fps = Math.round((this.frames * 1000) / (now - this.lastFpsTime));
        this.frames = 0;
        this.lastFpsTime = now;
        this.onFps(fps);
      }
      this.rafId = requestAnimationFrame(renderFrame);
    };
    this.rafId = requestAnimationFrame(renderFrame);
  }

  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }
}
