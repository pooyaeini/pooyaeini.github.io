/* Post-processing: a compact bloom (threshold, four blurred mips) and the final pass, which adds it back,
   tone maps, and applies film grain and vignette. Replaces the stock composer chain, whose half-resolution
   mip and extra full-screen blends cost more than most of the scenes themselves. */
import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { precompile } from "./common.js";

const VERT = "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";
const KERNELS = [7, 10, 12, 15];                  // taps each way at 1/4, 1/8, 1/16 and 1/32 resolution
const WEIGHTS = [0.52, 0.56, 0.6, 0.64, 0.68];    // threshold image, then each mip

/* Four taps, each thresholded, so small sparks survive the 4x reduction without flickering. */
const BRIGHT_FRAG = /* glsl */ `
  uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThreshold;
  varying vec2 vUv;
  vec3 tap(vec2 o){
    vec3 c = texture2D(tSrc, vUv + o * uTexel).rgb;
    return c * smoothstep(uThreshold, uThreshold + 0.01, luminance(c));
  }
  void main(){
    gl_FragColor = vec4((tap(vec2(-0.25)) + tap(vec2(0.25)) + tap(vec2(-0.25, 0.25)) + tap(vec2(0.25, -0.25))) * 0.25, 1.0);
  }
`;
const blurFrag = (r) => /* glsl */ `
  uniform sampler2D tSrc; uniform vec2 uStep;
  varying vec2 vUv;
  void main(){
    vec3 sum = texture2D(tSrc, vUv).rgb;
    float total = 1.0;
    for (int i = 1; i < ${r}; i++) {
      float x = float(i), w = exp(-0.5 * x * x / ${(r * r * 0.17).toFixed(2)});
      sum += (texture2D(tSrc, vUv + uStep * x).rgb + texture2D(tSrc, vUv - uStep * x).rgb) * w;
      total += 2.0 * w;
    }
    gl_FragColor = vec4(sum / total, 1.0);
  }
`;
const MIX_FRAG = /* glsl */ `
  uniform sampler2D t0, t1, t2, t3, t4;
  varying vec2 vUv;
  void main(){
    gl_FragColor = vec4(${WEIGHTS.map((w, i) => `texture2D(t${i}, vUv).rgb * ${w}`).join(" + ")}, 1.0);
  }
`;
/* Grain and vignette used to be a full-screen overlay-blended layer in the page; the last line is that blend. */
const FINAL_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D tScene, tBloom;
  uniform float uStrength;
  uniform vec3 uView;   // CSS width, CSS height, pixel ratio
  varying vec2 vUv;
  #include <tonemapping_pars_fragment>
  #include <colorspace_pars_fragment>
  void main(){
    vec3 c = texture2D(tScene, vUv).rgb + texture2D(tBloom, vUv).rgb * uStrength;
    c = sRGBTransferOETF(vec4(ACESFilmicToneMapping(c), 1.0)).rgb;
    float vig = 0.55 * clamp((length((vUv - vec2(0.6, 0.55)) / vec2(1.2, 0.9)) - 0.55) / 0.45, 0.0, 1.0);
    float grain = 0.25 + 0.2 * (fract(sin(dot(floor(gl_FragCoord.xy / uView.z), vec2(12.9898, 78.233))) * 43758.5453) - 0.5);
    gl_FragColor = vec4(c + 0.55 * (grain * (1.0 - vig) - vig) * min(c, 1.0 - c), 1.0);
  }
`;

/* `density` is the pixel ratio the bloom is sized for; it stays put while the scene resolution adapts. */
export function createPost(renderer, density) {
  const target = (depthBuffer) => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer });
  const sceneRT = target(true), brightRT = target(false), mixRT = target(false);
  const mips = KERNELS.map(() => [target(false), target(false)]);
  const shader = (fragmentShader, uniforms) => new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader, depthTest: false, depthWrite: false,
    uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, value]) => [k, { value }])),
  });
  const bright = shader(BRIGHT_FRAG, { tSrc: sceneRT.texture, uTexel: new THREE.Vector2(), uThreshold: 0 });
  const blurs = KERNELS.map((r) => shader(blurFrag(r), { tSrc: null, uStep: new THREE.Vector2() }));
  const mix = shader(MIX_FRAG, { t0: brightRT.texture, t1: mips[0][1].texture, t2: mips[1][1].texture, t3: mips[2][1].texture, t4: mips[3][1].texture });
  const final = new THREE.RawShaderMaterial({
    depthTest: false, depthWrite: false,
    vertexShader: "precision highp float; attribute vec3 position; attribute vec2 uv; " + VERT,
    fragmentShader: FINAL_FRAG,
    uniforms: { tScene: { value: sceneRT.texture }, tBloom: { value: mixRT.texture }, uStrength: { value: 0 }, toneMappingExposure: { value: 1 }, uView: { value: new THREE.Vector3(1, 1, 1) } },
  });
  const quad = new FullScreenQuad();
  const pass = (material, to) => {
    quad.material = material;
    renderer.setRenderTarget(to);
    quad.render(renderer);
  };
  const gl = renderer.getContext();

  return {
    target: sceneRT,
    setSize(w, h, pr) {
      sceneRT.setSize(Math.round(w * pr), Math.round(h * pr));
      final.uniforms.uView.value.set(w, h, pr);
      let bw = Math.round((w * density) / 4), bh = Math.round((h * density) / 4);
      if (bw === brightRT.width && bh === brightRT.height) return;
      brightRT.setSize(bw, bh);
      mixRT.setSize(bw, bh);
      bright.uniforms.uTexel.value.set(1 / bw, 1 / bh);
      for (const pair of mips) {
        for (const rt of pair) rt.setSize(bw, bh);
        bw = Math.max(1, Math.round(bw / 2)); bh = Math.max(1, Math.round(bh / 2));
      }
    },
    /* Compiles every pass ahead of the first frame, for the kind of target each one writes to. */
    compile(camera) {
      const group = (list) => new THREE.Group().add(...list.map((m) => new THREE.Mesh(quad._mesh.geometry, m)));
      renderer.setRenderTarget(brightRT);
      const a = precompile(renderer, group([bright, mix, ...blurs]), camera);
      renderer.setRenderTarget(null);
      return Promise.all([a, precompile(renderer, group([final]), camera)]);
    },
    render(scene, camera, { strength, threshold, exposure }) {
      renderer.setRenderTarget(sceneRT);
      renderer.render(scene, camera);
      gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.DEPTH_ATTACHMENT]);   // spares phones writing depth back to memory
      if (strength) {
        bright.uniforms.uThreshold.value = threshold;
        pass(bright, brightRT);
        let src = brightRT;
        mips.forEach(([h, v], i) => {
          const u = blurs[i].uniforms;
          u.tSrc.value = src.texture; u.uStep.value.set(1 / h.width, 0);
          pass(blurs[i], h);
          u.tSrc.value = h.texture; u.uStep.value.set(0, 1 / h.height);
          pass(blurs[i], v);
          src = v;
        });
        pass(mix, mixRT);
      }
      // The stock chain blended its glow by its own alpha, so strength acted squared, times the summed weights (3).
      final.uniforms.uStrength.value = 3 * strength * strength;
      final.uniforms.toneMappingExposure.value = exposure;
      pass(final, null);
    },
  };
}
