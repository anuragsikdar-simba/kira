// Kira's on-screen presence: an original hooded entity whose face is a swarm of
// circuit shards with glowing red eyes, in a rainy night city. Procedural, so no
// model files ship. Loaded on demand with voice; the three.js bundle never
// touches the first paint.
import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, Color, CylinderGeometry, DoubleSide,
  Fog, Group, InstancedMesh, LatheGeometry, LineBasicMaterial, LineSegments, Mesh, MeshStandardMaterial, MeshBasicMaterial, CircleGeometry,
  Object3D, PerspectiveCamera, PointLight, Points, PointsMaterial, RepeatWrapping, Scene, SphereGeometry, SRGBColorSpace,
  Sprite, SpriteMaterial, Vector2, WebGLRenderer,
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const MOUTH_Y = -0.2;
const SHARDS = 1500;

/** Overlapping armour scales; `seams` draws only the dim red glow between them. */
function scaleTexture(seams) {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  g.fillStyle = seams ? '#000' : '#15171c';
  g.fillRect(0, 0, size, size);
  const step = 32;
  for (let row = -1; row < size / step * 2 + 1; row++) {
    for (let col = -1; col < size / step + 1; col++) {
      const x = col * step + (row % 2 ? step / 2 : 0);
      const y = row * step * 0.5;
      g.beginPath();
      g.arc(x, y, step * 0.62, 0, Math.PI);
      if (seams) {
        g.strokeStyle = '#5a0808';
        g.lineWidth = 2;
        g.stroke();
      } else {
        const fill = g.createRadialGradient(x, y + step * 0.2, 2, x, y + step * 0.3, step * 0.7);
        fill.addColorStop(0, '#3a3f49');
        fill.addColorStop(1, '#0c0d11');
        g.fillStyle = fill;
        g.fill();
        g.strokeStyle = '#05060a';
        g.lineWidth = 1.5;
        g.stroke();
      }
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.repeat.set(9, 5);
  if (!seams) texture.colorSpace = SRGBColorSpace;
  return texture;
}

function glowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const g = canvas.getContext('2d');
  const fill = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  fill.addColorStop(0, 'rgba(255,255,255,1)');
  fill.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  fill.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = fill;
  g.fillRect(0, 0, 64, 64);
  return new CanvasTexture(canvas);
}

/** Hood: a sphere left open at the front, with soft folds pushed into the cloth. */
function hoodGeometry(random) {
  const gap = 1.25;
  const geometry = new SphereGeometry(0.74, 72, 56, Math.PI / 2 + gap / 2, Math.PI * 2 - gap);
  const position = geometry.attributes.position;
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    const fold = Math.sin(Math.atan2(z, x) * 9 + y * 3.2) * 0.016 + (random() - 0.5) * 0.004;
    const length = Math.hypot(x, y, z) || 1;
    position.setXYZ(i, x + (x / length) * fold, y * 1.18 + (y > 0 ? 0 : y * 0.35), z + (z / length) * fold);
  }
  geometry.computeVertexNormals();
  return geometry;
}

export function mountAvatar({ getOutputVolume = () => 0, getInputVolume = () => 0, pixelRatio } = {}) {
  const random = rng(1337);
  const el = document.createElement('div');
  el.className = 'stage';

  const renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(pixelRatio ?? Math.min(window.devicePixelRatio || 1, 2));
  el.append(renderer.domElement);

  const scene = new Scene();
  scene.background = new Color(0x04060b);
  scene.fog = new Fog(0x04060b, 4.5, 11);
  const camera = new PerspectiveCamera(33, 1, 0.1, 40);
  camera.position.set(0, 0.2, 4.1);
  camera.lookAt(0, 0.02, 0);

  scene.add(new PointLight(0xb01818, 14, 9).translateX(-2.2).translateY(1.2).translateZ(-1.2));
  scene.add(new PointLight(0x2a5bff, 11, 9).translateX(2.4).translateY(0.4).translateZ(1.6));
  scene.add(new PointLight(0x6a7a99, 3, 7).translateY(1.6).translateZ(3));

  const entity = new Group();
  scene.add(entity);

  // Armoured torso and shoulders.
  const armour = new MeshStandardMaterial({
    map: scaleTexture(false),
    bumpMap: scaleTexture(false),
    bumpScale: 3,
    emissive: new Color(0xffffff),
    emissiveMap: scaleTexture(true),
    emissiveIntensity: 0.16,
    metalness: 0.75,
    roughness: 0.38,
  });
  // One lathed body: neck, sloped shoulders, chest. Flattened front to back.
  const profile = [[0.5, -0.4], [0.78, -0.5], [1.2, -0.66], [1.55, -0.95], [1.66, -1.35], [1.55, -2.2], [1.5, -3]].map(([r, y]) => new Vector2(r, y));
  const torso = new Mesh(new LatheGeometry(profile, 72), armour);
  torso.scale.z = 0.55;
  armour.side = DoubleSide;
  entity.add(torso);

  // Head group: hood, void behind the face, shards, eyes.
  const head = new Group();
  head.position.y = 0.2;
  entity.add(head);
  const cloth = new MeshStandardMaterial({ color: 0x0b0c10, roughness: 0.92, metalness: 0.05, side: DoubleSide });
  head.add(new Mesh(hoodGeometry(random), cloth));
  const cowl = new Mesh(new CylinderGeometry(0.66, 0.9, 0.3, 48, 1, true), cloth);
  cowl.position.y = -0.72;
  head.add(cowl);
  const hollow = new Mesh(new CircleGeometry(0.5, 40), new MeshBasicMaterial({ color: 0x010102 }));
  hollow.scale.set(0.86, 1.1, 1);
  hollow.position.set(0, 0, 0.1);
  head.add(hollow);

  // Face shards: positions fixed on a bulging jawed oval; motion is applied per frame.
  const shards = [];
  while (shards.length < SHARDS) {
    const y = (random() - 0.5) * 1.0;
    const rx = 0.36 * (y < 0 ? 1 + y * 0.95 : 1 - y * 0.25);
    const x = (random() * 2 - 1) * rx;
    const u = (x / rx) ** 2 + (y / 0.5) ** 2;
    if (u > 1) continue;
    const z = 0.14 + 0.2 * Math.sqrt(1 - u) + random() * 0.03;
    shards.push({
      x, y, z,
      size: 0.011 + random() * 0.03,
      phase: random() * Math.PI * 2,
      spin: [random() * 3, random() * 3, random() * 3],
      mouth: Math.abs(x) < 0.17 && Math.abs(y - MOUTH_Y) < 0.1,
      seam: false,
    });
  }
  for (let i = 0; i < 16; i++) {
    const x = -0.15 + (i / 15) * 0.3;
    shards.push({ x, y: MOUTH_Y, z: 0.3 - Math.abs(x) * 0.5, size: 0.012, phase: i, spin: [0, 0, 0], mouth: false, seam: true });
  }
  const dark = new InstancedMesh(
    new BoxGeometry(1, 1, 1),
    new MeshStandardMaterial({ color: 0x5a606d, emissive: 0x240606, metalness: 0.8, roughness: 0.28 }),
    shards.length,
  );
  head.add(dark);
  const link = new Object3D();
  const live = new Float32Array(shards.length * 3);
  const white = new Color(1, 1, 1);
  const seamColor = new Color();
  shards.forEach((s, i) => dark.setColorAt(i, white));

  // Circuit traces between neighbouring shards.
  const edges = [];
  for (let i = 0; i < shards.length; i++) {
    for (let j = i + 1; j < shards.length; j++) {
      const d = Math.hypot(shards[i].x - shards[j].x, shards[i].y - shards[j].y, shards[i].z - shards[j].z);
      if (d < 0.058 && random() < 0.85) edges.push(i, j);
    }
  }
  const linePositions = new Float32Array(edges.length * 3);
  const lineGeometry = new BufferGeometry();
  lineGeometry.setAttribute('position', new BufferAttribute(linePositions, 3));
  const lineMaterial = new LineBasicMaterial({ color: 0xff2a1a, transparent: true, opacity: 0.5, blending: AdditiveBlending, depthWrite: false });
  head.add(new LineSegments(lineGeometry, lineMaterial));

  // Eyes.
  const glow = glowTexture();
  const eyes = [-1, 1].map((side) => {
    const halo = new Sprite(new SpriteMaterial({ map: glow, color: 0xff1a12, blending: AdditiveBlending, transparent: true, depthWrite: false }));
    halo.position.set(side * 0.15, 0.1, 0.4);
    const core = new Sprite(new SpriteMaterial({ map: glow, color: 0xffb0a0, blending: AdditiveBlending, transparent: true, depthWrite: false }));
    core.position.copy(halo.position).setZ(0.41);
    head.add(halo, core);
    return { halo, core };
  });

  // Night rain and bokeh.
  const bokehCount = 70;
  const bokeh = new Float32Array(bokehCount * 3);
  const bokehColors = new Float32Array(bokehCount * 3);
  for (let i = 0; i < bokehCount; i++) {
    bokeh.set([(random() - 0.5) * 9, (random() - 0.35) * 5, -2.5 - random() * 3.5], i * 3);
    const tint = random() < 0.7 ? [0.35, 0.55, 1] : [1, 0.25, 0.2];
    bokehColors.set(tint.map((c) => c * (0.35 + random() * 0.65)), i * 3);
  }
  const bokehGeometry = new BufferGeometry();
  bokehGeometry.setAttribute('position', new BufferAttribute(bokeh, 3));
  bokehGeometry.setAttribute('color', new BufferAttribute(bokehColors, 3));
  scene.add(new Points(bokehGeometry, new PointsMaterial({ map: glow, size: 0.5, vertexColors: true, transparent: true, opacity: 0.55, blending: AdditiveBlending, depthWrite: false })));

  const dropCount = 160;
  const drops = new Float32Array(dropCount * 6);
  for (let i = 0; i < dropCount; i++) {
    const x = (random() - 0.5) * 8;
    const y = random() * 6 - 2.5;
    const z = -1.2 - random() * 3;
    drops.set([x, y, z, x, y - 0.18, z], i * 6);
  }
  const dropGeometry = new BufferGeometry();
  dropGeometry.setAttribute('position', new BufferAttribute(drops, 3));
  scene.add(new LineSegments(dropGeometry, new LineBasicMaterial({ color: 0x7f9bd6, transparent: true, opacity: 0.22, depthWrite: false })));

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new UnrealBloomPass(new Vector2(256, 256), 0.85, 0.65, 0.18));
  composer.addPass(new OutputPass());

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = el;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    composer.setSize(width, height);
    camera.aspect = width / height;
    camera.fov = width / height < 0.8 ? 44 : 33;
    camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(el);

  let mode = 'idle';
  let out = 0;
  let input = 0;
  let open = 0;
  let nextBlink = 2;
  let blink = 0;
  let frame = 0;
  let last = performance.now();
  let time = 0;

  const tick = (nowMs) => {
    frame = requestAnimationFrame(tick);
    if (!el.clientWidth || !el.clientHeight) return;
    const dt = Math.min((nowMs - last) / 1000, 0.05);
    last = nowMs;
    time += dt;

    const speaking = mode === 'speaking';
    const targetOut = speaking ? Math.min(1, getOutputVolume() * 1.8) : 0;
    out += (targetOut - out) * Math.min(1, dt * (targetOut > out ? 28 : 12));
    input += ((mode === 'listening' ? Math.min(1, getInputVolume() * 2.2) : 0) - input) * Math.min(1, dt * 10);
    open += (out - open) * Math.min(1, dt * 20);

    const agitation = 0.004 + out * 0.03 + input * 0.012;
    for (let i = 0; i < shards.length; i++) {
      const s = shards[i];
      const wob = Math.sin(time * 2.2 + s.phase);
      const ripple = Math.sin(time * 9 + s.phase * 3) * agitation;
      let { x, y, z } = s;
      if (s.mouth) {
        y += Math.sign(y - MOUTH_Y || 1) * open * 0.075;
        x *= 1 - open * 0.22;
      }
      link.position.set(x + ripple, y + wob * 0.004 + ripple * 0.6, z + ripple * 0.5);
      link.rotation.set(s.spin[0] + time * 0.3 * (s.spin[0] - 1.5), s.spin[1] + time * 0.2, s.spin[2]);
      const grow = s.seam ? 0.6 + out * 1.3 + input * 0.5 : 1 + (speaking ? out * 0.35 : 0);
      link.scale.setScalar(s.size * grow);
      link.updateMatrix();
      dark.setMatrixAt(i, link.matrix);
      if (s.seam) dark.setColorAt(i, seamColor.setRGB(1, 0.1 + out * 0.3, 0.05));
      live[i * 3] = link.position.x;
      live[i * 3 + 1] = link.position.y;
      live[i * 3 + 2] = link.position.z;
    }
    dark.instanceMatrix.needsUpdate = true;
    dark.instanceColor.needsUpdate = true;
    for (let e = 0; e < edges.length; e++) {
      linePositions.set(live.subarray(edges[e] * 3, edges[e] * 3 + 3), e * 3);
    }
    lineGeometry.attributes.position.needsUpdate = true;
    lineMaterial.opacity = 0.45 + out * 0.22 + input * 0.12 + Math.sin(time * 3) * 0.06;

    nextBlink -= dt;
    if (nextBlink < 0) {
      blink = 0.16;
      nextBlink = 2.5 + random() * 4;
    }
    blink = Math.max(0, blink - dt);
    const lid = blink > 0 ? 0.08 : mode === 'listening' ? 0.78 + input * 0.22 : mode === 'speaking' ? 1 : 0.62;
    const power = (mode === 'idle' ? 0.55 : 0.8) + out * 0.25 + input * 0.15 + Math.sin(time * 1.7) * 0.05;
    for (const eye of eyes) {
      eye.halo.scale.set(0.34 * power, 0.2 * power * lid, 1);
      eye.halo.material.opacity = Math.min(1, power);
      eye.core.scale.set(0.12 * power, 0.07 * power * lid, 1);
    }

    // Breathing, weight shift, and a small nod on each syllable.
    entity.position.y = Math.sin(time * 0.9) * 0.012;
    head.rotation.x = -0.02 + Math.sin(time * 0.7) * 0.01 + out * 0.045;
    head.rotation.y = Math.sin(time * 0.35) * 0.06 + (mode === 'listening' ? Math.sin(time * 0.9) * 0.02 : 0);
    torso.rotation.y = Math.sin(time * 0.3) * 0.02;

    const rain = dropGeometry.attributes.position;
    for (let i = 0; i < dropCount; i++) {
      let top = rain.array[i * 6 + 1] - dt * (5 + (i % 5));
      if (top < -3) top += 6.5;
      rain.array[i * 6 + 1] = top;
      rain.array[i * 6 + 4] = top - 0.18;
    }
    rain.needsUpdate = true;

    composer.render();
  };

  resize();
  frame = requestAnimationFrame(tick);

  return {
    el,
    canvas: renderer.domElement,
    setMode: (next) => (mode = next),
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      composer.dispose();
      renderer.dispose();
      el.remove();
    },
  };
}
