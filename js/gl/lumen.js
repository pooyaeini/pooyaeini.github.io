/* Stages 4 to 6: inside an artery. Healthy endothelium and flowing blood, then fatty streaks,
   lipid-rich plaque with LDL infiltration and foam cells, a flow-limiting stenosis, and finally
   fibrous cap rupture with platelet aggregation and a fibrin-rich thrombus. */
import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { rng, PathTable, variableTube, POINT_FRAG, NOISE_GLSL, smooth, lerp, clamp } from "./common.js";

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const TAU = Math.PI * 2;
const angDist = (a, b) => { let d = Math.abs(a - b) % TAU; return d > Math.PI ? TAU - d : d; };

/* Evans and Fung (1972) biconcave erythrocyte profile, normalized to unit radius. */
function rbcGeometry(radius, segs, N) {
  const pts = [];
  const h = (rho) => 0.5 * Math.sqrt(Math.max(0, 1 - rho * rho)) * (0.207 + 2.003 * rho * rho - 1.123 * rho ** 4);
  for (let i = 0; i <= N; i++) { const rho = Math.sin((i / N) * Math.PI * 0.5) * 0.999; pts.push(new THREE.Vector2(rho, h(rho))); }
  for (let i = N; i >= 0; i--) { const rho = Math.sin((i / N) * Math.PI * 0.5) * 0.999; pts.push(new THREE.Vector2(rho, -h(rho))); }
  const g = new THREE.LatheGeometry(pts.map((p) => p.multiplyScalar(radius)), segs);
  g.computeVertexNormals();
  return g;
}

function lumpy(detail, amp, freq, seed) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  const p = g.attributes.position;
  const v = V(0, 0, 0);
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const n = Math.sin(v.x * freq + seed) * Math.sin(v.y * freq * 1.3 + seed * 2) * Math.sin(v.z * freq * 0.9 + seed * 3);
    v.multiplyScalar(1 + amp * n);
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  return g;
}

const WALL_VERT = /* glsl */ `
  uniform float uTime, uLen;
  attribute float aShade;
  varying vec2 vUv; varying vec3 vN; varying vec3 vVP; varying float vShade; varying vec2 vBroad;
  ${NOISE_GLSL}
  void main(){
    vUv = uv; vShade = aShade;
    // Broad noise varies far slower than the mesh, so it is evaluated here instead of per pixel.
    float s = uv.x * uLen;
    vec2 ring = vec2(cos(uv.y * 6.2831853), sin(uv.y * 6.2831853));
    vBroad = vec2(snoise(vec3(s * 0.35, ring * 1.5)) * 0.5 + 0.5, snoise(vec3(s * 0.25 - uTime * 1.6, ring)));
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vVP = mv.xyz;
    vN = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mv;
  }
`;
/* Endothelial mosaic: distance to the nearest and second-nearest cell center. */
const CELLS_GLSL = /* glsl */ `
  vec2 hash2(vec2 p){ p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3))); return fract(sin(p) * 43758.5453); }
  vec2 voronoi(vec2 x, float wrap){
    vec2 n = floor(x), f = fract(x);
    float f1 = 8.0, f2 = 8.0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = hash2(mod(n + g, wrap));
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
    return vec2(sqrt(f1), sqrt(f2));
  }
  vec2 cellMask(vec2 x, float wrap){
    vec2 vo = voronoi(x, wrap);
    return vec2(smoothstep(0.1, 0.0, vo.y - vo.x), smoothstep(0.22, 0.05, vo.x));   // border, nucleus
  }
`;
const WALL_FRAG = /* glsl */ `
  uniform float uLen, uBeat;
  uniform vec2 uRupture;
  uniform vec3 uFog;
  varying vec2 vUv; varying vec3 vN; varying vec3 vVP; varying float vShade; varying vec2 vBroad;
  ${NOISE_GLSL}
  #ifdef LITE
    uniform sampler2D uCells;
  #else
    ${CELLS_GLSL}
  #endif
  void main(){
    vec3 V = normalize(-vVP);
    vec3 n = normalize(vN);
    n = faceforward(n, -V, n);
    float s = vUv.x * uLen;
    float a = vUv.y * 6.2831853;
    #ifdef LITE
      vec2 cell = texture2D(uCells, vec2(s * 0.22, vUv.y * 2.0)).rg;
    #else
      vec2 cell = cellMask(vec2(s * 2.2, a * 3.2), 4096.0);
    #endif
    float border = cell.x, nucleus = cell.y;

    // Lipid and rupture detail is only evaluated where a lesion is.
    float lip = clamp(vShade, 0.0, 1.0);
    vec2 rd = vec2((vUv.x - uRupture.x) * uLen, abs(mod(a - uRupture.y + 3.14159, 6.2831853) - 3.14159));
    float inRup = smoothstep(1.4, 0.4, abs(rd.x)) * smoothstep(0.7, 0.2, rd.y);
    float n2 = lip > 0.02 || inRup > 0.0 ? snoise(vec3(s * 3.0, cos(a) * 6.0, sin(a) * 6.0)) : 0.0;

    vec3 endo = mix(vec3(0.42, 0.04, 0.08), vec3(0.72, 0.16, 0.2), vBroad.x);
    endo = mix(endo, vec3(0.2, 0.01, 0.03), border * 0.7);
    endo += vec3(0.28, 0.08, 0.12) * nucleus;

    vec3 lipid = mix(vec3(0.78, 0.55, 0.26), vec3(0.98, 0.86, 0.58), n2 * 0.5 + 0.5);
    vec3 alb = mix(endo, lipid, smoothstep(0.02, 0.5, lip));

    if (inRup > 0.0) {
      float crackShape = abs(rd.y - 0.12 * snoise(vec3(rd.x * 3.0, 0.0, 1.0)));
      float crack = smoothstep(0.1, 0.0, crackShape) * inRup;
      vec3 core = mix(vec3(0.35, 0.18, 0.05), vec3(0.08, 0.01, 0.01), n2 * 0.5 + 0.5);
      alb = mix(alb, core, crack);
      alb = mix(alb, alb * vec3(0.7, 0.45, 0.4), inRup * 0.5);
    }

    float dist = length(vVP);
    float att = 1.0 / (1.0 + dist * dist * 0.03);
    float diff = max(dot(n, V), 0.0);
    vec3 H = V;
    float gloss = mix(40.0, 90.0, lip);
    float spec = pow(max(dot(n, H), 0.0), gloss) * mix(0.25, 0.7, lip) * (1.0 - border * 0.6);
    float rim = pow(1.0 - diff, 2.0);
    float sheen = smoothstep(0.55, 1.0, vBroad.y) * 0.25;

    vec3 col = alb * (0.12 + diff * 1.35 * att) + vec3(1.0, 0.85, 0.8) * spec * att;
    col += vec3(0.6, 0.05, 0.08) * rim * 0.35 + vec3(0.9, 0.3, 0.3) * sheen * att;
    col += vec3(0.5, 0.02, 0.05) * uBeat * 0.08;
    float fog = 1.0 - exp(-dist * 0.085);
    col = mix(col, uFog, clamp(fog, 0.0, 1.0));
    gl_FragColor = vec4(col, 1.0);
  }
`;

/* Renders the mosaic once into a tiling, mipmapped texture: one lookup per pixel instead of a 9-cell search. */
function bakeCells(renderer) {
  const target = new THREE.WebGLRenderTarget(1024, 1024, {
    depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
    wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, anisotropy: 4,
  });
  const quad = new FullScreenQuad(new THREE.ShaderMaterial({
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: `varying vec2 vUv; ${CELLS_GLSL} void main(){ gl_FragColor = vec4(cellMask(vUv * 10.0, 10.0), 0.0, 1.0); }`,
  }));
  renderer.setRenderTarget(target);
  quad.render(renderer);
  renderer.setRenderTarget(null);
  quad.material.dispose();
  quad.dispose();
  return target.texture;
}

/* Blood cells wear sheen and clearcoat, which cost phones dearly. The only lamp sits right behind the
   lens, so there both lobes collapse to a function of the viewing angle added to a standard material. */
function cellMaterial(mobile, params) {
  if (!mobile) return new THREE.MeshPhysicalMaterial(params);
  const { sheen, sheenColor, sheenRoughness, clearcoat = 0, clearcoatRoughness, ...base } = params;
  const m = new THREE.MeshStandardMaterial(base);
  if (sheen) m.onBeforeCompile = (sh) => {
    sh.uniforms.uSheen = { value: sheenColor };
    sh.uniforms.uCoat = { value: clearcoat };
    sh.fragmentShader = "uniform vec3 uSheen; uniform float uCoat;\n" + sh.fragmentShader.replace("#include <lights_fragment_end>", `#include <lights_fragment_end>
      float ndv = saturate(dot(geometryNormal, geometryViewDir)), sin2 = 1.0 - ndv * ndv, gg = 1.0 - 0.9375 * ndv * ndv;
      reflectedLight.directSpecular += directLight.color * (uSheen * 0.28 * pow(sin2, 2.5) / (2.0 - ndv) + uCoat * 0.0002 / (gg * gg * max(ndv, 0.3)));`);
  };
  return m;
}

export function* createLumen({ mobile, reduced, renderer }) {
  const group = new THREE.Group();
  const rand = rng(97);

  const pts = [];
  for (let i = 0; i <= 17; i++) pts.push(V(Math.sin(i * 0.55) * 2.2, Math.cos(i * 0.42) * 1.4, -i * 5.2));
  const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
  const nu = mobile ? 900 : 1500, nth = mobile ? 64 : 96;
  const table = new PathTable(curve, nu);
  const L = table.length;
  yield;

  /* Lesions: u along the vessel, theta around it, axial and angular spread, height (fraction of radius) */
  const plaques = [
    { u: 0.455, th: 1.2, su: 2.4, sth: 0.8, h: 0.3 },
    { u: 0.535, th: 3.7, su: 3.4, sth: 1.25, h: 0.6 },
    { u: 0.86, th: 5.3, su: 3.0, sth: 1.05, h: 0.46, rupture: true },
  ];
  const streaks = [];
  for (let i = 0; i < 9; i++) streaks.push({ u: 0.355 + rand() * 0.07, th: rand() * TAU, su: 1.4 + rand() * 1.2, sth: 0.08 + rand() * 0.06, h: 0.03 });
  const lesions = plaques.concat(streaks);
  const lesionAt = (u, th, list = lesions) => {
    let d = 0;
    for (const p of list) {
      const du = ((u - p.u) * L) / p.su;
      if (du * du > 9) continue;
      const dt = angDist(th, p.th) / p.sth;
      d += p.h * Math.exp(-du * du) * Math.exp(-dt * dt);
    }
    return d;
  };
  const lumenR = (u, th) => 1 - lesionAt(u, th);
  /* Lesion heights baked on the wall grid; the drifting cells read the same table every frame. */
  const W = nth + 1;
  const plaqueH = new Float32Array((nu + 1) * W), streakH = new Float32Array((nu + 1) * W);
  for (let i = 0; i <= nu; i++) {
    for (let j = 0; j <= nth; j++) {
      const th = (j / nth) * TAU;
      plaqueH[i * W + j] = lesionAt(i / nu, th, plaques);
      streakH[i * W + j] = lesionAt(i / nu, th, streaks);
    }
    if (i % 150 === 149) yield;
  }
  const lumenAt = (u, j) => {
    const f = clamp(u, 0, 1) * nu, i = Math.min(nu - 1, Math.floor(f)), k = f - i, a = i * W + j, b = a + W;
    return 1 - (plaqueH[a] + streakH[a]) * (1 - k) - (plaqueH[b] + streakH[b]) * k;
  };
  const radiusFn = (u, th, i, j) => 1 - plaqueH[i * W + j] - streakH[i * W + j] + 0.012 * Math.sin(th * 7 + u * 400) * Math.sin(u * 900);
  const wallGeo = variableTube(table, nth, radiusFn, (u, th, i, j) => plaqueH[i * W + j] * 2.4 + streakH[i * W + j] * 16);
  yield;
  wallGeo.computeVertexNormals();
  yield;
  const rupture = plaques[2];
  const wallMat = new THREE.ShaderMaterial({
    defines: mobile ? { LITE: "" } : {},
    uniforms: {
      uCells: { value: mobile ? bakeCells(renderer) : null },
      uTime: { value: 0 }, uLen: { value: L }, uBeat: { value: 0 },
      uRupture: { value: new THREE.Vector2(rupture.u, rupture.th) },
      uFog: { value: new THREE.Color(0x0c0103) },
    },
    vertexShader: WALL_VERT, fragmentShader: WALL_FRAG, side: THREE.DoubleSide,
  });
  const wall = new THREE.Mesh(wallGeo, wallMat);
  wall.frustumCulled = false;
  wall.renderOrder = 1;   // after the cells, so depth testing spares the pixels they cover
  group.add(wall);

  /* Headlamp lighting for the cellular elements */
  const lamp = new THREE.PointLight(0xffe2dc, 21, 26, 1.4);
  const lampDir = V(0, 0, 0);
  const fill = new THREE.HemisphereLight(0xff6a70, 0x200006, 0.5);
  group.add(lamp, fill);

  const frameAt = (u, P, N, B) => { table.point(u, P); table.normal(u, N); table.binormal(u, B); };
  const P = V(0, 0, 0), N = V(0, 0, 0), B = V(0, 0, 0);
  const wallPoint = (u, th, inset, out) => {
    frameAt(u, P, N, B);
    const r = lumenR(u, th) - inset;
    return out.copy(P).addScaledVector(N, Math.cos(th) * r).addScaledVector(B, Math.sin(th) * r);
  };

  /* Erythrocytes */
  const rbcGeo = rbcGeometry(0.075, mobile ? 20 : 28, mobile ? 9 : 14);
  const rbcFarGeo = rbcGeometry(0.075, mobile ? 12 : 16, mobile ? 5 : 6);
  const rbcMat = cellMaterial(mobile, {
    color: 0xa50a1e, roughness: 0.42, metalness: 0, clearcoat: 0.2, clearcoatRoughness: 0.5,
    sheen: 1, sheenColor: new THREE.Color(0xff5a6a), sheenRoughness: 0.45, emissive: 0x220004,
  });
  const instances = (geo, mat, n) => {
    const mesh = new THREE.InstancedMesh(geo, mat, n);
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(mesh);
    return mesh;
  };
  const rbcN = mobile ? 320 : 650;
  const rbc = instances(rbcGeo, rbcMat, rbcN), rbcFar = instances(rbcFarGeo, rbcMat, rbcN);
  const drifter = (rf, spin) => {
    const th = rand() * TAU;
    return { u: 0, th, cos: Math.cos(th), sin: Math.sin(th), j: Math.round((th / TAU) * nth), rf: Math.sqrt(rand()) * rf, v: 0.8 + rand() * 0.4, axis: V(rand() - 0.5, rand() - 0.5, rand() - 0.5).normalize(), spin };
  };
  const cells = [];
  for (let i = 0; i < rbcN; i++) {
    const u = rand(), c = drifter(0.88, 0);
    c.u = u; c.spin = (rand() - 0.5) * 3; c.ang = rand() * TAU;
    cells.push(c);
  }

  /* Leukocytes rolling along the endothelium, and platelets */
  const wbcN = mobile ? 5 : 9;
  const wbc = instances(lumpy(4, 0.08, 9, 1.3), cellMaterial(mobile, { color: 0xece4f2, roughness: 0.55, sheen: 1, sheenColor: new THREE.Color(0xc8b8ff), emissive: 0x1a1420 }), wbcN);
  const wbcs = [];
  for (let i = 0; i < wbcN; i++) wbcs.push({ u: rand(), th: rand() * TAU, ang: 0 });

  const pltN = mobile ? 120 : 300;
  const pltGeo = new THREE.SphereGeometry(0.024, 10, 6); pltGeo.scale(1, 0.35, 1);
  const pltMat = new THREE.MeshStandardMaterial({ color: 0xe8cf8c, roughness: 0.5, emissive: 0x2a2008 });
  const plt = instances(pltGeo, pltMat, pltN);
  const plts = [];
  for (let i = 0; i < pltN; i++) {
    const u = rand(), c = drifter(0.9, 2);
    c.u = u; c.ang = rand() * TAU;
    plts.push(c);
  }
  yield;

  /* LDL particles infiltrating the intima around the lesions */
  const ldlN = mobile ? 350 : 800;
  const ldl = new Float32Array(ldlN * 3), ldlDrift = new Float32Array(ldlN * 4);   // drift into the wall, phase
  const from = V(0, 0, 0), to = V(0, 0, 0);
  for (let i = 0; i < ldlN; i++) {
    const p = plaques[i % 2];
    const u = p.u + ((rand() - 0.5) * p.su * 2.4) / L, th = p.th + (rand() - 0.5) * p.sth * 2.4;
    wallPoint(u, th, 0.14, from).toArray(ldl, i * 3);
    wallPoint(u, th, -0.02, to).sub(from).toArray(ldlDrift, i * 4);
    ldlDrift[i * 4 + 3] = rand();
  }
  const ldlGeo = new THREE.BufferGeometry();
  ldlGeo.setAttribute("position", new THREE.BufferAttribute(ldl, 3));
  ldlGeo.setAttribute("aDrift", new THREE.BufferAttribute(ldlDrift, 4));
  const ldlMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { uSize: { value: 5 }, uPR: { value: 1 }, uTime: { value: 0 } },
    vertexShader: /* glsl */ `
      attribute vec4 aDrift; uniform float uSize, uPR, uTime; varying vec3 vColor; varying float vAlpha;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position + aDrift.xyz * fract(aDrift.w + uTime * 0.08), 1.0);
        vColor = vec3(1.9, 1.35, 0.45); vAlpha = smoothstep(18.0, 2.0, -mv.z);
        gl_PointSize = uSize * uPR / -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: POINT_FRAG,
  });
  const ldlPts = new THREE.Points(ldlGeo, ldlMat);
  group.add(ldlPts);

  /* Foam cells: lipid-laden macrophages embedded in the plaque shoulders */
  const foamN = mobile ? 24 : 46;
  const foam = new THREE.InstancedMesh(lumpy(3, 0.16, 14, 4.2), cellMaterial(mobile, { color: 0xf0cf86, roughness: 0.3, clearcoat: 0.6, emissive: 0x3a2604 }), foamN);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = V(1, 1, 1), tmp = V(0, 0, 0);
  for (let i = 0; i < foamN; i++) {
    const p = plaques[i % 3 === 2 ? 0 : 1];
    const u = p.u + ((rand() - 0.5) * p.su * 1.6) / L, th = p.th + (rand() - 0.5) * p.sth * 1.7;
    wallPoint(u, th, 0.01, tmp);
    q.setFromAxisAngle(V(rand(), rand(), rand()).normalize(), rand() * TAU);
    m4.compose(tmp, q, sc.setScalar(0.05 + rand() * 0.05));
    foam.setMatrixAt(i, m4);
  }
  group.add(foam);
  yield;

  /* Thrombus on the ruptured cap: fibrin mesh, trapped erythrocytes, platelet aggregate */
  const thrombus = new THREE.Group();
  group.add(thrombus);
  const tc = V(0, 0, 0);
  wallPoint(rupture.u, rupture.th, 0.24, tc);
  const tT = V(0, 0, 0); table.tangent(rupture.u, tT);
  frameAt(rupture.u, P, N, B);
  const tR = N.clone().multiplyScalar(Math.cos(rupture.th)).addScaledVector(B, Math.sin(rupture.th)).normalize();
  const tS = new THREE.Vector3().crossVectors(tT, tR).normalize();
  const inClot = () => {
    for (;;) {
      const x = rand() * 2 - 1, y = rand() * 2 - 1, z = rand() * 2 - 1;
      if (x * x + y * y + z * z > 1) continue;
      return tc.clone().addScaledVector(tT, x * 0.75).addScaledVector(tR, y * 0.3).addScaledVector(tS, z * 0.42);
    }
  };
  const fibN = mobile ? 700 : 1600;
  const fib = new Float32Array(fibN * 6);
  for (let i = 0; i < fibN; i++) {
    const a = inClot();
    const d = V(rand() - 0.5, rand() - 0.5, rand() - 0.5).normalize().multiplyScalar(0.08 + rand() * 0.28);
    fib.set([a.x, a.y, a.z, a.x + d.x, a.y + d.y, a.z + d.z], i * 6);
  }
  const fibGeo = new THREE.BufferGeometry();
  fibGeo.setAttribute("position", new THREE.BufferAttribute(fib, 3));
  const fibMat = new THREE.LineBasicMaterial({ color: new THREE.Color(1.1, 0.95, 0.72), transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false });
  thrombus.add(new THREE.LineSegments(fibGeo, fibMat));
  yield;
  const trapN = mobile ? 40 : 80;
  const trapped = new THREE.InstancedMesh(rbcGeo, rbcMat, trapN);
  for (let i = 0; i < trapN; i++) {
    q.setFromAxisAngle(V(rand() - 0.5, rand() - 0.5, rand() - 0.5).normalize(), rand() * TAU);
    m4.compose(inClot(), q, sc.setScalar(0.9 + rand() * 0.2));
    trapped.setMatrixAt(i, m4);
  }
  thrombus.add(trapped);
  const aggN = mobile ? 90 : 180;
  const agg = new THREE.InstancedMesh(pltGeo, new THREE.MeshStandardMaterial({ color: 0xf4dc9c, roughness: 0.45, emissive: 0x4a3810 }), aggN);
  for (let i = 0; i < aggN; i++) {
    const p = wallPoint(rupture.u + ((rand() - 0.5) * 1.6) / L, rupture.th + (rand() - 0.5) * 0.5, rand() * 0.18, V(0, 0, 0));
    q.setFromAxisAngle(V(rand(), rand(), rand()).normalize(), rand() * TAU);
    m4.compose(p, q, sc.setScalar(1 + rand() * 0.8));
    agg.setMatrixAt(i, m4);
  }
  thrombus.add(agg);
  const clotBody = new THREE.Mesh(lumpy(4, 0.14, 7, 2.2), cellMaterial(mobile, { color: 0x4a0610, roughness: 0.5, clearcoat: 0.3, emissive: 0x160002, transparent: true, opacity: 0.85 }));
  clotBody.position.copy(tc).addScaledVector(tR, 0.1);
  clotBody.scale.set(0.5, 0.5, 0.5);
  clotBody.quaternion.setFromUnitVectors(V(0, 0, 1), tT);
  clotBody.scale.set(0.26, 0.2, 0.6);
  thrombus.add(clotBody);

  /* Camera travels the centerline, steering around eccentric lesions */
  const camOffset = (u, out) => {
    out.set(0, 0, 0);
    frameAt(u, P, N, B);
    for (const p of plaques) {
      const du = ((u - p.u) * L) / (p.su * 1.3);
      const w = p.h * 0.62 * Math.exp(-du * du);
      out.addScaledVector(N, -Math.cos(p.th) * w).addScaledVector(B, -Math.sin(p.th) * w);
    }
    return out;
  };
  const off = V(0, 0, 0);
  const camU = (stage, u) => lerp(0.02, 0.815, ((stage - 4) + u) / 3);
  let currentU = 0.02, density = 1;

  /* Moves cells downstream through a window that follows the camera and writes their matrices.
     Cells behind the lens or about to brush it are skipped; distant ones go to the coarser mesh. */
  const drift = (list, n, near, far, speed, inset, falloff, dt, eye, look) => {
    const back = currentU - 1.5 / L, span = 17.5 / L;
    near.count = far.count = 0;
    for (let i = 0; i < n; i++) {
      const c = list[i];
      if (c.u < back || c.u > back + span) c.u = back + ((((c.u - back) % span) + span) % span);
      const lr = lumenAt(c.u, c.j);
      c.u += (dt * speed * c.v * (1 - c.rf * c.rf * falloff)) / (lr * lr * L);
      c.ang += dt * c.spin;
      frameAt(c.u, P, N, B);
      const r = Math.max(0, lr - inset) * c.rf;
      const px = P.x + (N.x * c.cos + B.x * c.sin) * r, py = P.y + (N.y * c.cos + B.y * c.sin) * r, pz = P.z + (N.z * c.cos + B.z * c.sin) * r;
      const dx = px - eye.x, dy = py - eye.y, dz = pz - eye.z, d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 0.1 || dx * look.x + dy * look.y + dz * look.z < -0.1) continue;
      const mesh = d2 < 9 ? near : far, m = mesh.instanceMatrix.array, o = mesh.count++ * 16;
      const { x, y, z } = c.axis, cs = Math.cos(c.ang), sn = Math.sin(c.ang), t = 1 - cs;
      m[o] = t * x * x + cs; m[o + 1] = t * x * y + sn * z; m[o + 2] = t * x * z - sn * y;
      m[o + 4] = t * x * y - sn * z; m[o + 5] = t * y * y + cs; m[o + 6] = t * y * z + sn * x;
      m[o + 8] = t * x * z + sn * y; m[o + 9] = t * y * z - sn * x; m[o + 10] = t * z * z + cs;
      m[o + 12] = px; m[o + 13] = py; m[o + 14] = pz; m[o + 15] = 1;
    }
    upload(near);
    if (far !== near) upload(far);
  };
  const upload = ({ instanceMatrix, count }) => {
    instanceMatrix.clearUpdateRanges();
    instanceMatrix.addUpdateRange(0, count * 16);
    instanceMatrix.needsUpdate = true;
  };
  const T = V(0, 0, 0), radial = V(0, 0, 0);

  const labelAt = (u, th, inset) => wallPoint(u, th, inset, V(0, 0, 0));
  const lumenPoint = (u, a, r) => { frameAt(u, P, N, B); return P.clone().addScaledVector(N, Math.cos(a) * r).addScaledVector(B, Math.sin(a) * r); };

  return {
    group,
    fog: 0x0c0103,
    labels: [
      { text: "Endothelium", sub: "Vascular lining", pos: labelAt(0.1, 1.9, 0.02), stages: [4], range: [0.05, 0.6], maxDist: 9 },
      { text: "Erythrocytes", sub: "Biconcave, 7.8 µm", pos: lumenPoint(0.17, 0.6, 0.35), stages: [4], range: [0.25, 0.95], maxDist: 9 },
      { text: "Fatty streak", sub: "Earliest lesion", pos: labelAt(0.385, streaks[0].th, 0.02), stages: [5], range: [0.0, 0.4], maxDist: 10 },
      { text: "LDL infiltration", sub: "Lipoprotein retention", pos: labelAt(plaques[0].u, plaques[0].th, 0.06), stages: [5], range: [0.1, 0.6], maxDist: 10 },
      { text: "Foam cells", sub: "Lipid-laden macrophages", pos: labelAt(plaques[1].u - 1.6 / L, plaques[1].th + 0.5, 0.02), stages: [5], range: [0.25, 0.8], maxDist: 10 },
      { text: "Stenosis", sub: "Fibrous cap over lipid core", pos: labelAt(plaques[1].u, plaques[1].th, 0.04), stages: [5], range: [0.35, 0.95], maxDist: 11 },
      { text: "Cap rupture", sub: "Exposed necrotic core", pos: labelAt(rupture.u - 1.2 / L, rupture.th + 0.4, 0.02), stages: [6], range: [0.45, 0.95], maxDist: 12 },
      { text: "Thrombus", sub: "Fibrin, platelets, trapped RBCs", pos: tc.clone(), stages: [6], range: [0.5, 1.0], maxDist: 12 },
    ],
    setPixelRatio(pr) { ldlMat.uniforms.uPR.value = pr; },
    setDensity(d) { density = d; },
    rig(stage, u, time, pos, target) {
      const cu = camU(stage, u);
      currentU = cu;
      table.point(cu, pos).add(camOffset(cu, off));
      const la = cu + 5.0 / L;
      table.point(la, target).add(camOffset(la, off));
      if (!reduced) {
        frameAt(cu, P, N, B);
        pos.addScaledVector(N, Math.sin(time * 0.35) * 0.06).addScaledVector(B, Math.cos(time * 0.27) * 0.05);
      }
      const emerge = stage === 4 ? 1 - smooth(0, 0.16, u) : 0;
      if (emerge > 0) {
        table.point(cu - 3.5 / L, off);
        pos.lerp(off, emerge * 0.8);
      }
      if (stage === 6) {
        const dive = smooth(0.82, 1.0, u);
        if (dive > 0) { target.lerp(tc, dive); pos.lerp(tc, dive * 0.6); }
      }
    },
    update(time, state, dt, camera) {
      wallMat.uniforms.uTime.value = time;
      wallMat.uniforms.uBeat.value = state.beat;
      // Keep the lamp behind the lens so cells passing the camera are never blown out.
      camera.getWorldDirection(lampDir);
      lamp.position.copy(camera.position).addScaledVector(lampDir, -0.9);
      // Only the stretch of wall between the lens and the fog is drawn; the clot joins once it is in reach.
      const i0 = Math.max(0, Math.floor((currentU - 5 / L) * nu)), i1 = Math.min(nu, Math.ceil((currentU + 30 / L) * nu));
      wallGeo.setDrawRange(i0 * nth * 6, (i1 - i0) * nth * 6);
      thrombus.visible = currentU > rupture.u - 30 / L;
      const drive = reduced ? 0.4 : 0.6 + state.beat * 1.4;
      drift(cells, Math.round(rbcN * density), rbc, rbcFar, 2.6 * drive, 0.1, 0.55, dt, camera.position, lampDir);
      drift(plts, Math.round(pltN * density), plt, plt, 2.4 * drive, 0.06, 0, dt, camera.position, lampDir);
      const back = currentU - 1.5 / L, span = 17.5 / L;
      for (let i = 0; i < wbcN; i++) {
        const c = wbcs[i];
        if (c.u < back || c.u > back + span) c.u = back + ((((c.u - back) % span) + span) % span);
        c.u += (dt * 0.35) / L;
        c.ang += dt * 0.6;
        frameAt(c.u, P, N, B);
        const r = lumenR(c.u, c.th) - 0.16;
        radial.copy(N).multiplyScalar(Math.cos(c.th)).addScaledVector(B, Math.sin(c.th));
        tmp.copy(P).addScaledVector(radial, r);
        table.tangent(c.u, T);
        q.setFromAxisAngle(radial.cross(T).normalize(), -c.ang);
        m4.compose(tmp, q, sc.setScalar(0.15));
        wbc.setMatrixAt(i, m4);
      }
      wbc.instanceMatrix.needsUpdate = true;
      ldlMat.uniforms.uTime.value = time;
      fibMat.opacity = 0.45 + state.beat * 0.2;
    },
  };
}
