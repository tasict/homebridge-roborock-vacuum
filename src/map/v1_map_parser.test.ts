import fs from "fs";
import path from "path";
import { parseRRMap, v1MapToModel } from "./v1_map_parser";
import {
  CELL_FLOOR,
  CELL_OUTSIDE,
  CELL_WALL,
  ROOM_CELL_BASE,
  decodeGrid,
} from "./map_model";

const fixture = (name: string): Buffer =>
  fs.readFileSync(path.join(__dirname, "__fixtures__", "v1", name));

const SEGMENTS = "s5_fw2008_with_segments.bin";
const ZONES = "s5_fw1886_with_forbidden_zones_and_virtual_walls.bin";
const GOTO = "s5_fw1886_with_goto_target.bin";
const ACTIVE = "s6_fw2652_with_active_segment_and_no_mop_zone.bin";

// Each room's extent in millimetres, from the grid: the same convention the
// Valetudo and python-roborock parsers report (cell index + image offset,
// times 50 mm).
function roomBoxes(name: string): Record<number, number[]> {
  const map = parseRRMap(fixture(name));
  const model = v1MapToModel(map)!;
  const image = map.image!;
  const cells = decodeGrid(model.grid, model.width * model.height);
  const boxes: Record<number, number[]> = {};
  cells.forEach((value, index) => {
    if (value < ROOM_CELL_BASE) {
      return;
    }
    const x = index % model.width;
    const storedRow = image.height - 1 - (index - x) / model.width;
    const box = (boxes[value - ROOM_CELL_BASE] ||= [
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
    ]);
    box[0] = Math.min(box[0], (x + image.left) * 50);
    box[1] = Math.min(box[1], (storedRow + image.top) * 50);
    box[2] = Math.max(box[2], (x + image.left) * 50);
    box[3] = Math.max(box[3], (storedRow + image.top) * 50);
  });
  return boxes;
}

describe("parseRRMap", () => {
  // Expected values are the ones python-roborock's map parser records for
  // the same fixtures (tests/map/__snapshots__/test_map_parser.ambr).
  it("reads the header and verifies the digest", () => {
    const map = parseRRMap(fixture(SEGMENTS));
    expect(map.mapIndex).toBe(919);
    expect(map.mapSequence).toBe(814);
    expect([map.majorVersion, map.minorVersion]).toEqual([1, 1]);
    expect(map.digestValid).toBe(true);
  });

  it("reads the dock, the robot and their headings", () => {
    const map = parseRRMap(fixture(SEGMENTS));
    expect(map.charger).toEqual({ x: 25652, y: 25222, angle: 98 });
    expect(map.robot).toEqual({ x: 25642, y: 25401, angle: -88 });
    expect(map.path).toHaveLength(933);
  });

  it("leaves the heading unknown on firmware that sends none", () => {
    const map = parseRRMap(fixture(ZONES));
    expect(map.charger).toEqual({ x: 25612, y: 25254, angle: null });
    expect(map.robot).toEqual({ x: 28697, y: 26764, angle: null });
  });

  it("sign-extends a heading sent as one byte", () => {
    expect(parseRRMap(fixture(ACTIVE)).charger).toEqual({
      x: 25273,
      y: 25603,
      angle: -1,
    });
  });

  it("reads no-go zones, virtual walls and the cleaned zone", () => {
    const map = parseRRMap(fixture(ZONES));
    expect(map.noGo).toEqual([
      [27000, 28750, 28850, 28750, 28850, 28100, 27000, 28100],
    ]);
    expect(map.walls).toEqual([[25300, 27850, 25300, 26850]]);
    expect(map.cleanedZones).toEqual([[27289, 25480, 28919, 27358]]);
    expect(map.path).toHaveLength(55);
  });

  it("reads no-mopping zones and the rooms selected for cleaning", () => {
    const map = parseRRMap(fixture(ACTIVE));
    expect(map.noMop).toEqual([
      [29750, 27400, 32400, 27400, 32400, 25950, 29750, 25950],
    ]);
    expect(map.noGo).toEqual([
      [25000, 28000, 27200, 28000, 27200, 27100, 25000, 27100],
    ]);
    expect(map.activeSegments).toEqual([17]);
    expect(map.robot).toEqual({ x: 30550, y: 26455, angle: -92 });
    expect(map.path).toHaveLength(78);
  });

  it("reads a go-to target and its predicted path", () => {
    const map = parseRRMap(fixture(GOTO));
    expect(map.gotoTarget).toEqual({ x: 25874, y: 26218 });
    expect(map.predictedPath).toHaveLength(3);
    expect(map.path).toHaveLength(32);
  });

  it("refuses data that is not a map", () => {
    expect(() => parseRRMap(Buffer.from("not a map at all, really"))).toThrow(
      /rr header/
    );
  });

  it("keeps what it read when the data is cut short", () => {
    const full = fixture(SEGMENTS);
    const map = parseRRMap(full.subarray(0, 0x40));
    expect(map.mapIndex).toBe(919);
    expect(map.image).toBeNull();
    expect(map.digestValid).toBe(false);
  });
});

describe("v1MapToModel", () => {
  it("places every room where the reference parser does", () => {
    expect(roomBoxes(SEGMENTS)).toEqual({
      1: [23250, 24950, 26550, 26400],
      2: [25150, 26400, 26600, 29950],
    });
    expect(roomBoxes(ACTIVE)).toEqual({
      16: [29550, 29550, 30450, 30900],
      17: [29000, 24550, 33100, 29400],
      18: [30550, 29400, 34750, 31250],
      19: [25050, 24550, 28950, 29650],
      20: [25150, 29350, 28150, 30950],
      21: [33350, 24500, 35300, 29400],
    });
  });

  it("turns the image top row first and keeps walls and floor", () => {
    const map = parseRRMap(fixture(ZONES));
    const model = v1MapToModel(map)!;
    expect([model.width, model.height]).toEqual([262, 238]);
    const cells = decodeGrid(model.grid, model.width * model.height);
    const image = map.image!;
    // The bottom stored row is the last screen row.
    for (let x = 0; x < model.width; x++) {
      const stored = image.pixels[x];
      const shown = cells[(model.height - 1) * model.width + x];
      if (stored === 0) {
        expect(shown).toBe(CELL_OUTSIDE);
      }
    }
    expect(cells).toContain(CELL_WALL);
    expect(cells).toContain(CELL_FLOOR);
  });

  it("projects the robot and dock into cell coordinates", () => {
    const map = parseRRMap(fixture(SEGMENTS));
    const model = v1MapToModel(map)!;
    const { left, top, height } = map.image!;
    expect(model.robot).toEqual({
      x: Math.round((25642 / 50 - left) * 10) / 10,
      y: Math.round((height - (25401 / 50 - top)) * 10) / 10,
      // The map's y axis points up, the screen's down.
      angle: 88,
    });
    expect(model.charger!.angle).toBe(-98);
    expect(model.path).toHaveLength(933 * 2);
  });

  it("puts the robot in the room it is in and its path on the floor", () => {
    // The robot of the two-room map stands in room 1, which lies below
    // room 2 on the map (smaller y); turned the wrong way, it would not.
    expect(v1MapToModel(parseRRMap(fixture(SEGMENTS)))!.currentRoom).toBe(1);

    for (const name of [SEGMENTS, ZONES, ACTIVE]) {
      const model = v1MapToModel(parseRRMap(fixture(name)))!;
      const cells = decodeGrid(model.grid, model.width * model.height);
      let inside = 0;
      for (let index = 0; index < model.path.length; index += 2) {
        const x = Math.floor(model.path[index]);
        const y = Math.floor(model.path[index + 1]);
        if (
          x >= 0 &&
          y >= 0 &&
          x < model.width &&
          y < model.height &&
          cells[y * model.width + x] !== CELL_OUTSIDE
        ) {
          inside++;
        }
      }
      expect(inside / (model.path.length / 2)).toBeGreaterThan(0.95);
    }
  });

  it("takes the heading from the path when the robot sends none", () => {
    const model = v1MapToModel(parseRRMap(fixture(ZONES)))!;
    const p = model.path;
    const n = p.length;
    const expected =
      (Math.atan2(p[n - 1] - p[n - 3], p[n - 2] - p[n - 4]) * 180) / Math.PI;
    expect(model.robot!.angle).toBeCloseTo(expected, 0);
  });

  it("names rooms, finds the robot's room and keeps the selected ones", () => {
    const model = v1MapToModel(
      parseRRMap(fixture(ACTIVE)),
      new Map([[17, "Kitchen"]])
    )!;
    expect(model.rooms.map((room) => room.id)).toEqual([
      16, 17, 18, 19, 20, 21,
    ]);
    expect(model.rooms.find((room) => room.id === 17)!.name).toBe("Kitchen");
    expect(model.rooms.find((room) => room.id === 16)!.name).toBeNull();
    expect(model.activeRooms).toEqual([17]);
    expect(model.currentRoom).toBe(17);
  });

  it("puts each room's label inside the room", () => {
    const model = v1MapToModel(parseRRMap(fixture(ACTIVE)))!;
    const cells = decodeGrid(model.grid, model.width * model.height);
    for (const room of model.rooms) {
      const index =
        Math.floor(room.label.y) * model.width + Math.floor(room.label.x);
      expect(cells[index]).toBe(ROOM_CELL_BASE + room.id);
    }
  });

  it("returns null for a map without an image", () => {
    const map = parseRRMap(fixture(SEGMENTS));
    expect(v1MapToModel({ ...map, image: null })).toBeNull();
  });
});
