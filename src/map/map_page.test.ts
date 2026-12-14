import fs from "fs";
import path from "path";
import { parseRRMap, v1MapToModel } from "./v1_map_parser";
import { CELL_FLOOR, CELL_WALL, ROOM_CELL_BASE, encodeGrid } from "./map_model";
import { MapProblem } from "./map_files";

// The map view's browser script; its pure helpers export for Node.
const page = require("../../homebridge-ui/public/map.js");

const R = (id: number): number => ROOM_CELL_BASE + id;

describe("map page helpers", () => {
  it("decodes the grid the plugin encodes", () => {
    const model = v1MapToModel(
      parseRRMap(
        fs.readFileSync(
          path.join(
            __dirname,
            "__fixtures__",
            "v1",
            "s6_fw2652_with_active_segment_and_no_mop_zone.bin"
          )
        )
      )
    )!;
    const size = model.width * model.height;
    const cells: Uint8Array = page.decodeGrid(model.grid, size);
    expect(encodeGrid(cells)).toBe(model.grid);
    expect(() => page.decodeGrid(model.grid, size + 1)).toThrow();
  });

  it("crops the map to what is drawn, with a margin", () => {
    const cells = new Uint8Array(100);
    cells[3 * 10 + 4] = CELL_WALL;
    cells[6 * 10 + 7] = CELL_FLOOR;
    expect(page.contentBox(cells, 10, 10, 1)).toEqual({
      x: 3,
      y: 2,
      width: 6,
      height: 6,
    });
    expect(page.contentBox(new Uint8Array(4), 2, 2)).toEqual({
      x: 0,
      y: 0,
      width: 2,
      height: 2,
    });
  });

  it("colours rooms that face each other across a wall differently", () => {
    // Rooms 1 | wall + gap | 2, and room 3 far below room 1.
    const width = 12;
    // prettier-ignore
    const rows = [
      [R(1), R(1), R(1), CELL_WALL, 0, 0, R(2), R(2), 0, 0, 0, 0],
      [R(1), R(1), R(1), CELL_WALL, 0, 0, R(2), R(2), 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [R(3), R(3), R(3), 0, 0, 0, 0, 0, 0, 0, 0, 0],
    ];
    const cells = new Uint8Array(rows.flat());
    const neighbours: Map<number, Set<number>> = page.roomNeighbours(
      cells,
      width,
      rows.length
    );
    expect([...neighbours.get(1)!]).toEqual([2]);
    expect([...neighbours.get(3)!]).toEqual([]);

    const colors: Map<number, number> = page.roomColorIndexes(neighbours, 8);
    expect(colors.get(1)).not.toBe(colors.get(2));
  });

  it("finds a colour for every room of a real map, neighbours apart", () => {
    const model = v1MapToModel(
      parseRRMap(
        fs.readFileSync(
          path.join(
            __dirname,
            "__fixtures__",
            "v1",
            "s6_fw2652_with_active_segment_and_no_mop_zone.bin"
          )
        )
      )
    )!;
    const cells = page.decodeGrid(model.grid, model.width * model.height);
    const neighbours: Map<number, Set<number>> = page.roomNeighbours(
      cells,
      model.width,
      model.height
    );
    const colors: Map<number, number> = page.roomColorIndexes(neighbours, 8);
    for (const room of model.rooms) {
      expect(colors.has(room.id)).toBe(true);
      for (const other of neighbours.get(room.id)!) {
        expect(colors.get(other)).not.toBe(colors.get(room.id));
      }
    }
  });

  it("explains every problem the plugin reports", () => {
    const problems: MapProblem[] = [
      "cloud",
      "offline",
      "timeout",
      "no-map",
      "switching-maps",
      "unsupported",
    ];
    for (const problem of problems) {
      const text = page.describeProblem(problem, "Downstairs");
      expect(text.title).toBeTruthy();
      expect(text.text).toBeTruthy();
    }
    expect(page.describeProblem(null, "Downstairs")).toBeNull();
  });

  it("tells which robots have a map", () => {
    expect(page.mapSupport({ model: "roborock.vacuum.a70", pv: "1.0" })).toBe(
      "v1"
    );
    expect(page.mapSupport({ model: "roborock.vacuum.ss07", pv: "B01" })).toBe(
      "q10"
    );
    expect(page.mapSupport({ model: "roborock.vacuum.sc05", pv: "B01" })).toBe(
      "none"
    );
    expect(
      page.mapSupport({ model: "roborock.wetdryvac.a56", pv: "A01" })
    ).toBe("none");
    // A device list cached before it carried the protocol.
    expect(page.mapSupport({ model: "roborock.vacuum.a70" })).toBe("unknown");
  });

  it("says how old the map is", () => {
    expect(page.formatAgo(1000)).toBe("just now");
    expect(page.formatAgo(42000)).toBe("42 s ago");
    expect(page.formatAgo(5 * 60000)).toBe("5 min ago");
    expect(page.formatAgo(3 * 3600000)).toBe("3 h ago");
  });
});
