/**
 * Parser for the map V1 robots return to get_map_v1 (the "RRMap" format,
 * after the secure response is decrypted and gunzipped).
 *
 * Layout: a header starting with "rr" (header length u16 at 2, data length
 * u32 at 4, version major/minor u16 at 8/10, map index u32 at 12, map
 * sequence u32 at 16), then blocks of [type u16][header length u16][data
 * length u32][rest of the block header][data], closed by a SHA-1 digest of
 * everything before it. Coordinates are millimetres; the image block is a
 * grid of 50 mm cells stored bottom row first.
 *
 * The block layouts follow the format as documented by the Valetudo project
 * and python-roborock's map parser (both Apache-2.0); the map fixtures the
 * tests use come from Valetudo (see __fixtures__/README.md).
 */

import crypto from "crypto";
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

const BLOCK = {
  CHARGER: 1,
  IMAGE: 2,
  PATH: 3,
  GOTO_PATH: 4,
  GOTO_PREDICTED_PATH: 5,
  CURRENTLY_CLEANED_ZONES: 6,
  GOTO_TARGET: 7,
  ROBOT_POSITION: 8,
  NO_GO_AREAS: 9,
  VIRTUAL_WALLS: 10,
  CURRENTLY_CLEANED_BLOCKS: 11,
  NO_MOPPING_AREAS: 12,
  DIGEST: 1024,
} as const;

// Millimetres per image cell.
const MM_PER_CELL = 50;
const DIGEST_LENGTH = 20;
// Image pixel values; anything else carries its kind in the low three bits.
const PIXEL_OUTSIDE = 0x00;
const PIXEL_WALL = 0x01;
const PIXEL_INSIDE = 0xff;
const PIXEL_KIND_WALL = 1;
const PIXEL_KIND_ROOM = 7;
// A robot never draws an image this large; a bigger one is corrupt.
const MAX_IMAGE_CELLS = 4096 * 4096;

export interface RRPoint {
  x: number;
  y: number;
}

export interface RRPose extends RRPoint {
  angle: number | null;
}

export interface RRMapImage {
  top: number;
  left: number;
  width: number;
  height: number;
  // One byte per cell, bottom row first.
  pixels: Buffer;
}

export interface RRMap {
  mapIndex: number;
  mapSequence: number;
  majorVersion: number;
  minorVersion: number;
  digestValid: boolean;
  image: RRMapImage | null;
  charger: RRPose | null;
  robot: RRPose | null;
  path: RRPoint[];
  gotoPath: RRPoint[];
  predictedPath: RRPoint[];
  gotoTarget: RRPoint | null;
  // [x0, y0, x1, y1] rectangles.
  cleanedZones: number[][];
  // Four corners each, as [x0, y0, ..., x3, y3].
  noGo: number[][];
  noMop: number[][];
  // [x0, y0, x1, y1] segments.
  walls: number[][];
  // Segment ids of the rooms the running clean covers.
  activeSegments: number[];
}

/** Parse a decompressed V1 map. Throws when it is not an RRMap. */
export function parseRRMap(raw: Buffer): RRMap {
  if (raw.length < 0x14 || raw[0] !== 0x72 || raw[1] !== 0x72) {
    throw new Error("Not a V1 map (missing rr header)");
  }

  const map: RRMap = {
    mapIndex: raw.readUInt32LE(0x0c),
    mapSequence: raw.readUInt32LE(0x10),
    majorVersion: raw.readUInt16LE(0x08),
    minorVersion: raw.readUInt16LE(0x0a),
    digestValid: digestValid(raw),
    image: null,
    charger: null,
    robot: null,
    path: [],
    gotoPath: [],
    predictedPath: [],
    gotoTarget: null,
    cleanedZones: [],
    noGo: [],
    noMop: [],
    walls: [],
    activeSegments: [],
  };

  let position = raw.readUInt16LE(0x02);
  while (position + 8 <= raw.length) {
    const type = raw.readUInt16LE(position);
    const headerLength = raw.readUInt16LE(position + 2);
    const dataLength = raw.readUInt32LE(position + 4);
    if (type === BLOCK.DIGEST) {
      break;
    }
    const dataStart = position + headerLength;
    const dataEnd = dataStart + dataLength;
    if (headerLength < 8 || dataEnd > raw.length) {
      // A truncated block: keep what was read so far.
      break;
    }
    const header = raw.subarray(position, dataStart);
    const data = raw.subarray(dataStart, dataEnd);

    switch (type) {
      case BLOCK.CHARGER:
        map.charger = readPose(data);
        break;
      case BLOCK.ROBOT_POSITION:
        map.robot = readPose(data);
        break;
      case BLOCK.IMAGE:
        map.image = readImage(header, data);
        break;
      case BLOCK.PATH:
        map.path = readPoints(data);
        break;
      case BLOCK.GOTO_PATH:
        map.gotoPath = readPoints(data);
        break;
      case BLOCK.GOTO_PREDICTED_PATH:
        map.predictedPath = readPoints(data);
        break;
      case BLOCK.GOTO_TARGET:
        if (data.length >= 4) {
          map.gotoTarget = { x: data.readUInt16LE(0), y: data.readUInt16LE(2) };
        }
        break;
      case BLOCK.CURRENTLY_CLEANED_ZONES:
        map.cleanedZones = readShapes(header, data, 4);
        break;
      case BLOCK.VIRTUAL_WALLS:
        map.walls = readShapes(header, data, 4);
        break;
      case BLOCK.NO_GO_AREAS:
        map.noGo = readShapes(header, data, 8);
        break;
      case BLOCK.NO_MOPPING_AREAS:
        map.noMop = readShapes(header, data, 8);
        break;
      case BLOCK.CURRENTLY_CLEANED_BLOCKS:
        map.activeSegments = readCount(header, data.length)
          .map((index) => data[index])
          .filter((id) => id > 0);
        break;
      default:
        // Carpets, obstacles, furniture and the like are not drawn.
        break;
    }
    position = dataEnd;
  }

  return map;
}

function digestValid(raw: Buffer): boolean {
  if (raw.length <= DIGEST_LENGTH) {
    return false;
  }
  const expected = raw.subarray(raw.length - DIGEST_LENGTH);
  const actual = crypto
    .createHash("sha1")
    .update(raw.subarray(0, raw.length - DIGEST_LENGTH))
    .digest();
  return actual.equals(expected);
}

function readPose(data: Buffer): RRPose | null {
  if (data.length < 8) {
    return null;
  }
  let angle: number | null = null;
  if (data.length >= 12) {
    angle = data.readInt32LE(8);
    // Some firmware sends the angle as an unsigned byte in a wider field.
    if (angle > 0xff) {
      angle = (angle & 0xff) - 256;
    }
  }
  return { x: data.readInt32LE(0), y: data.readInt32LE(4), angle };
}

function readPoints(data: Buffer): RRPoint[] {
  const points: RRPoint[] = [];
  for (let offset = 0; offset + 4 <= data.length; offset += 4) {
    points.push({
      x: data.readUInt16LE(offset),
      y: data.readUInt16LE(offset + 2),
    });
  }
  return points;
}

// Indexes 0..count-1 for a block whose header holds an item count at 8,
// capped so a corrupt count cannot read past the data.
function readCount(header: Buffer, limit: number): number[] {
  if (header.length < 12) {
    return [];
  }
  const count = Math.min(header.readUInt32LE(8), limit);
  return Array.from({ length: count }, (_, index) => index);
}

function readShapes(header: Buffer, data: Buffer, values: number): number[][] {
  const size = values * 2;
  return readCount(header, Math.floor(data.length / size)).map((index) =>
    Array.from({ length: values }, (_, value) =>
      data.readUInt16LE(index * size + value * 2)
    )
  );
}

function readImage(header: Buffer, data: Buffer): RRMapImage | null {
  // Newer firmware puts a segment count at 8 and shifts the rest by 4.
  const shift = header.length > 24 ? 4 : 0;
  const candidates = [8 + shift];
  // Some header lengths are larger still; the fields then sit at the end.
  if (header.length >= 24 && header.length - 16 !== 8 + shift) {
    candidates.push(header.length - 16);
  }
  for (const offset of candidates) {
    if (offset + 16 > header.length) {
      continue;
    }
    const top = header.readInt32LE(offset);
    const left = header.readInt32LE(offset + 4);
    const height = header.readInt32LE(offset + 8);
    const width = header.readInt32LE(offset + 12);
    if (
      width > 0 &&
      height > 0 &&
      width * height <= MAX_IMAGE_CELLS &&
      width * height <= data.length
    ) {
      return {
        top,
        left,
        width,
        height,
        pixels: data.subarray(0, width * height),
      };
    }
  }
  return null;
}

function cellOf(pixel: number): number {
  if (pixel === PIXEL_OUTSIDE) {
    return CELL_OUTSIDE;
  }
  if (pixel === PIXEL_WALL) {
    return CELL_WALL;
  }
  if (pixel === PIXEL_INSIDE) {
    return CELL_FLOOR;
  }
  const kind = pixel & 0x07;
  if (kind === PIXEL_KIND_WALL) {
    return CELL_WALL;
  }
  if (kind === PIXEL_KIND_ROOM) {
    const id = pixel >> 3;
    return id > 0 && id <= MAX_ROOM_ID ? ROOM_CELL_BASE + id : CELL_FLOOR;
  }
  return CELL_FLOOR;
}

/**
 * The map in the settings page's shape. roomNames maps segment ids to the
 * names the Roborock app gave them.
 */
export function v1MapToModel(
  map: RRMap,
  roomNames: ReadonlyMap<number, string> = new Map()
): MapModel | null {
  const image = map.image;
  if (!image) {
    return null;
  }
  const { width, height, top, left } = image;

  // Flip to top row first.
  const cells = new Uint8Array(width * height);
  for (let row = 0; row < height; row++) {
    const source = (height - 1 - row) * width;
    const target = row * width;
    for (let column = 0; column < width; column++) {
      cells[target + column] = cellOf(image.pixels[source + column]);
    }
  }

  const toX = (x: number): number => round1(x / MM_PER_CELL - left);
  const toY = (y: number): number => round1(height - (y / MM_PER_CELL - top));
  const pose = (value: RRPose | null): MapPose | null =>
    value
      ? {
          x: toX(value.x),
          y: toY(value.y),
          angle: value.angle === null ? null : screenAngle(value.angle),
        }
      : null;
  const flat = (values: number[]): number[] =>
    values.map((value, index) => (index % 2 === 0 ? toX(value) : toY(value)));

  const path: number[] = [];
  for (const point of map.path) {
    path.push(toX(point.x), toY(point.y));
  }

  const robot = pose(map.robot);
  // Old firmware sends no heading; the last step of the path gives one.
  if (robot && robot.angle === null && path.length >= 4) {
    const n = path.length;
    const dx = path[n - 2] - path[n - 4];
    const dy = path[n - 1] - path[n - 3];
    if (dx !== 0 || dy !== 0) {
      robot.angle = round1((Math.atan2(dy, dx) * 180) / Math.PI);
    }
  }

  const labels = roomLabelPoints(cells, width, height);
  const rooms = [...labels.entries()]
    .sort(([a], [b]) => a - b)
    .map(([id, label]) => ({ id, name: roomNames.get(id) ?? null, label }));
  const present = new Set(rooms.map((room) => room.id));

  return {
    source: "v1",
    width,
    height,
    grid: encodeGrid(cells),
    rooms,
    charger: pose(map.charger),
    robot,
    path,
    noGo: map.noGo.map(flat),
    noMop: map.noMop.map(flat),
    walls: map.walls.map(flat),
    activeRooms: map.activeSegments.filter((id) => present.has(id)),
    currentRoom: robot ? roomAt(cells, width, height, robot) : null,
  };
}
