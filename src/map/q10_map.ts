/**
 * Q10 (protocol B01) maps in the settings page's shape.
 *
 * A Q10 pushes its map and its cleaning path as separate packets (decoded by
 * roborockLib/lib/b01Q10.js), and its no-go zones and virtual walls as data
 * points. Each uses its own units, so they are brought onto the map grid
 * here:
 * - the grid is 50 mm per cell, top row first;
 * - zones, walls and erase areas are in 5 mm units around the origin the
 *   map packet's header gives;
 * - path points are in 2.5 mm units around the same origin.
 * The header's origin and resolution are taken as they are; the path is
 * only drawn when most of it then lands on floor, so a header read wrongly
 * shows a map without a path rather than a path through the walls.
 *
 * The transforms follow python-roborock's Q10 map renderer
 * (roborock/map/b01_q10_render.py, Apache-2.0). They have not been checked
 * against a Q10 here, which is why the map view marks Q10 maps as beta.
 */

import {
  CELL_FLOOR,
  CELL_OUTSIDE,
  CELL_WALL,
  MAX_ROOM_ID,
  MapModel,
  MapPose,
  ROOM_CELL_BASE,
  encodeGrid,
  round1,
  roomAt,
  roomLabelPoints,
  screenAngle,
} from "./map_model";

/** A decoded map packet (b01Q10.parseMapPacket). */
export interface Q10MapPacket {
  kind: number;
  mapId: number;
  width: number;
  height: number;
  grid: Uint8Array;
  rooms: Array<{ id: number; name: string; pixelValue: number }>;
  eraseZones: number[][][];
  header: {
    originX: number;
    originY: number;
    resolution: number;
    chargerX: number;
    chargerY: number;
    chargerPhi: number;
  };
}

/** A decoded cleaning-path packet (b01Q10.parseTracePacket). */
export interface Q10TracePacket {
  session: number;
  heading: number;
  points: number[][];
}

/** A decoded restriction zone (b01Q10.parseZoneBlob). */
export interface Q10Zone {
  type: number;
  vertices: number[][];
}

export interface Q10MapInput {
  map: Q10MapPacket;
  // The latest path packet, or null.
  trace: Q10TracePacket | null;
  zones: Q10Zone[];
  // [x0, y0, x1, y1] each.
  walls: number[][];
  // On the dock: the path is from an earlier clean, so it is not drawn.
  docked: boolean;
}

const VALUE_BACKGROUND = 243;
const VALUE_UNASSIGNED_FLOOR = 240;
const VALUE_WALL_FROM = 240;
const ZONE_NO_MOP = 2;
const ZONE_DOOR_THRESHOLD = 3;
// Header origin and dock fields are tenths of a cell.
const HEADER_UNITS_PER_CELL = 10;
// Per header resolution unit (5 = 50 mm per cell): 5 mm vector units and
// 2.5 mm path units.
const VECTOR_UNITS_PER_RESOLUTION = 2;
const TRACE_UNITS_PER_RESOLUTION = 4;
// Path units per cell the header may plausibly give.
const TRACE_RESOLUTION_MIN = 12;
const TRACE_RESOLUTION_MAX = 26;
// Share of path points that must land on floor for the path to be drawn.
const PATH_ON_FLOOR_SHARE = 0.5;
// How far in front of the dock a docked robot is drawn, in cells.
const DOCKED_ROBOT_OFFSET = 4;

interface Transform {
  scale: number;
  originX: number;
  originY: number;
}

function isFloorValue(value: number): boolean {
  return value === VALUE_UNASSIGNED_FLOOR || (value > 0 && value < 240);
}

function toCells(map: Q10MapPacket): Uint8Array {
  const roomIds = new Set(map.rooms.map((room) => room.id));
  const cells = new Uint8Array(map.width * map.height);
  for (let index = 0; index < cells.length; index++) {
    const value = map.grid[index];
    if (value === 0 || value === VALUE_BACKGROUND) {
      cells[index] = CELL_OUTSIDE;
    } else if (value === VALUE_UNASSIGNED_FLOOR) {
      cells[index] = CELL_FLOOR;
    } else if (value >= VALUE_WALL_FROM) {
      cells[index] = CELL_WALL;
    } else if (
      value % 4 === 0 &&
      roomIds.has(value / 4) &&
      value / 4 <= MAX_ROOM_ID
    ) {
      cells[index] = ROOM_CELL_BASE + value / 4;
    } else {
      cells[index] = CELL_FLOOR;
    }
  }
  return cells;
}

// The header's origin as a transform for the given units per resolution
// step, or null for a keepalive packet that carries no origin.
function headerTransform(
  map: Q10MapPacket,
  unitsPerResolution: number
): Transform | null {
  const { originX, originY, resolution } = map.header;
  if (resolution <= 0 || (originX === 0 && originY === 0)) {
    return null;
  }
  return {
    scale: resolution * unitsPerResolution,
    originX: originX / HEADER_UNITS_PER_CELL,
    originY: originY / HEADER_UNITS_PER_CELL,
  };
}

function project(transform: Transform, x: number, y: number): number[] {
  return [
    x / transform.scale + transform.originX,
    transform.originY - y / transform.scale,
  ];
}

function pathTransform(
  map: Q10MapPacket,
  points: number[][]
): Transform | null {
  const transform = headerTransform(map, TRACE_UNITS_PER_RESOLUTION);
  if (
    !transform ||
    transform.scale < TRACE_RESOLUTION_MIN ||
    transform.scale > TRACE_RESOLUTION_MAX ||
    points.length === 0
  ) {
    return null;
  }
  const stride = Math.max(1, Math.floor(points.length / 256));
  let sampled = 0;
  let onFloor = 0;
  for (let index = 0; index < points.length; index += stride) {
    sampled++;
    const [x, y] = project(transform, points[index][0], points[index][1]);
    const column = Math.floor(x);
    const row = Math.floor(y);
    if (
      column >= 0 &&
      row >= 0 &&
      column < map.width &&
      row < map.height &&
      isFloorValue(map.grid[row * map.width + column])
    ) {
      onFloor++;
    }
  }
  return onFloor >= sampled * PATH_ON_FLOOR_SHARE ? transform : null;
}

// Blank the cells the app's Erase tool removed (the bounding box of each
// erase polygon), as the Roborock app does.
function eraseCells(
  cells: Uint8Array,
  map: Q10MapPacket,
  transform: Transform
): void {
  for (const polygon of map.eraseZones) {
    if (polygon.length === 0) {
      continue;
    }
    const projected = polygon.map(([x, y]) => project(transform, x, y));
    const xs = projected.map((point) => point[0]);
    const ys = projected.map((point) => point[1]);
    const fromX = Math.max(0, Math.ceil(Math.min(...xs) - 0.5));
    const toX = Math.min(map.width - 1, Math.floor(Math.max(...xs) - 0.5));
    const fromY = Math.max(0, Math.ceil(Math.min(...ys) - 0.5));
    const toY = Math.min(map.height - 1, Math.floor(Math.max(...ys) - 0.5));
    for (let row = fromY; row <= toY; row++) {
      cells.fill(
        CELL_OUTSIDE,
        row * map.width + fromX,
        row * map.width + toX + 1
      );
    }
  }
}

function charger(map: Q10MapPacket): MapPose | null {
  const { chargerX, chargerY, chargerPhi } = map.header;
  if (
    (chargerX === 0 && chargerY === 0) ||
    chargerX === -1 ||
    chargerY === -1
  ) {
    return null;
  }
  return {
    x: round1(chargerX / HEADER_UNITS_PER_CELL),
    y: round1(chargerY / HEADER_UNITS_PER_CELL),
    angle: screenAngle(chargerPhi),
  };
}

export function q10MapToModel(input: Q10MapInput): MapModel {
  const { map } = input;
  const cells = toCells(map);
  const vectors = headerTransform(map, VECTOR_UNITS_PER_RESOLUTION);
  if (vectors) {
    eraseCells(cells, map, vectors);
  }

  const dock = charger(map);
  let robot: MapPose | null = null;
  const path: number[] = [];
  const points = input.trace && !input.docked ? input.trace.points : [];
  const trace = pathTransform(map, points);
  if (trace && input.trace) {
    for (const [x, y] of points) {
      const [px, py] = project(trace, x, y);
      path.push(round1(px), round1(py));
    }
    robot = {
      x: path[path.length - 2],
      y: path[path.length - 1],
      angle: screenAngle(input.trace.heading),
    };
  } else if (input.docked && dock && dock.angle !== null) {
    // A docked robot sends no position: draw it in front of the dock.
    const radians = (dock.angle * Math.PI) / 180;
    robot = {
      x: round1(dock.x + DOCKED_ROBOT_OFFSET * Math.cos(radians)),
      y: round1(dock.y + DOCKED_ROBOT_OFFSET * Math.sin(radians)),
      angle: dock.angle,
    };
  }

  const flat = (vertices: number[][]): number[] =>
    vectors
      ? vertices.flatMap(([x, y]) =>
          project(vectors, x, y).map((value) => round1(value))
        )
      : [];
  const zones = vectors ? input.zones : [];

  const labels = roomLabelPoints(cells, map.width, map.height);
  const names = new Map(map.rooms.map((room) => [room.id, room.name]));
  const rooms = [...labels.entries()]
    .sort(([a], [b]) => a - b)
    .map(([id, label]) => ({ id, name: names.get(id) ?? null, label }));

  return {
    source: "q10",
    width: map.width,
    height: map.height,
    grid: encodeGrid(cells),
    rooms,
    charger: dock,
    robot,
    path,
    noGo: zones
      .filter(
        (zone) => zone.type !== ZONE_NO_MOP && zone.type !== ZONE_DOOR_THRESHOLD
      )
      .map((zone) => flat(zone.vertices)),
    noMop: zones
      .filter((zone) => zone.type === ZONE_NO_MOP)
      .map((zone) => flat(zone.vertices)),
    walls: vectors
      ? input.walls.map(([x0, y0, x1, y1]) =>
          flat([
            [x0, y0],
            [x1, y1],
          ])
        )
      : [],
    activeRooms: [],
    currentRoom: robot ? roomAt(cells, map.width, map.height, robot) : null,
  };
}
