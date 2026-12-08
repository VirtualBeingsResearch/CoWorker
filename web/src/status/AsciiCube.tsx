import { useEffect, useRef } from 'react';
import { FACES, INITIAL_CUBE, randomTurn, sameVector, turnCube, type Axis, type Cubelet, type CubeTurn, type Vector } from './cube-state';

const COLUMNS = 48;
const ROWS = 30;
const SIZE = 480;
const FRAME_MS = 125;
const SPIN_MS = 56_000;
const TURN_MS = 500;
const HALF_PIECE = 0.49;
const HALF_STICKER = 0.42;
const UNIT_AXES: readonly Vector[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const GLYPHS = [' ', '.', '%', '*', '=', '#', '+', '@'];

function rotation(axis: Axis, radians: number): (vector: Vector) => Vector {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  if (axis === 0) return ([x, y, z]) => [x, y * cos - z * sin, y * sin + z * cos];
  if (axis === 1) return ([x, y, z]) => [x * cos + z * sin, y, -x * sin + z * cos];
  return ([x, y, z]) => [x * cos - y * sin, x * sin + y * cos, z];
}

// The glyph grid is a small orthographic framebuffer. Keep only the closest face at each cell.
function rasterFace(
  [cx, cy, cz]: Vector,
  [ux, uy, uz]: Vector,
  [vx, vy, vz]: Vector,
  ink: number,
  cells: Uint8Array,
  depth: Float32Array,
) {
  const determinant = ux * vy - uy * vx;
  if (Math.abs(determinant) < 0.001) return;
  const xScale = COLUMNS / 5.8;
  const yScale = ROWS / 5.8;
  const reachX = HALF_PIECE * (Math.abs(ux) + Math.abs(vx));
  const reachY = HALF_PIECE * (Math.abs(uy) + Math.abs(vy));
  const left = Math.max(0, Math.floor(COLUMNS / 2 + (cx - reachX) * xScale));
  const right = Math.min(COLUMNS - 1, Math.floor(COLUMNS / 2 + (cx + reachX) * xScale));
  const top = Math.max(0, Math.floor(ROWS / 2 + (cy - reachY) * yScale));
  const bottom = Math.min(ROWS - 1, Math.floor(ROWS / 2 + (cy + reachY) * yScale));
  for (let row = top; row <= bottom; row++) {
    const dy = (row + 0.5 - ROWS / 2) / yScale - cy;
    for (let col = left; col <= right; col++) {
      const dx = (col + 0.5 - COLUMNS / 2) / xScale - cx;
      const u = (dx * vy - dy * vx) / determinant;
      const v = (dy * ux - dx * uy) / determinant;
      const distance = Math.max(Math.abs(u), Math.abs(v));
      const index = row * COLUMNS + col;
      const z = cz + u * uz + v * vz;
      if (distance > HALF_PIECE || z <= depth[index]) continue;
      depth[index] = z;
      cells[index] = distance <= HALF_STICKER ? ink : 1;
    }
  }
}

type ActiveTurn = { move: CubeTurn; start: number };
type Motion = {
  cube: readonly Cubelet[];
  elapsed: number;
  nextTurn: number;
  turn?: ActiveTurn;
  previousTurn?: CubeTurn;
  direction: number;
};

function renderFrame(motion: Motion, cells: Uint8Array, depth: Float32Array) {
  cells.fill(0);
  depth.fill(-Infinity);
  const phase = motion.direction * 2 * Math.PI * (motion.elapsed % SPIN_MS) / SPIN_MS;
  const pitch = rotation(0, -25 * Math.PI / 180 + phase);
  const yaw = rotation(1, -34 * Math.PI / 180 + 2 * phase);
  const view = (vector: Vector) => pitch(yaw(vector));
  const { turn } = motion;
  const progress = turn ? (motion.elapsed - turn.start) / TURN_MS : 0;
  const sliceRotation = turn && rotation(turn.move.axis, turn.move.direction * Math.PI / 2 * progress);
  const orientSlice = (vector: Vector) => view(sliceRotation ? sliceRotation(vector) : vector);

  for (const piece of motion.cube) {
    const orient = turn && piece.position[turn.move.axis] === turn.move.layer ? orientSlice : view;
    const [x, y, z] = orient(piece.position);
    for (const [index, face] of FACES.entries()) {
      const normal = orient(face.normal);
      if (normal[2] <= 0.001) continue;
      const center: Vector = [x + normal[0] * HALF_PIECE, y + normal[1] * HALF_PIECE, z + normal[2] * HALF_PIECE];
      const axis = Math.floor(index / 2);
      const u = orient(UNIT_AXES[(axis + 1) % 3]);
      const v = orient(UNIT_AXES[(axis + 2) % 3]);
      const sticker = piece.stickers.find(({ normal }) => sameVector(normal, face.normal));
      const ink = sticker ? FACES.findIndex(({ color }) => color === sticker.color) + 2 : 1;
      rasterFace(center, u, v, ink, cells, depth);
    }
  }
}

function paintFrame(context: CanvasRenderingContext2D, cells: Uint8Array, colors: string[]) {
  context.clearRect(0, 0, SIZE, SIZE);
  for (let row = 0; row < ROWS; row++) {
    for (let start = 0; start < COLUMNS;) {
      const ink = cells[row * COLUMNS + start];
      let end = start + 1;
      while (end < COLUMNS && cells[row * COLUMNS + end] === ink) end++;
      if (ink) {
        context.fillStyle = colors[ink];
        context.fillText(GLYPHS[ink].repeat(end - start), start * SIZE / COLUMNS, (row + 0.5) * SIZE / ROWS);
      }
      start = end;
    }
  }
}

function advance(motion: Motion) {
  motion.elapsed += FRAME_MS;
  if (motion.turn && motion.elapsed - motion.turn.start >= TURN_MS) {
    const { move } = motion.turn;
    motion.cube = turnCube(motion.cube, move);
    motion.previousTurn = move;
    motion.turn = undefined;
    motion.nextTurn = motion.elapsed + 850 + Math.random() * 450;
  } else if (!motion.turn && motion.elapsed >= motion.nextTurn) {
    motion.turn = { move: randomTurn(motion.previousTurn), start: motion.elapsed };
  }
}

export function AsciiCube({ paused }: { paused: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const motion = useRef<Motion>(null);

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    motion.current ??= { cube: INITIAL_CUBE, elapsed: 0, nextTurn: 1000, direction: Math.random() < 0.5 ? -1 : 1 };
    const state = motion.current;
    const cells = new Uint8Array(COLUMNS * ROWS);
    const depth = new Float32Array(cells.length);
    const style = getComputedStyle(element);
    const colors = ['', style.color, ...FACES.map(({ color }) => style.getPropertyValue(`--web-cube-${color}`).trim())];
    context.font = `${SIZE / COLUMNS / 0.6}px monospace`;
    context.textBaseline = 'middle';

    function draw() {
      if (!context) return;
      renderFrame(state, cells, depth);
      paintFrame(context, cells, colors);
    }
    draw();
    if (paused) return;
    const timer = setInterval(() => {
      advance(state);
      draw();
    }, FRAME_MS);
    return () => clearInterval(timer);
  }, [paused]);

  return <canvas ref={canvas} className="status-cube-ascii" width={SIZE} height={SIZE} aria-hidden="true" />;
}
