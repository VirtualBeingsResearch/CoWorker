export type Axis = 0 | 1 | 2;
type Layer = -1 | 0 | 1;
type Direction = -1 | 1;
export type Vector = readonly [number, number, number];

export type CubeTurn = { axis: Axis; layer: Layer; direction: Direction };

export const FACES = [
  { name: 'right', normal: [1, 0, 0], color: 'red' },
  { name: 'left', normal: [-1, 0, 0], color: 'orange' },
  { name: 'bottom', normal: [0, 1, 0], color: 'yellow' },
  { name: 'top', normal: [0, -1, 0], color: 'cream' },
  { name: 'front', normal: [0, 0, 1], color: 'green' },
  { name: 'back', normal: [0, 0, -1], color: 'blue' },
] as const;

type Sticker = { normal: Vector; color: (typeof FACES)[number]['color'] };
export type Cubelet = { id: string; position: Vector; stickers: readonly Sticker[] };

const AXES = [0, 1, 2] as const;
const LAYERS = [-1, 0, 1] as const;
const SLICES = AXES.flatMap(axis => LAYERS.map(layer => ({ axis, layer })));

export function sameVector(first: Vector, second: Vector) {
  return first.every((value, axis) => value === second[axis]);
}

// These quarter-turns match CSS rotateX/Y/Z in the screen's y-down coordinate system.
function rotate([x, y, z]: Vector, { axis, direction }: CubeTurn): Vector {
  if (axis === 0) return [x, -direction * z, direction * y];
  if (axis === 1) return [direction * z, y, -direction * x];
  return [-direction * y, direction * x, z];
}

export function turnCube(cube: readonly Cubelet[], turn: CubeTurn): Cubelet[] {
  return cube.map(piece => {
    if (piece.position[turn.axis] !== turn.layer) return piece;
    return {
      ...piece,
      position: rotate(piece.position, turn),
      stickers: piece.stickers.map(sticker => ({ ...sticker, normal: rotate(sticker.normal, turn) })),
    };
  });
}

export function randomTurn(previous?: CubeTurn): CubeTurn {
  const choices = SLICES.filter(slice => slice.axis !== previous?.axis || slice.layer !== previous.layer);
  const slice = choices[Math.floor(Math.random() * choices.length)];
  return { ...slice, direction: Math.random() < 0.5 ? -1 : 1 };
}

const SOLVED_CUBE: Cubelet[] = LAYERS.flatMap(x => LAYERS.flatMap(y => LAYERS.map(z => ({
  id: `${x},${y},${z}`,
  position: [x, y, z] as const,
  stickers: FACES.filter(({ normal }) => x * normal[0] + y * normal[1] + z * normal[2] === 1),
}))));

// Give the static view the same mixed-color appearance before the first automatic turn.
const STARTING_TURNS: CubeTurn[] = [
  { axis: 0, layer: 1, direction: 1 },
  { axis: 1, layer: -1, direction: -1 },
  { axis: 2, layer: 1, direction: 1 },
  { axis: 0, layer: 0, direction: -1 },
  { axis: 1, layer: 1, direction: 1 },
];

export const INITIAL_CUBE = STARTING_TURNS.reduce(turnCube, SOLVED_CUBE);
