/* Orchestrates the scroll-driven journey: body -> heart -> great vessels -> microcirculation -> lumen. */
import * as THREE from "three";
import { beat, clamp, precompile, smooth } from "./common.js";
import { createPost } from "./post.js";
import { createBody } from "./body.js";
import { createHeart } from "./heart.js";
import { createArteries } from "./arteries.js";
import { createMicro } from "./micro.js";
import { createLumen } from "./lumen.js";

const BUILDERS = { body: createBody, heart: createHeart, arteries: createArteries, micro: createMicro, lumen: createLumen };
/* Which scene renders each stage, and the dissolve color used when leaving it. */
const STAGE_SCENE = ["body", "heart", "arteries", "micro", "lumen", "lumen", "lumen", "body"];
const VEIL = ["#5a0612", "#6d0a18", "#3a0612", "#4a040c", null, null, "#05070c", null];
const BLOOM = { body: [0.75, 0.55], heart: [0.4, 0.85], arteries: [0.8, 0.5], micro: [0.75, 0.5], lumen: [0.35, 0.82] };
const BG = { body: 0x05070c, heart: 0x06060b, arteries: 0x050509, micro: 0x04040a, lumen: 0x0c0103 };

/* Quality ladder: resolution goes first, then bloom, then particle and cell counts. */
const LADDER = {
  desktop: [{ pr: 1.75 }, { pr: 1.35 }, { pr: 1 }, { pr: 0.85 }, { pr: 0.75, plain: true, density: 0.6 }],
  mobile: [{ pr: 1.25 }, { pr: 1 }, { pr: 0.85 }, { pr: 0.75, plain: true }, { pr: 0.65, plain: true, density: 0.55 }],
};

export function createWorld(canvas, context, { mobile, reduced, instant, onFrame }) {
  const renderer = new THREE.WebGLRenderer({ canvas, context });
  renderer.debug.checkShaderErrors = false;   // the check forces a blocking wait on every compile

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.02, 200);
  scene.add(camera);

  const pos = new THREE.Vector3(), target = new THREE.Vector3();
  const smoothPos = new THREE.Vector3(), smoothTgt = new THREE.Vector3();
  const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
  let goal = 0, s = 0, time = 0, last = 0, first = true, hold = 0;
  let width = 1, height = 1, offsetX = 0;
  let rafId = 0;
  const look = { strength: 0, threshold: 0, exposure: 1 };
  const bgColor = new THREE.Color();
  const lumenFog = new THREE.FogExp2(0x0c0103, 0.085);

  const dpr = window.devicePixelRatio || 1;
  // Rungs that the screen's own density makes identical are skipped.
  const ladder = LADDER[mobile ? "mobile" : "desktop"].filter((r, i) => !i || r.plain || r.pr < dpr);
  let rung = 0, quality = ladder[0], pr = Math.min(dpr, quality.pr);

  const post = createPost(renderer, Math.min(dpr, mobile ? 1.5 : 1.75));
  const postReady = post.compile(camera);

  /* Scenes are generators built in short slices, then compiled and drawn once off-screen to upload
     their buffers, so neither construction nor a first appearance blocks the page. */
  const mods = {}, jobs = {};
  const queue = Object.keys(BUILDERS);
  let unbuilt = queue.length;
  const warmTarget = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
  const warmCam = camera.clone();
  function build(key, budget) {
    const t0 = performance.now();
    const job = (jobs[key] ||= BUILDERS[key]({ mobile, reduced, renderer }));
    let step;
    do step = job.next(); while (!step.done && performance.now() - t0 < budget);
    if (!step.done) return;
    queue.splice(queue.indexOf(key), 1);
    warm(key, step.value);
  }
  function buildQueued() {
    if (!queue.length) return;
    build(queue[0], 5);
    idle(buildQueued);
  }
  const idle = window.requestIdleCallback ? (f) => requestIdleCallback(f, { timeout: 100 }) : (f) => setTimeout(f, 40);

  function show(key) {
    for (const k in mods) mods[k].group.visible = k === key;
    scene.background = bgColor.setHex(BG[key]);
    scene.fog = key === "lumen" ? lumenFog : null;
  }
  function warm(key, mod) {
    show(key);
    mod.rig(STAGE_SCENE.indexOf(key), 0.5, 0, warmCam.position, target);
    warmCam.lookAt(target);
    warmCam.updateMatrixWorld();
    mod.update(0, { stage: STAGE_SCENE.indexOf(key), u: 0.5, beat: 0, beat2: 0 }, 0, warmCam);
    mod.setPixelRatio?.(pr);
    mod.setDensity?.(quality.density || 1);
    renderer.setRenderTarget(warmTarget);   // off-screen output and tone mapping are part of the shader variant
    const compiled = instant ? null : precompile(renderer, mod.group, warmCam, scene);
    renderer.setRenderTarget(null);
    Promise.all([compiled, postReady]).then(() => {
      scene.add(mod.group);
      mods[key] = mod;
      unbuilt--;
      show(key);
      renderer.setRenderTarget(warmTarget);
      renderer.render(scene, warmCam);
      renderer.setRenderTarget(null);
    });
  }

  function setQuality(n) {
    rung = n;
    quality = ladder[n];
    pr = Math.min(dpr, quality.pr);
    renderer.setPixelRatio(pr);
    post.setSize(width, height, pr);
    for (const k in mods) { mods[k].setPixelRatio?.(pr); mods[k].setDensity?.(quality.density || 1); }
  }

  /* The canvas is sized by CSS to the largest viewport, so a collapsing URL bar changes nothing here. */
  function resize() {
    const w = canvas.clientWidth || window.innerWidth, h = canvas.clientHeight || window.innerHeight;
    if (w === width && h === height) return;
    width = w;
    height = h;
    renderer.setSize(width, height, false);
    post.setSize(width, height, pr);
    camera.aspect = width / height;
    // On wide screens the subject sits right of center, leaving the left column for text.
    offsetX = width > 900 ? width * 0.17 : 0;
    if (offsetX) camera.setViewOffset(width, height, -offsetX, 0, width, height);
    else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }

  /* Real frame time over a short window. A steady 30 fps may just be a phone's power-saving cap,
     so that alone only costs the first step; anything slower walks down the rest. While scenes are
     still being built in the background, only plainly slow frames count. */
  let seen = 0, spent = 0;
  function watchFrameTime(gap) {
    if (instant || rung === ladder.length - 1) return;
    seen++;
    if (seen > 0) spent += Math.min(gap, 100);   // one long hitch is not a trend
    if (seen < 8 || (seen < 30 && spent < 900)) return;
    const slow = spent / seen > (unbuilt ? 45 : rung ? 37 : 24);
    seen = slow ? -10 : 0;   // let the new resolution settle before judging it
    spent = 0;
    if (slow) setQuality(rung + 1);
  }

  function veilFor(stage, u) {
    const next = stage + 1 < STAGE_SCENE.length ? STAGE_SCENE[stage + 1] : null;
    const prev = stage > 0 ? STAGE_SCENE[stage - 1] : null;
    let v = 0, color = VEIL[stage] || "#000";
    if (next && next !== STAGE_SCENE[stage]) v = Math.max(v, smooth(0.8, 1.0, u));
    if (prev && prev !== STAGE_SCENE[stage]) {
      const e = 1 - smooth(0.0, 0.16, u);
      if (e > v) { v = e; color = VEIL[stage - 1] || "#000"; }
    }
    return { v, color };
  }

  const project = new THREE.Vector3();
  const camDir = new THREE.Vector3();
  const out = [];
  function labelsFor(mod, stage, u) {
    out.length = 0;
    camera.getWorldDirection(camDir);
    for (const l of mod.labels || []) {
      if (!l.stages.includes(stage)) continue;
      const vis = smooth(l.range[0], l.range[0] + 0.06, u) * (1 - smooth(l.range[1] - 0.06, l.range[1], u));
      if (vis <= 0.01) continue;
      project.copy(l.pos).sub(camera.position);
      const dist = project.length();
      if (project.dot(camDir) <= 0.1) continue;
      let fade = vis;
      if (l.maxDist) fade *= 1 - smooth(l.maxDist * 0.7, l.maxDist, dist);
      if (fade <= 0.01) continue;
      project.copy(l.pos).project(camera);
      if (Math.abs(project.x) > 1.05 || Math.abs(project.y) > 1.05) continue;
      out.push({ l, x: (project.x * 0.5 + 0.5) * width, y: (-project.y * 0.5 + 0.5) * height, a: fade });
    }
    return out;
  }

  function frame(now) {
    rafId = requestAnimationFrame(frame);
    const gap = now - last;
    // The dimmed outro figure turns slowly behind the text: 30 fps is plenty. Phones stop at 60.
    const outro = s >= 7 && goal >= 7;
    if (!first && gap < (outro ? 30 : mobile ? 10 : 0)) return;
    const dt = Math.min(0.05, gap / 1000);
    last = now;

    // Critically damped approach toward the scroll position gives the cinematic glide.
    s = reduced || instant || first ? goal : s + (goal - s) * (1 - Math.exp(-dt * 3.2));
    const stage = clamp(Math.floor(s), 0, STAGE_SCENE.length - 1);
    const u = clamp(s - stage, 0, 1);
    const key = STAGE_SCENE[stage];
    const mod = mods[key];
    const { v: natural, color } = veilFor(stage, u);
    if (!mod) {
      // Not built yet (a jump, or a very fast scroll): stay behind the veil and build where the reader is heading.
      const want = STAGE_SCENE[clamp(Math.floor(goal), 0, STAGE_SCENE.length - 1)];
      const next = [want, key].find((k) => queue.includes(k));
      if (next) build(next, instant ? Infinity : first ? 30 : 12);
      if (!first) onFrame?.({ stage, veil: (hold = 1), veilColor: color, labels: [], time });
      return;
    }
    if (!outro) watchFrameTime(gap);
    hold = instant ? 0 : Math.max(0, hold - dt * 2.5);
    time += reduced ? dt * 0.35 : dt;
    show(key);

    const b = beat(time), b2 = beat(time + 0.14);
    const state = { stage, u, beat: b, beat2: b2 };

    mod.rig(stage, u, time, pos, target);
    // Portrait screens need a wider shot so the subject stays behind, not on top of, the copy.
    if (camera.aspect < 0.85 && key !== "lumen") {
      const k = 1 + (0.85 - camera.aspect) * 1.4 * (1 - smooth(0.8, 1.0, u)) * (stage > 0 && STAGE_SCENE[stage - 1] !== key ? smooth(0.0, 0.16, u) : 1);
      pos.sub(target).multiplyScalar(k).add(target);
      target.y += key === "body" && stage === 0 ? 0.35 * (1 - smooth(0.5, 0.82, u)) : 0;
    }
    pointer.sx += (pointer.x - pointer.sx) * (1 - Math.exp(-dt * 2.5));
    pointer.sy += (pointer.y - pointer.sy) * (1 - Math.exp(-dt * 2.5));
    const par = key === "lumen" ? 0.05 : key === "micro" ? 0.12 : 0.18;
    pos.x += pointer.sx * par;
    pos.y += pointer.sy * par * 0.6;
    if (first) { smoothPos.copy(pos); smoothTgt.copy(target); first = false; idle(buildQueued); }
    smoothPos.lerp(pos, reduced || instant ? 1 : 1 - Math.exp(-dt * 10));
    smoothTgt.lerp(target, reduced || instant ? 1 : 1 - Math.exp(-dt * 10));
    camera.position.copy(smoothPos);
    camera.lookAt(smoothTgt);

    camera.fov = 38 + natural * 22;
    camera.updateProjectionMatrix();

    const bl = BLOOM[key];

    mod.update(time, state, dt, camera);
    look.strength = quality.plain ? 0 : bl[0] * (mobile ? 0.85 : 1) + natural * 0.8;
    look.threshold = bl[1];
    look.exposure = quality.plain ? 1.25 : 1.05;   // a little lift stands in for the missing glow
    post.render(scene, camera, look);

    onFrame?.({ stage, veil: Math.max(natural, smooth(0, 1, hold)), veilColor: color, time, labels: labelsFor(mod, stage, u) });
  }

  setQuality(0);
  resize();
  return {
    start() { this.setRunning(true); },
    setProgress(v) { goal = v; },
    setPointer(x, y) { pointer.x = x; pointer.y = y; },
    setRunning(v) { cancelAnimationFrame(rafId); if (v) { last = performance.now(); rafId = requestAnimationFrame(frame); } },
    resize,
    stageCount: STAGE_SCENE.length,
    dispose() { cancelAnimationFrame(rafId); renderer.dispose(); },
  };
}
