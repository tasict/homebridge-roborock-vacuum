import fs from "fs";
import path from "path";
import { q10MapToModel, Q10MapInput, Q10MapPacket } from "./q10_map";
import {
  CELL_FLOOR,
  CELL_OUTSIDE,
  CELL_WALL,
  ROOM_CELL_BASE,
  decodeGrid,
} from "./map_model";

const b01Q10 = require("../../roborockLib/lib/b01Q10");

const fixture = (name: string): Buffer =>
  fs.readFileSync(path.join(__dirname, "__fixtures__", "q10", name));

// An LZ4 block of literals only, which every decoder accepts.
function literalBlock(data: Buffer): Buffer {
  const head: number[] = [];
  if (data.length < 15) {
    head.push(data.length << 4);
  } else {
    head.push(0xf0);
    let rest = data.length - 15;
    while (rest >= 255) {
      head.push(255);
      rest -= 255;
    }
    head.push(rest);
  }
  return Buffer.concat([Buffer.from(head), data]);
}

function roomRecord(id: number, name: string): Buffer {
  const record = Buffer.alloc(47);
  record.writeUInt16BE(id, 0);
  const encoded = Buffer.from(name, "utf8");
  record[26] = encoded.length;
  encoded.copy(record, 27);
  return record;
}

interface PacketOptions {
  width: number;
  height: number;
  grid: Buffer;
  rooms?: Array<[number, string]>;
  originX?: number;
  originY?: number;
  resolution?: number;
  chargerX?: number;
  chargerY?: number;
  chargerPhi?: number;
  tail?: Buffer;
}

function mapPacket(options: PacketOptions): Buffer {
  const rooms = options.rooms ?? [];
  const layout = Buffer.concat([
    options.grid,
    Buffer.from([1, rooms.length]),
    ...rooms.map(([id, name]) => roomRecord(id, name)),
  ]);
  const block = literalBlock(layout);
  const header = Buffer.alloc(29);
  header[0] = 1;
  header[1] = 1;
  header.writeUInt32BE(0x01020304, 2);
  header.writeUInt16BE(options.width, 7);
  header.writeUInt16BE(options.height, 9);
  header.writeInt16BE(options.originX ?? 0, 11);
  header.writeInt16BE(options.originY ?? 0, 13);
  header.writeUInt16BE(options.resolution ?? 0, 15);
  header.writeInt16BE(options.chargerX ?? 0, 17);
  header.writeInt16BE(options.chargerY ?? 0, 19);
  header.writeInt16BE(options.chargerPhi ?? 0, 21);
  header.writeUInt16BE(block.length, 27);
  return Buffer.concat([header, block, options.tail ?? Buffer.alloc(0)]);
}

function tracePacket(points: number[][], heading = 0, session = 1): Buffer {
  const packet = Buffer.alloc(14 + points.length * 4);
  packet[0] = 2;
  packet[1] = 1;
  packet[3] = session;
  packet.writeUInt16BE(points.length, 8);
  packet.writeInt16BE(heading, 10);
  points.forEach(([x, y], index) => {
    packet.writeInt16BE(x, 14 + index * 4);
    packet.writeInt16BE(y, 16 + index * 4);
  });
  return packet;
}

describe("Q10 map packets", () => {
  // Expected values are those of python-roborock's Q10 map parser tests
  // (tests/map/test_b01_q10_map_parser.py) for the same fixture.
  it("decodes the grid, the rooms and the dimensions", () => {
    const map = b01Q10.parseMapPacket(fixture("b01_q10_map.bin"));
    expect([map.width, map.height]).toEqual([8, 6]);
    expect(map.mapId).toBe(0x01020304);
    expect(map.grid).toHaveLength(48);
    expect(map.rooms.map((room: { id: number }) => room.id)).toEqual([2, 3]);
    expect(map.rooms.map((room: { name: string }) => room.name)).toEqual([
      "Living Room",
      "bedroom",
    ]);
    // Floor: unassigned floor plus every room's cells.
    const floor = [...map.grid].filter(
      (value: number) => value === 240 || (value > 0 && value < 240)
    );
    expect(floor).toHaveLength(26);
  });

  it("reads a keepalive header that carries no origin", () => {
    const { header } = b01Q10.parseMapPacket(fixture("b01_q10_map.bin"));
    expect([header.originX, header.originY]).toEqual([0, 0]);
  });

  it("reads the origin, resolution and dock from the header", () => {
    const { header } = b01Q10.parseMapPacket(
      mapPacket({
        width: 2,
        height: 1,
        grid: Buffer.from([240, 240]),
        originX: -3760,
        originY: 1920,
        resolution: 5,
        chargerX: -50,
        chargerY: 30,
        chargerPhi: 180,
      })
    );
    expect(header).toEqual({
      originX: -3760,
      originY: 1920,
      resolution: 5,
      chargerX: -50,
      chargerY: 30,
      chargerPhi: 180,
    });
  });

  it("reads the erase areas after the grid", () => {
    const tail = Buffer.alloc(2 + 2 * 4 * 4);
    tail[0] = 1;
    tail[1] = 4;
    [
      [-10, -20],
      [30, -20],
      [30, 40],
      [-10, 40],
    ].forEach(([x, y], index) => {
      tail.writeInt16BE(x, 2 + index * 4);
      tail.writeInt16BE(y, 4 + index * 4);
    });
    const map = b01Q10.parseMapPacket(
      mapPacket({ width: 1, height: 1, grid: Buffer.from([240]), tail })
    );
    expect(map.eraseZones).toEqual([
      [
        [-10, -20],
        [30, -20],
        [30, 40],
        [-10, 40],
      ],
    ]);
  });

  it("is not a map packet when the marker is another one", () => {
    expect(b01Q10.parseMapPacket(fixture("b01_q10_trace.bin"))).toBeNull();
  });
});

describe("Q10 path packets", () => {
  it("reads a docked robot's packet: a heading and no points", () => {
    expect(b01Q10.parseTracePacket(fixture("b01_q10_trace.bin"))).toEqual({
      session: 9,
      heading: 169,
      points: [],
    });
  });

  it("reads a real cleaning path, oldest point first", () => {
    const trace = b01Q10.parseTracePacket(fixture("b01_q10_trace_session.bin"));
    expect(trace.points).toHaveLength(14);
    expect(trace.heading).toBe(-34);
    expect(trace.points[0]).toEqual([41, 64]);
    expect(trace.points[13]).toEqual([276, -1]);
  });

  it("reads signed points", () => {
    const trace = b01Q10.parseTracePacket(fixture("b01_q10_trace_multi.bin"));
    expect(trace.points).toEqual([
      [100, 200],
      [150, 250],
      [-50, 300],
    ]);
    expect(trace.heading).toBe(45);
  });

  it("drops a stray first point far from the rest", () => {
    const points = [
      [5, 76],
      [-1700, -800],
      [-1690, -800],
      [-1680, -800],
      [-1670, -800],
    ];
    expect(b01Q10.parseTracePacket(tracePacket(points)).points).toEqual(
      points.slice(1)
    );
  });

  it("keeps a genuine first point", () => {
    const points = [
      [0, 0],
      [10, 0],
      [20, 0],
      [30, 0],
    ];
    expect(b01Q10.parseTracePacket(tracePacket(points)).points).toEqual(points);
  });

  it("refuses a packet whose point count does not match", () => {
    const packet = tracePacket([[1, 2]]);
    packet.writeUInt16BE(2, 8);
    expect(() => b01Q10.parseTracePacket(packet)).toThrow(/count/);
    expect(() =>
      b01Q10.parseTracePacket(Buffer.concat([tracePacket([]), Buffer.of(1)]))
    ).toThrow(/pairs/);
  });
});

describe("Q10 zone and wall data points", () => {
  // Captures and expected values from python-roborock's overlay tests
  // (tests/map/test_b01_q10_overlays.py).
  it("reads three real no-go zones", () => {
    const zones = b01Q10.parseZoneBlob(
      "AQMABP9A9ToAEPU6ABDzzv9A884AAAAAAAAAAAAAAAAAAAAAAAAAAAAE/Rb/mv5z/5r+c/3L/Rb9ywAAAA" +
        "AAAAAAAAAAAAAAAAAAAAAAAAQDpADEB3UAxAd1/GMDpPxjAAAAAAAAAAAAAAAAAAAAAAAAAAA="
    );
    expect(zones.map((zone: { type: number }) => zone.type)).toEqual([0, 0, 0]);
    expect(zones[2].vertices).toEqual([
      [932, 196],
      [1909, 196],
      [1909, -925],
      [932, -925],
    ]);
  });

  it("reads nothing from an empty blob", () => {
    expect(b01Q10.parseZoneBlob(undefined)).toEqual([]);
    expect(b01Q10.parseZoneBlob("AA==")).toEqual([]);
    expect(b01Q10.parseZoneBlob("AQAA")).toEqual([]);
    expect(b01Q10.parseVirtualWallBlob("AA==")).toEqual([]);
  });

  it("reads real virtual walls in both orientations", () => {
    expect(b01Q10.parseVirtualWallBlob("AgNyBGMFsARjAf8FAAH7CnE=")).toEqual([
      [882, 1123, 1456, 1123],
      [511, 1280, 507, 2673],
    ]);
    expect(b01Q10.parseVirtualWallBlob("Aflu+cX87PoO")).toEqual([
      [-1682, -1595, -788, -1522],
    ]);
  });
});

describe("q10MapToModel", () => {
  // A 20 x 10 home: a wall border, room 2 on the left, room 3 on the right.
  const width = 20;
  const height = 10;
  const grid = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      grid[y * width + x] = border ? 250 : x < 10 ? 8 : 12;
    }
  }
  // The origin sits at cell (5, 5); 5 means 50 mm per cell, so path points
  // are 20 units per cell and zones 10.
  const packet: Q10MapPacket = b01Q10.parseMapPacket(
    mapPacket({
      width,
      height,
      grid,
      rooms: [
        [2, "rr_living_room"],
        [3, "Den"],
      ],
      originX: 50,
      originY: 50,
      resolution: 5,
      chargerX: 20,
      chargerY: 50,
      chargerPhi: 0,
    })
  );
  const input = (overrides: Partial<Q10MapInput> = {}): Q10MapInput => ({
    map: packet,
    trace: null,
    zones: [],
    walls: [],
    docked: false,
    ...overrides,
  });

  it("classifies the cells and names the rooms", () => {
    const model = q10MapToModel(input());
    const cells = decodeGrid(model.grid, width * height);
    expect(cells[0]).toBe(CELL_WALL);
    expect(cells[width + 1]).toBe(ROOM_CELL_BASE + 2);
    expect(cells[width + 15]).toBe(ROOM_CELL_BASE + 3);
    expect(model.rooms.map((room) => [room.id, room.name])).toEqual([
      [2, "Living Room"],
      [3, "Den"],
    ]);
    expect(model.source).toBe("q10");
  });

  it("places the dock from the header", () => {
    expect(q10MapToModel(input()).charger).toEqual({ x: 2, y: 5, angle: 0 });
  });

  it("projects the path and puts the robot at its last point", () => {
    const model = q10MapToModel(
      input({
        trace: {
          session: 1,
          heading: 90,
          points: [
            [0, 0],
            [60, -40],
            [200, -40],
          ],
        },
      })
    );
    // (x / 20 + 5, 5 - y / 20)
    expect(model.path).toEqual([5, 5, 8, 7, 15, 7]);
    expect(model.robot).toEqual({ x: 15, y: 7, angle: -90 });
    expect(model.currentRoom).toBe(3);
  });

  it("draws no path that would run outside the home", () => {
    const model = q10MapToModel(
      input({
        trace: {
          session: 1,
          heading: 0,
          points: [
            [5000, 5000],
            [5100, 5000],
          ],
        },
      })
    );
    expect(model.path).toEqual([]);
    expect(model.robot).toBeNull();
  });

  it("draws no path without an origin in the header", () => {
    const keepalive = b01Q10.parseMapPacket(fixture("b01_q10_map.bin"));
    const model = q10MapToModel(
      input({
        map: keepalive,
        trace: { session: 1, heading: 0, points: [[0, 0]] },
      })
    );
    expect(model.path).toEqual([]);
    expect(model.charger).toBeNull();
  });

  it("draws a docked robot in front of the dock and no old path", () => {
    const model = q10MapToModel(
      input({
        docked: true,
        trace: { session: 1, heading: 0, points: [[60, -40]] },
      })
    );
    expect(model.path).toEqual([]);
    expect(model.robot).toEqual({ x: 6, y: 5, angle: 0 });
  });

  it("sorts zones into no-go and no-mop and leaves door thresholds out", () => {
    const square = [
      [0, 0],
      [10, 0],
      [10, -10],
      [0, -10],
    ];
    const model = q10MapToModel(
      input({
        zones: [
          { type: 0, vertices: square },
          { type: 2, vertices: square },
          { type: 3, vertices: square },
        ],
        walls: [[0, 0, 20, 0]],
      })
    );
    // (x / 10 + 5, 5 - y / 10)
    expect(model.noGo).toEqual([[5, 5, 6, 5, 6, 6, 5, 6]]);
    expect(model.noMop).toEqual([[5, 5, 6, 5, 6, 6, 5, 6]]);
    expect(model.walls).toEqual([[5, 5, 7, 5]]);
  });

  it("blanks the cells the app's Erase tool removed", () => {
    const tail = Buffer.alloc(2 + 4 * 4);
    tail[0] = 1;
    tail[1] = 4;
    [
      [0, 0],
      [20, 0],
      [20, -20],
      [0, -20],
    ].forEach(([x, y], index) => {
      tail.writeInt16BE(x, 2 + index * 4);
      tail.writeInt16BE(y, 4 + index * 4);
    });
    const erased = b01Q10.parseMapPacket(
      mapPacket({
        width,
        height,
        grid,
        rooms: [
          [2, "Living"],
          [3, "Den"],
        ],
        originX: 50,
        originY: 50,
        resolution: 5,
        tail,
      })
    );
    const cells = decodeGrid(
      q10MapToModel(input({ map: erased })).grid,
      width * height
    );
    // Cells 5..6 on both axes.
    for (const [x, y] of [
      [5, 5],
      [6, 5],
      [5, 6],
      [6, 6],
    ]) {
      expect(cells[y * width + x]).toBe(CELL_OUTSIDE);
    }
    expect(cells[7 * width + 7]).toBe(ROOM_CELL_BASE + 2);
    expect(cells).not.toContain(CELL_FLOOR);
  });
});
