"use client";

import { Component, type ReactNode, useEffect, useState } from "react";
import { Canvas, useFrame } from "@react-three/fiber";
import * as THREE from "three";

const NODE_COUNT = 70;
const MAX_LINKS = 280;
const PULSE_COUNT = 30;
const LINK_DISTANCE = 4.1;
const LINK_DISTANCE_SQ = LINK_DISTANCE * LINK_DISTANCE;

const NODE_COLORS = [
  new THREE.Color("#00e5a8"),
  new THREE.Color("#00e5a8"),
  new THREE.Color("#22d3ee"),
  new THREE.Color("#8b5cf6"),
];

interface FrameState {
  clock: { elapsedTime: number };
  camera: THREE.Camera;
  size: { width: number; height: number };
}

class SafeCanvas extends Component<{ children: ReactNode }, { failed: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

function makeGlowTexture(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const gradient = ctx.createRadialGradient(
      size / 2,
      size / 2,
      0,
      size / 2,
      size / 2,
      size / 2,
    );
    gradient.addColorStop(0, "rgba(255, 255, 255, 1)");
    gradient.addColorStop(0.32, "rgba(255, 255, 255, 0.55)");
    gradient.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

interface SignalEngine {
  root: THREE.Group;
  pointer: { x: number; y: number };
  update(state: FrameState, rawDelta: number, paused: boolean): void;
  dispose(): void;
}

function createSignalEngine(): SignalEngine {
  const positions = new Float32Array(NODE_COUNT * 3);
  const velocities = new Float32Array(NODE_COUNT * 3);
  const baseColors = new Float32Array(NODE_COUNT * 3);
  const phases = new Float32Array(NODE_COUNT);
  const speeds = new Float32Array(NODE_COUNT);

  for (let i = 0; i < NODE_COUNT; i++) {
    positions[i * 3] = (Math.random() - 0.5) * 18;
    positions[i * 3 + 1] = (Math.random() - 0.5) * 13;
    positions[i * 3 + 2] = (Math.random() - 0.5) * 9;
    velocities[i * 3] = (Math.random() - 0.5) * 0.26;
    velocities[i * 3 + 1] = (Math.random() - 0.5) * 0.2;
    velocities[i * 3 + 2] = (Math.random() - 0.5) * 0.14;
    const color = NODE_COLORS[Math.floor(Math.random() * NODE_COLORS.length)];
    if (color) {
      baseColors[i * 3] = color.r;
      baseColors[i * 3 + 1] = color.g;
      baseColors[i * 3 + 2] = color.b;
    }
    phases[i] = Math.random() * Math.PI * 2;
    speeds[i] = 0.35 + Math.random() * 0.85;
  }

  const linkPositions = new Float32Array(MAX_LINKS * 6);
  const linkColors = new Float32Array(MAX_LINKS * 6);
  const linkPairs = new Int32Array(MAX_LINKS * 2);
  const pulsePositions = new Float32Array(PULSE_COUNT * 3);
  const pulseProgress = new Float32Array(PULSE_COUNT);
  const pulseSpeeds = new Float32Array(PULSE_COUNT);
  const pulseSlots = new Int32Array(PULSE_COUNT).fill(-1);
  for (let i = 0; i < PULSE_COUNT; i++) {
    pulseSpeeds[i] = 0.22 + Math.random() * 0.38;
  }

  const glow = makeGlowTexture();

  const nodeGeometry = new THREE.BufferGeometry();
  nodeGeometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(NODE_COUNT * 3), 3),
  );
  nodeGeometry.setAttribute(
    "color",
    new THREE.BufferAttribute(new Float32Array(NODE_COUNT * 3), 3),
  );
  const nodeMaterial = new THREE.PointsMaterial({
    size: 0.17,
    map: glow,
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });

  const linkGeometry = new THREE.BufferGeometry();
  linkGeometry.setAttribute("position", new THREE.BufferAttribute(linkPositions, 3));
  linkGeometry.setAttribute("color", new THREE.BufferAttribute(linkColors, 3));
  const linkMaterial = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const pulseGeometry = new THREE.BufferGeometry();
  pulseGeometry.setAttribute("position", new THREE.BufferAttribute(pulsePositions, 3));
  const pulseMaterial = new THREE.PointsMaterial({
    size: 0.15,
    color: new THREE.Color("#c9ffea"),
    map: glow,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });

  const root = new THREE.Group();
  root.add(
    new THREE.Points(nodeGeometry, nodeMaterial),
    new THREE.LineSegments(linkGeometry, linkMaterial),
    new THREE.Points(pulseGeometry, pulseMaterial),
  );

  const pointer = { x: 0, y: 0 };

  function update(state: FrameState, rawDelta: number, paused: boolean): void {
    const dt = Math.min(rawDelta, 0.05);
    const t = state.clock.elapsedTime;

    const aspect = state.size.width / Math.max(state.size.height, 1);
    const bx = THREE.MathUtils.clamp(5.4 * Math.max(1, aspect * 0.75), 5, 14);
    const by = THREE.MathUtils.clamp(6.4 * Math.min(1, aspect * 0.6) + 2.4, 4.5, 10);
    const bz = 4.5;

    if (!paused) {
      for (let i = 0; i < NODE_COUNT; i++) {
        const ix = i * 3;
        const iy = ix + 1;
        const iz = ix + 2;
        positions[ix] += (velocities[ix] + Math.sin(t * 0.22 + phases[i]) * 0.06) * dt;
        positions[iy] += (velocities[iy] + Math.cos(t * 0.18 + phases[i]) * 0.05) * dt;
        positions[iz] += velocities[iz] * dt;

        if (positions[ix] > bx || positions[ix] < -bx) {
          velocities[ix] *= -1;
          positions[ix] = THREE.MathUtils.clamp(positions[ix], -bx, bx);
        }
        if (positions[iy] > by || positions[iy] < -by) {
          velocities[iy] *= -1;
          positions[iy] = THREE.MathUtils.clamp(positions[iy], -by, by);
        }
        if (positions[iz] > bz || positions[iz] < -bz) {
          velocities[iz] *= -1;
          positions[iz] = THREE.MathUtils.clamp(positions[iz], -bz, bz);
        }
      }
    }

    const nodePositionAttr = nodeGeometry.attributes.position;
    const nodeColorAttr = nodeGeometry.attributes.color;
    const np = nodePositionAttr.array as Float32Array;
    const nc = nodeColorAttr.array as Float32Array;
    for (let i = 0; i < NODE_COUNT; i++) {
      const ix = i * 3;
      np[ix] = positions[ix];
      np[ix + 1] = positions[ix + 1];
      np[ix + 2] = positions[ix + 2];
      const twinkle = paused
        ? 0.7
        : 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * speeds[i] + phases[i]));
      nc[ix] = baseColors[ix] * twinkle;
      nc[ix + 1] = baseColors[ix + 1] * twinkle;
      nc[ix + 2] = baseColors[ix + 2] * twinkle;
    }
    nodePositionAttr.needsUpdate = true;
    nodeColorAttr.needsUpdate = true;

    let pairCount = 0;
    if (!paused) {
      const lp = linkPositions;
      const lc = linkColors;
      for (let i = 0; i < NODE_COUNT && pairCount < MAX_LINKS; i++) {
        const ix = i * 3;
        for (let j = i + 1; j < NODE_COUNT && pairCount < MAX_LINKS; j++) {
          const jx = j * 3;
          const dx = positions[ix] - positions[jx];
          const dy = positions[ix + 1] - positions[jx + 1];
          const dz = positions[ix + 2] - positions[jx + 2];
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq > LINK_DISTANCE_SQ) continue;

          const intensity = 1 - Math.sqrt(distSq) / LINK_DISTANCE;
          const strength = 0.05 + 0.42 * intensity * intensity;
          const r = ((baseColors[ix] + baseColors[jx]) / 2) * strength;
          const g = ((baseColors[ix + 1] + baseColors[jx + 1]) / 2) * strength;
          const b = ((baseColors[ix + 2] + baseColors[jx + 2]) / 2) * strength;

          const v = pairCount * 6;
          lp[v] = positions[ix];
          lp[v + 1] = positions[ix + 1];
          lp[v + 2] = positions[ix + 2];
          lp[v + 3] = positions[jx];
          lp[v + 4] = positions[jx + 1];
          lp[v + 5] = positions[jx + 2];
          lc[v] = r;
          lc[v + 1] = g;
          lc[v + 2] = b;
          lc[v + 3] = r;
          lc[v + 4] = g;
          lc[v + 5] = b;

          linkPairs[pairCount * 2] = i;
          linkPairs[pairCount * 2 + 1] = j;
          pairCount++;
        }
      }
      linkGeometry.setDrawRange(0, pairCount * 2);
      linkGeometry.attributes.position.needsUpdate = true;
      linkGeometry.attributes.color.needsUpdate = true;
    }

    const pp = pulsePositions;
    let activePulses = 0;
    if (!paused && pairCount > 0) {
      for (let p = 0; p < PULSE_COUNT; p++) {
        let slot = pulseSlots[p];
        if (slot < 0 || slot >= pairCount) {
          slot = Math.floor(Math.random() * pairCount);
          pulseSlots[p] = slot;
          pulseProgress[p] = Math.random() * 0.4;
        }
        pulseProgress[p] += pulseSpeeds[p] * dt;
        if (pulseProgress[p] >= 1) {
          pulseProgress[p] = 0;
          pulseSlots[p] = Math.floor(Math.random() * pairCount);
          slot = pulseSlots[p];
        }

        const a = linkPairs[slot * 2] * 3;
        const bIdx = linkPairs[slot * 2 + 1] * 3;
        const progress = pulseProgress[p];
        pp[p * 3] = positions[a] + (positions[bIdx] - positions[a]) * progress;
        pp[p * 3 + 1] = positions[a + 1] + (positions[bIdx + 1] - positions[a + 1]) * progress;
        pp[p * 3 + 2] = positions[a + 2] + (positions[bIdx + 2] - positions[a + 2]) * progress;
        activePulses++;
      }
      pulseGeometry.attributes.position.needsUpdate = true;
    }
    pulseGeometry.setDrawRange(0, activePulses);

    if (!paused) {
      root.rotation.y = Math.sin(t * 0.045) * 0.14;
      root.rotation.x = Math.cos(t * 0.038) * 0.07;

      const k = 1 - Math.exp(-rawDelta * 2.4);
      const camera = state.camera;
      camera.position.x += (pointer.x * 0.9 - camera.position.x) * k;
      camera.position.y += (0.2 + pointer.y * 0.55 - camera.position.y) * k;
      camera.lookAt(0, 0, 0);
    }
  }

  function dispose(): void {
    root.clear();
    nodeGeometry.dispose();
    linkGeometry.dispose();
    pulseGeometry.dispose();
    nodeMaterial.dispose();
    linkMaterial.dispose();
    pulseMaterial.dispose();
    glow.dispose();
  }

  return { root, pointer, update, dispose };
}

function SignalField({ paused }: { paused: boolean }) {
  const [engine] = useState(createSignalEngine);

  useEffect(() => {
    return () => engine.dispose();
  }, [engine]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      engine.pointer.x = (event.clientX / window.innerWidth) * 2 - 1;
      engine.pointer.y = -((event.clientY / window.innerHeight) * 2 - 1);
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => window.removeEventListener("pointermove", onMove);
  }, [engine]);

  useFrame((state, delta) => {
    engine.update(state, delta, paused);
  });

  return <primitive object={engine.root} />;
}

export default function SignalNetworkBackground() {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  return (
    <SafeCanvas>
      <Canvas
        dpr={[1, 1.75]}
        camera={{ position: [0, 0.2, 11], fov: 42 }}
        frameloop={reduced ? "demand" : "always"}
        gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
        style={{ position: "absolute", inset: 0 }}
      >
        <SignalField paused={reduced} />
      </Canvas>
    </SafeCanvas>
  );
}
