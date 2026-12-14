/**
 * The map shape the settings page draws, whatever the robot sent.
 *
 * V1 robots (RRMap blobs, see v1_map_parser.ts) and Q10 robots (B01 map and
 * trace packets, see q10_map.ts) both end up here, in grid-cell coordinates:
 * x grows to the right and y grows downwards, one unit per map cell, the
 * cell (0, 0) spanning [0, 1) on both axes. Angles are in degrees, clockwise
 * from +x as drawn on screen.
 */

/** Cell values of MapModel.grid. A room's cells hold ROOM_CELL_BASE + id. */
export const CELL_OUTSIDE = 0;
export const CELL_WALL = 1;
export const CELL_FLOOR = 2;
export const ROOM_CELL_BASE = 64;
export const MAX_ROOM_ID = 255 - ROOM_CELL_BASE;

export interface MapPoint {
  x: number;
  y: number;
}

export interface MapPose extends MapPoint {
  // null when the robot did not report one.
  angle: number | null;
}

export interface MapRoom {
  id: number;
  name: string | null;
  // Where the room's name reads best: the cell furthest from its edges.
  label: MapPoint;
}

export interface MapModel {
  source: "v1" | "q10";
  width: number;
  height: number;
  // Run-length encoded cells, base64 (see encodeGrid).
  grid: string;
  rooms: MapRoom[];
  charger: MapPose | null;
  robot: MapPose | null;
  // Flat x, y pairs, oldest first.
  path: number[];
  // Polygons as flat x, y lists.
  noGo: number[][];
  noMop: number[][];
  // Segments as [x0, y0, x1, y1].
  walls: number[][];
  // Rooms the running clean covers (V1 segment cleaning), else empty.
  activeRooms: number[];
  // The room under the robot, or null.
  currentRoom: number | null;
}

/**
 * A heading in a map whose y axis points up, as drawn on screen (y down).
 * Avoids -0, which reads oddly in JSON and tests.
 */
export function screenAngle(mapAngle: number): number {
  return mapAngle === 0 ? 0 : -mapAngle;
}

/** Round to one decimal: plenty for drawing, and keeps the JSON small. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Run-length encode the cells as (value, run length as LEB128) pairs, then
 * base64. A floor plan is mostly long runs, so a 400 x 400 map shrinks from
 * 160 kB to a few kB.
 */
export function encodeGrid(cells: Uint8Array): string {
  const out: number[] = [];
  let index = 0;
  while (index < cells.length) {
    const value = cells[index];
    let run = 1;
    while (index + run < cells.length && cells[index + run] === value) {
      run++;
    }
    out.push(value);
    let remaining = run;
    while (remaining >= 0x80) {
      out.push((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 0x80);
    }
    out.push(remaining);
    index += run;
  }
  return Buffer.from(out).toString("base64");
}

/** The inverse of encodeGrid. Throws when the data does not fill the grid. */
export function decodeGrid(encoded: string, size: number): Uint8Array {
  const data = Buffer.from(encoded, "base64");
  const cells = new Uint8Array(size);
  let position = 0;
  let filled = 0;
  while (position < data.length) {
    const value = data[position++];
    let run = 0;
    let shift = 1;
    for (;;) {
      if (position >= data.length) {
        throw new Error("Grid data ends inside a run length");
      }
      const byte = data[position++];
      run += (byte & 0x7f) * shift;
      shift *= 0x80;
      if (byte < 0x80) {
        break;
      }
    }
    if (filled + run > size) {
      throw new Error("Grid data overflows the grid");
    }
    cells.fill(value, filled, filled + run);
    filled += run;
  }
  if (filled !== size) {
    throw new Error("Grid data does not fill the grid");
  }
  return cells;
}

export function roomIdOfCell(value: number): number | null {
  return value >= ROOM_CELL_BASE ? value - ROOM_CELL_BASE : null;
}

/**
 * For every room, the cell furthest from the room's edges (a chamfer
 * distance to the nearest cell of any other value), so a name sits inside an
 * L-shaped room rather than at its centroid, which can fall outside it.
 */
export function roomLabelPoints(
  cells: Uint8Array,
  width: number,
  height: number
): Map<number, MapPoint> {
  const size = width * height;
  const far = 1e9;
  const distance = new Float64Array(size);
  for (let index = 0; index < size; index++) {
    const value = cells[index];
    if (value < ROOM_CELL_BASE) {
      distance[index] = 0;
      continue;
    }
    const x = index % width;
    const y = (index - x) / width;
    const edge =
      x === 0 ||
      y === 0 ||
      x === width - 1 ||
      y === height - 1 ||
      cells[index - 1] !== value ||
      cells[index + 1] !== value ||
      cells[index - width] !== value ||
      cells[index + width] !== value;
    distance[index] = edge ? 1 : far;
  }

  const diagonal = Math.SQRT2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (distance[index] === 0) {
        continue;
      }
      let best = distance[index];
      if (x > 0) best = Math.min(best, distance[index - 1] + 1);
      if (y > 0) {
        best = Math.min(best, distance[index - width] + 1);
        if (x > 0)
          best = Math.min(best, distance[index - width - 1] + diagonal);
        if (x < width - 1)
          best = Math.min(best, distance[index - width + 1] + diagonal);
      }
      distance[index] = best;
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const index = y * width + x;
      if (distance[index] === 0) {
        continue;
      }
      let best = distance[index];
      if (x < width - 1) best = Math.min(best, distance[index + 1] + 1);
      if (y < height - 1) {
        best = Math.min(best, distance[index + width] + 1);
        if (x < width - 1)
          best = Math.min(best, distance[index + width + 1] + diagonal);
        if (x > 0)
          best = Math.min(best, distance[index + width - 1] + diagonal);
      }
      distance[index] = best;
    }
  }

  const bestByRoom = new Map<number, { index: number; distance: number }>();
  for (let index = 0; index < size; index++) {
    const id = roomIdOfCell(cells[index]);
    if (id === null) {
      continue;
    }
    const current = bestByRoom.get(id);
    if (!current || distance[index] > current.distance) {
      bestByRoom.set(id, { index, distance: distance[index] });
    }
  }

  const points = new Map<number, MapPoint>();
  for (const [id, { index }] of bestByRoom) {
    const x = index % width;
    points.set(id, { x: x + 0.5, y: (index - x) / width + 0.5 });
  }
  return points;
}

/**
 * The room under a point. The robot's centre can sit on a wall or doorway
 * cell for a moment, so a small neighbourhood is searched when the cell
 * itself is not a room; two different rooms nearby leave it unknown rather
 * than name the wrong one.
 */
export function roomAt(
  cells: Uint8Array,
  width: number,
  height: number,
  point: MapPoint,
  searchRadius = 2
): number | null {
  const column = Math.floor(point.x);
  const row = Math.floor(point.y);
  const idAt = (x: number, y: number): number | null =>
    x >= 0 && y >= 0 && x < width && y < height
      ? roomIdOfCell(cells[y * width + x])
      : null;

  const exact = idAt(column, row);
  if (exact !== null) {
    return exact;
  }
  for (let radius = 1; radius <= searchRadius; radius++) {
    const found = new Set<number>();
    for (let y = row - radius; y <= row + radius; y++) {
      for (let x = column - radius; x <= column + radius; x++) {
        const id = idAt(x, y);
        if (id !== null) {
          found.add(id);
        }
      }
    }
    if (found.size === 1) {
      return found.values().next().value as number;
    }
    if (found.size > 1) {
      return null;
    }
  }
  return null;
}
