import {
  CELL_FLOOR,
  CELL_OUTSIDE,
  CELL_WALL,
  ROOM_CELL_BASE,
  decodeGrid,
  encodeGrid,
  roomAt,
  roomLabelPoints,
} from "./map_model";

const R = (id: number): number => ROOM_CELL_BASE + id;

describe("grid encoding", () => {
  it("round-trips long and short runs", () => {
    const cells = new Uint8Array(70000);
    cells.fill(CELL_WALL, 10, 11);
    cells.fill(R(3), 11, 300);
    cells.fill(CELL_FLOOR, 300, 69999);
    expect(decodeGrid(encodeGrid(cells), cells.length)).toEqual(cells);
  });

  it("is much smaller than the grid", () => {
    const cells = new Uint8Array(400 * 400).fill(CELL_FLOOR);
    expect(encodeGrid(cells).length).toBeLessThan(16);
  });

  it("refuses data that does not fill the grid", () => {
    const encoded = encodeGrid(new Uint8Array(10));
    expect(() => decodeGrid(encoded, 11)).toThrow(/does not fill/);
    expect(() => decodeGrid(encoded, 9)).toThrow(/overflows/);
  });
});

describe("roomLabelPoints", () => {
  it("places an L-shaped room's label inside the room", () => {
    // 7 x 7: an L of room 5 along the left and bottom edges.
    const width = 7;
    const cells = new Uint8Array(49).fill(CELL_OUTSIDE);
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        if (x < 3 || y > 3) {
          cells[y * width + x] = R(5);
        }
      }
    }
    const label = roomLabelPoints(cells, width, 7).get(5)!;
    const index = Math.floor(label.y) * width + Math.floor(label.x);
    expect(cells[index]).toBe(R(5));
  });
});

describe("roomAt", () => {
  const width = 5;
  // prettier-ignore
  const cells = new Uint8Array([
    R(1), R(1), CELL_WALL, R(2), R(2),
    R(1), R(1), CELL_WALL, R(2), R(2),
    R(1), R(1), CELL_WALL, CELL_WALL, CELL_WALL,
    CELL_WALL, CELL_WALL, CELL_WALL, CELL_OUTSIDE, CELL_OUTSIDE,
    CELL_OUTSIDE, CELL_OUTSIDE, CELL_OUTSIDE, CELL_OUTSIDE, CELL_OUTSIDE,
  ]);

  it("reads the room under the point", () => {
    expect(roomAt(cells, width, 5, { x: 0.5, y: 0.5 })).toBe(1);
    expect(roomAt(cells, width, 5, { x: 4.2, y: 1.9 })).toBe(2);
  });

  it("looks around a wall cell when one room is near", () => {
    expect(roomAt(cells, width, 5, { x: 1.5, y: 3.5 })).toBe(1);
  });

  it("stays unknown between two rooms", () => {
    expect(roomAt(cells, width, 5, { x: 2.5, y: 0.5 })).toBeNull();
  });

  it("stays unknown outside the map", () => {
    expect(roomAt(cells, width, 5, { x: -10, y: 2 })).toBeNull();
  });
});
