"use strict";

// Roborock Q10 series (protocol B01, models roborock.vacuum.ss*, e.g. the
// Q10 S5+ roborock.vacuum.ss07).
//
// B01 is shared by two device families that speak different dialects inside
// the same encrypted frame. The Q7 series (sc*) wraps a JSON-RPC call in data
// point 10000. A Q10 understands none of that: it is controlled by writing
// numbered data points directly, {"dps":{"201":1}}, and it never replies to a
// write. Its state arrives as data point pushes on protocol 102, and its map
// and cleaning path as binary packets on protocol 301. There is no local
// (LAN) protocol, so everything goes through the cloud MQTT broker.
//
// The data point numbers, payloads and enums follow python-roborock
// (roborock/data/b01_q10, roborock/devices/traits/b01/q10), whose commands
// are marked as verified on ss07 hardware, and the Q10 protocol notes of
// roborock-q10-cli (DP_DICTIONARY.md, FRAME_ANATOMY.md). The command set
// matches homebridge-roborock-matter, where it was confirmed on a Q10 S5.
//
// This module translates between that dialect and the V1 shapes the rest of
// the plugin speaks: V1 method names going out, V1 status fields (state,
// battery, fan_power, ...) coming in. It keeps no state of its own.

const DP = {
  FAULT: 90,
  COMMON: 101,
  REQUEST_DPS: 102,
  STATUS: 121,
  BATTERY: 122,
  FAN_LEVEL: 123,
  WATER_LEVEL: 124,
  MAIN_BRUSH_LIFE: 125,
  SIDE_BRUSH_LIFE: 126,
  FILTER_LIFE: 127,
  CLEAN_MODE: 137,
  // Base64 blobs of the no-go / no-mop zones and the virtual walls.
  RESTRICTED_ZONE_UP: 55,
  VIRTUAL_WALL_UP: 57,
  START_CLEAN: 201,
  START_BACK: 202,
  PAUSE: 204,
  RESUME: 205,
  STOP: 206,
};

// dpStartClean (201) task codes.
const CLEAN_TASK_WHOLE_HOME = 1;
const CLEAN_TASK_ROOMS = 2;
// dpStartBack (202): 5 returns to the dock to charge, as the Roborock app
// does (1 and 4 also wash the mop or empty the bin on the way).
const BACK_TO_DOCK_CHARGE = 5;

// dpCleanMode (137).
const CLEAN_MODE_VACUUM_AND_MOP = 1;
const CLEAN_MODE_VACUUM = 2;
const CLEAN_MODE_MOP = 3;

// V1 values the rest of the plugin uses for suction and water.
const V1_FAN_OFF = 105;
const V1_WATER_OFF = 200;

// dpFanLevel (123) -> V1 fan_power. Q10: 0 off, 1 quiet, 2 balanced,
// 3 turbo, 4 max, 8 max+.
const FAN_LEVEL_TO_V1 = {
  0: V1_FAN_OFF,
  1: 101,
  2: 102,
  3: 103,
  4: 104,
  8: 108,
};

// dpWaterLevel (124) -> V1 water_box_mode. Q10: 0 off, 1 low, 2 medium,
// 3 high.
const WATER_LEVEL_TO_V1 = { 0: V1_WATER_OFF, 1: 201, 2: 202, 3: 203 };

// dpStatus (121) -> the V1 state with the same meaning. The common states use
// the V1 numbers already. The Q10 adds sub-states of a running clean (99
// saving the map, 101 relocating, 102 vacuuming, 103 mopping, 104 vacuuming
// and mopping, 105 transitioning) and 108 waiting to charge; read as V1
// numbers, 101 and 103 would mean "offline" and "locked", so they are folded
// into cleaning (5) and charging (8). 7 is remote control, V1 state 4.
const STATE_TO_V1 = {
  2: 2, // sleeping
  3: 3, // idle
  5: 5, // cleaning
  6: 6, // returning to the dock
  7: 4, // remote control
  8: 8, // charging
  10: 10, // paused
  12: 12, // error
  14: 14, // updating
  22: 22, // emptying the bin
  29: 29, // mapping
  99: 5, // saving the map
  101: 5, // relocating
  102: 5, // vacuuming
  103: 5, // mopping
  104: 5, // vacuuming and mopping
  105: 5, // transitioning
  108: 8, // waiting to charge
};

// The V1 error state. dpFault lingers after the event that set it (and can
// read 0 while the robot is in error), so the robot's state decides whether
// there is a fault at all: one is reported only while the state is "error".
const V1_STATE_ERROR = 12;

// dpFault (90) codes that share a V1 error_code's meaning, so the existing
// labels and Matter error mapping apply. Most of the low Q10 codes are the
// V1 numbers.
const FAULT_TO_V1_ERROR = {
  1: 1, // lidar blocked -> laser sensor fault
  2: 2, // bumper stuck -> collision sensor fault
  3: 3, // robot suspended -> wheel floating
  4: 4, // cliff sensor error
  5: 5, // main brush stuck
  7: 7, // main wheels stuck -> wheel blocked
  8: 8, // robot trapped -> device stuck
  9: 9, // check dust bin and filter -> dust bin missing
  16: 16, // robot tilted -> uneven surface
  21: 21, // lidar cover obstructed -> laser pressure sensor problem
  24: 24, // no-go zone detected
  46: 9, // install the dust bag -> dust bin missing
  310: 254, // dust bag full -> bin full
  503: 23, // docking error -> dock problem
};

// dpFault codes that report a step of a normal clean, not a problem: low
// battery (the robot recharges and resumes), consumable reminders, starting a
// scheduled clean, clean in progress, clean finished, recharge and resume,
// "too frequent emptying", positioning and target outcomes, offline warnings.
const INFORMATIONAL_FAULTS = new Set([
  0, 12, 301, 302, 303, 304, 400, 407, 501, 502, 556, 569, 570, 588, 589, 591,
  3001,
]);

// Names of the dpFault codes for the log (python-roborock YXFault).
const FAULT_NAMES = {
  1: "lidar blocked",
  2: "bumper stuck",
  3: "robot suspended",
  4: "cliff sensor error",
  5: "main brush stuck",
  7: "main wheels stuck",
  8: "robot trapped",
  9: "check the dust bin and filter",
  12: "low battery",
  14: "temperature out of range",
  16: "robot tilted",
  21: "lidar cover obstructed",
  24: "no-go zone detected",
  27: "mopping module stuck",
  28: "carpet avoidance",
  29: "cannot cross the carpet",
  46: "install the dust bag",
  54: "mop mount fell off",
  58: "lidar dirty",
  310: "dust bag full",
  503: "docking error",
  707: "clean the carpet sensors",
  1002: "robot error reset",
};

// Remaining-life fields for dpMainBrushLife/dpSideBrushLife/dpFilterLife,
// which report hours of use (rated 300/200/150 h, as on V1 robots).
const CONSUMABLE_DPS = {
  main_brush: DP.MAIN_BRUSH_LIFE,
  side_brush: DP.SIDE_BRUSH_LIFE,
  filter: DP.FILTER_LIFE,
};

/** Whether a device with this protocol version and model is a Q10. */
function isQ10Model(pv, model) {
  if (pv !== "B01" || typeof model !== "string") {
    return false;
  }
  return model.split(".").pop().startsWith("ss");
}

function firstParam(params) {
  return Array.isArray(params) ? params[0] : params;
}

// Room ids from app_segment_clean's [{ segments: [...] }] or a plain list.
function segmentIds(params) {
  const first = firstParam(params);
  const ids =
    first && typeof first === "object" && Array.isArray(first.segments)
      ? first.segments
      : Array.isArray(params)
        ? params
        : [];
  return ids.map(Number).filter((id) => Number.isInteger(id) && id >= 0);
}

/**
 * The data point write for a V1 method, as { dp, value }, or null when the
 * Q10 has no equivalent (every read included: a Q10 never answers).
 * context.paused: the robot is paused, so app_start resumes the paused task
 * instead of starting a new whole-home clean.
 */
function encodeCommand(method, params, context = {}) {
  switch (method) {
    case "app_start":
      return context.paused
        ? { dp: DP.RESUME, value: 0 }
        : { dp: DP.START_CLEAN, value: CLEAN_TASK_WHOLE_HOME };
    case "resume_segment_clean":
      return { dp: DP.RESUME, value: 0 };
    case "app_pause":
      return { dp: DP.PAUSE, value: 0 };
    case "app_stop":
      return { dp: DP.STOP, value: 0 };
    case "app_charge":
      return { dp: DP.START_BACK, value: BACK_TO_DOCK_CHARGE };
    case "app_segment_clean": {
      const rooms = segmentIds(params);
      if (rooms.length === 0) {
        return null;
      }
      // "clean_paramters" is the firmware's own spelling; it accepts no other.
      return {
        dp: DP.START_CLEAN,
        value: { cmd: CLEAN_TASK_ROOMS, clean_paramters: rooms },
      };
    }
    default:
      return null;
  }
}

/**
 * The data point write for a Matter clean mode given in V1 terms: suction off
 * (105) means mop only, water off (200) or no water level (a robot without
 * mop support) means vacuum only, both on means vacuum and mop. Returns null
 * when no suction level is given either.
 *
 * Only the mode is written. A Q10 keeps its suction and water levels per mode,
 * and the levels the Matter accessory passes along are V1 defaults whenever
 * the current mode had that motor off, so writing them would overwrite the
 * levels set in the Roborock app.
 */
function encodeCleanMode(fanPower, waterBoxMode) {
  const fan = fanPower === undefined ? undefined : Number(fanPower);
  const water = waterBoxMode === undefined ? undefined : Number(waterBoxMode);

  if (fan === V1_FAN_OFF) {
    return { dp: DP.CLEAN_MODE, value: CLEAN_MODE_MOP };
  }
  if (fan === undefined) {
    return null;
  }
  if (water === undefined || water === V1_WATER_OFF) {
    return { dp: DP.CLEAN_MODE, value: CLEAN_MODE_VACUUM };
  }
  return { dp: DP.CLEAN_MODE, value: CLEAN_MODE_VACUUM_AND_MOP };
}

/** The MQTT payload for a data point write. 0 is a real value. */
function encodePayload(dp, value) {
  return JSON.stringify({
    dps: { [String(dp)]: value === undefined || value === null ? {} : value },
  });
}

/**
 * A data point map with the nested dpCommon (101) values lifted to the top
 * level, where python-roborock reads them too (the fault arrives there).
 */
function flattenDps(dps) {
  if (!dps || typeof dps !== "object") {
    return {};
  }
  const flat = { ...dps };
  const common = flat[String(DP.COMMON)];
  delete flat[String(DP.COMMON)];
  if (common && typeof common === "object" && !Array.isArray(common)) {
    Object.assign(flat, common);
  }
  return flat;
}

function numberAt(dps, dp) {
  const value = dps[String(dp)];
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/**
 * V1 status fields for a flattened data point map (see flattenDps). Pass the
 * robot's accumulated data points: a push often carries one or two, and
 * suction and water depend on the clean mode as well.
 *
 * Returns { status, unknownState, unmappedFault }. status holds only the
 * fields that could be read faithfully; unknownState and unmappedFault carry
 * a code the plugin has no translation for, for the log.
 */
function toV1Status(dps, options = {}) {
  const status = {};
  let unknownState;
  let unmappedFault;

  const rawState = numberAt(dps, DP.STATUS);
  if (rawState !== undefined) {
    const state = STATE_TO_V1[rawState];
    if (state === undefined) {
      unknownState = rawState;
    } else {
      status.state = state;
      // Emptying the bin happens in the dock, but whether the robot charges
      // meanwhile is not reported.
      if (state !== 22) {
        status.charge_status = state === 8 ? 1 : 0;
      }
    }
  }

  const battery = numberAt(dps, DP.BATTERY);
  if (battery !== undefined) {
    status.battery = battery;
  }

  const mode = numberAt(dps, DP.CLEAN_MODE);
  const fanLevel = numberAt(dps, DP.FAN_LEVEL);
  const waterLevel = numberAt(dps, DP.WATER_LEVEL);
  if (mode === CLEAN_MODE_MOP) {
    status.fan_power = V1_FAN_OFF;
  } else if (
    fanLevel !== undefined &&
    FAN_LEVEL_TO_V1[fanLevel] !== undefined
  ) {
    status.fan_power = FAN_LEVEL_TO_V1[fanLevel];
  }
  if (mode === CLEAN_MODE_VACUUM) {
    status.water_box_mode = V1_WATER_OFF;
  } else if (
    waterLevel !== undefined &&
    WATER_LEVEL_TO_V1[waterLevel] !== undefined
  ) {
    status.water_box_mode = WATER_LEVEL_TO_V1[waterLevel];
  }

  if (status.state !== undefined) {
    const fault = numberAt(dps, DP.FAULT);
    if (
      status.state !== V1_STATE_ERROR ||
      fault === undefined ||
      INFORMATIONAL_FAULTS.has(fault)
    ) {
      status.error_code = 0;
    } else if (FAULT_TO_V1_ERROR[fault] !== undefined) {
      status.error_code = FAULT_TO_V1_ERROR[fault];
    } else {
      status.error_code = 0;
      unmappedFault = fault;
    }
  }

  const ratedHours = options.ratedHours || {};
  for (const [name, dp] of Object.entries(CONSUMABLE_DPS)) {
    const hoursUsed = numberAt(dps, dp);
    const rated = ratedHours[name];
    if (hoursUsed !== undefined && rated > 0) {
      status[`${name}_life`] = Math.max(
        0,
        Math.round(100 - (hoursUsed / rated) * 100)
      );
    }
  }

  return { status, unknownState, unmappedFault };
}

/** A readable name for a dpFault code. */
function describeFault(code) {
  return FAULT_NAMES[code] || `fault ${code}`;
}

// Current-map packet (protocol 301, marker 01 01): map id u32 BE at 2, grid
// width and height u16 BE at 7 and 9, the LZ4 block length u16 BE at 27 and
// the block from 29. Inflated, it holds width * height grid cells followed by
// 01 <room count> and one 47-byte record per room: id u16 BE at 0, name
// length at 26, UTF-8 name from 27. Other markers (02 01 cleaning path,
// 03 01 clean record, 04 01 saved map) carry no room list.
const MAP_ID_OFFSET = 2;
const MAP_WIDTH_OFFSET = 7;
const MAP_HEIGHT_OFFSET = 9;
const MAP_BLOCK_LENGTH_OFFSET = 27;
const MAP_BLOCK_OFFSET = 29;
const ROOM_RECORD_LENGTH = 47;
const ROOM_NAME_LENGTH_OFFSET = 26;
const ROOM_NAME_OFFSET = 27;
const MAX_ROOMS = 32;
const MAX_GRID_CELLS = 16000000;

/**
 * Inflate a raw LZ4 block (no frame header). Throws on a malformed block or
 * one that would grow past maxOutput bytes.
 */
function lz4BlockDecompress(input, maxOutput) {
  let output = Buffer.alloc(
    Math.min(maxOutput, Math.max(64, input.length * 4))
  );
  let outLength = 0;
  let position = 0;

  const ensure = (extra) => {
    const needed = outLength + extra;
    if (needed > maxOutput) {
      throw new Error("LZ4 block is larger than expected");
    }
    if (needed > output.length) {
      const grown = Buffer.alloc(
        Math.min(maxOutput, Math.max(needed, output.length * 2))
      );
      output.copy(grown, 0, 0, outLength);
      output = grown;
    }
  };
  const readLength = (length) => {
    if (length !== 15) {
      return length;
    }
    for (;;) {
      if (position >= input.length) {
        throw new Error("LZ4 block ends inside a length");
      }
      const byte = input[position++];
      length += byte;
      if (byte !== 255) {
        return length;
      }
    }
  };

  for (;;) {
    if (position >= input.length) {
      throw new Error("LZ4 block ends before a sequence");
    }
    const token = input[position++];
    const literals = readLength(token >> 4);
    if (position + literals > input.length) {
      throw new Error("LZ4 block ends inside its literals");
    }
    ensure(literals);
    input.copy(output, outLength, position, position + literals);
    outLength += literals;
    position += literals;

    // The last sequence carries literals only.
    if (position === input.length) {
      return output.subarray(0, outLength);
    }

    if (position + 2 > input.length) {
      throw new Error("LZ4 block ends inside a match offset");
    }
    const offset = input[position] | (input[position + 1] << 8);
    position += 2;
    if (offset === 0 || offset > outLength) {
      throw new Error("LZ4 block has an invalid match offset");
    }
    const matchLength = readLength(token & 0x0f) + 4;
    ensure(matchLength);
    // Byte by byte: a match may overlap the bytes it produces.
    for (let i = 0; i < matchLength; i++) {
      output[outLength] = output[outLength - offset];
      outLength++;
    }
  }
}

function isRoomSection(section, count) {
  return (
    section.length === 2 + count * ROOM_RECORD_LENGTH &&
    section[0] === 1 &&
    section[1] === count
  );
}

// The room records follow the width * height grid. Older firmware leaves the
// height empty; then the split is found from the record count.
function findRoomSection(layout, width, height) {
  if (height > 0 && width * height <= layout.length) {
    const section = layout.subarray(width * height);
    if (section.length >= 2 && isRoomSection(section, section[1])) {
      return section;
    }
  }
  // Most rooms first, so two grid bytes that happen to read 01 00 are not
  // taken for an empty room list ahead of the real records.
  for (let count = MAX_ROOMS; count >= 0; count--) {
    const gridLength = layout.length - (2 + count * ROOM_RECORD_LENGTH);
    if (gridLength > 0 && gridLength % width === 0) {
      const section = layout.subarray(gridLength);
      if (isRoomSection(section, count)) {
        return section;
      }
    }
  }
  return null;
}

// Firmware default names look like "rr_living_room"; the Roborock app shows
// them as "Living Room". Names the user typed are kept as they are.
function roomName(rawName, id) {
  const name = rawName.replace(/\0+$/, "").trim();
  if (!name) {
    return `Room ${id}`;
  }
  if (!name.startsWith("rr_")) {
    return name;
  }
  const words = name.slice(3).split("_").filter(Boolean);
  if (words.length === 0) {
    return `Room ${id}`;
  }
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

// The rooms' names: firmware defaults made readable, and a repeated name
// given the first numeric suffix no other room has ("Bedroom 2", or
// "Bedroom 3" when a room is already called "Bedroom 2"), because Apple Home
// needs distinct names.
function nameRooms(records) {
  const used = new Set(records.map((room) => room.name));
  const given = new Set();
  return records.map((record) => {
    const { name } = record;
    if (!given.has(name)) {
      given.add(name);
      return record;
    }
    let suffix = 2;
    while (used.has(`${name} ${suffix}`)) {
      suffix++;
    }
    const unique = `${name} ${suffix}`;
    used.add(unique);
    given.add(unique);
    return { ...record, name: unique };
  });
}

// Map-packet header fields past the dimensions (s16 BE unless noted): the
// map origin x/y at 11/13 in 5 mm units, the resolution at 15 (u16, 5 means
// 50 mm per cell), the dock's x/y at 17/19 in tenths of a cell of the grid
// itself, and the dock's heading at 21. An origin of 0, 0 marks a keepalive
// packet that carries none of this.
const HEADER_ORIGIN_X_OFFSET = 11;
const HEADER_ORIGIN_Y_OFFSET = 13;
const HEADER_RESOLUTION_OFFSET = 15;
const HEADER_CHARGER_X_OFFSET = 17;
const HEADER_CHARGER_Y_OFFSET = 19;
const HEADER_CHARGER_PHI_OFFSET = 21;
// After the compressed grid: [count u8][vertices per polygon u8] and the
// polygons of the app's Erase tool, as s16 BE (x, y) in 5 mm units.
const MAX_ERASE_VERTICES = 16;

function readEraseZones(tail) {
  if (tail.length < 2) {
    return [];
  }
  const count = tail[0];
  const perZone = tail[1];
  if (count === 0 || perZone < 1 || perZone > MAX_ERASE_VERTICES) {
    return [];
  }
  const zones = [];
  let offset = 2;
  for (let index = 0; index < count; index++) {
    const end = offset + perZone * 4;
    if (end > tail.length) {
      break;
    }
    const vertices = [];
    for (let vertex = 0; vertex < perZone; vertex++) {
      vertices.push([
        tail.readInt16BE(offset + vertex * 4),
        tail.readInt16BE(offset + vertex * 4 + 2),
      ]);
    }
    zones.push(vertices);
    offset = end;
  }
  return zones;
}

/**
 * Decode a map packet (marker 01 01 current map, 03 01 clean record, 04 01
 * saved map) into { kind, mapId, width, height, grid, rooms, eraseZones,
 * header }. grid holds one byte per cell, top row first: 243 outside the
 * home, 240 floor not in a room, other values from 240 up walls, and
 * room id * 4 for a room's floor. Returns null for any other packet; throws
 * on a malformed map packet.
 *
 * The layout follows python-roborock's Q10 map parser
 * (roborock/map/b01_q10_map_parser.py, Apache-2.0), which was checked
 * against packets from real ss07 robots.
 */
function parseMapPacket(payload) {
  if (
    payload.length < 2 ||
    payload[1] !== 1 ||
    ![1, 3, 4].includes(payload[0])
  ) {
    return null;
  }
  if (payload.length < MAP_BLOCK_OFFSET) {
    throw new Error(`map packet too short (${payload.length} bytes)`);
  }

  const mapId = payload.readUInt32BE(MAP_ID_OFFSET);
  const width = payload.readUInt16BE(MAP_WIDTH_OFFSET);
  const headerHeight = payload.readUInt16BE(MAP_HEIGHT_OFFSET);
  if (width === 0 || width * headerHeight > MAX_GRID_CELLS) {
    throw new Error(
      `map packet has invalid dimensions ${width}x${headerHeight}`
    );
  }
  const blockLength = payload.readUInt16BE(MAP_BLOCK_LENGTH_OFFSET);
  const blockEnd = MAP_BLOCK_OFFSET + blockLength;
  if (blockLength === 0 || blockEnd > payload.length) {
    throw new Error("map packet has an invalid layout length");
  }

  const layout = lz4BlockDecompress(
    payload.subarray(MAP_BLOCK_OFFSET, blockEnd),
    MAX_GRID_CELLS + 2 + MAX_ROOMS * ROOM_RECORD_LENGTH
  );
  const section = findRoomSection(layout, width, headerHeight);
  if (!section) {
    throw new Error("map packet has no room records");
  }
  const grid = layout.subarray(0, layout.length - section.length);
  const height = grid.length / width;

  const records = [];
  for (let index = 0; index < section[1]; index++) {
    const record = section.subarray(
      2 + index * ROOM_RECORD_LENGTH,
      2 + (index + 1) * ROOM_RECORD_LENGTH
    );
    const id = record.readUInt16BE(0);
    const nameLength = Math.min(
      record[ROOM_NAME_LENGTH_OFFSET],
      ROOM_RECORD_LENGTH - ROOM_NAME_OFFSET
    );
    const name = roomName(
      record
        .subarray(ROOM_NAME_OFFSET, ROOM_NAME_OFFSET + nameLength)
        .toString("utf8"),
      id
    );
    records.push({ id, name, pixelValue: (id * 4) & 0xff });
  }

  return {
    kind: payload[0],
    mapId,
    width,
    height,
    grid,
    rooms: nameRooms(records),
    eraseZones: readEraseZones(payload.subarray(blockEnd)),
    header: {
      originX: payload.readInt16BE(HEADER_ORIGIN_X_OFFSET),
      originY: payload.readInt16BE(HEADER_ORIGIN_Y_OFFSET),
      resolution: payload.readUInt16BE(HEADER_RESOLUTION_OFFSET),
      chargerX: payload.readInt16BE(HEADER_CHARGER_X_OFFSET),
      chargerY: payload.readInt16BE(HEADER_CHARGER_Y_OFFSET),
      chargerPhi: payload.readInt16BE(HEADER_CHARGER_PHI_OFFSET),
    },
  };
}

/**
 * The rooms of a current-map packet as { mapId, rooms: [{ id, name }] }, or
 * null for any other protocol 301 packet. Throws on a malformed map packet.
 */
function parseMapRooms(payload) {
  if (payload.length < 2 || payload[0] !== 1 || payload[1] !== 1) {
    return null;
  }
  const map = parseMapPacket(payload);
  return {
    mapId: map.mapId,
    rooms: map.rooms.map(({ id, name }) => ({ id, name })),
  };
}

// Cleaning-path packet (marker 02 01): a session counter at 3, the point
// count u16 BE at 8, the robot's heading s16 BE at 10 (degrees; 0 is +x,
// 90 is +y), then that many s16 BE (x, y) points from 14, oldest first, in
// 2.5 mm units relative to the dock. The robot sends the whole path of the
// running clean each time; the last point is where it is now.
const TRACE_HEADER_LENGTH = 14;
const TRACE_SESSION_OFFSET = 3;
const TRACE_COUNT_OFFSET = 8;
const TRACE_HEADING_OFFSET = 10;
// Some cleans start with a stray point near the origin; it is dropped when
// its step to the next point is this many times the median step.
const STRAY_POINT_STEP_RATIO = 20;

function dropStrayLeadingPoint(points) {
  if (points.length < 3) {
    return points;
  }
  const steps = [];
  for (let index = 1; index < points.length; index++) {
    steps.push(
      Math.hypot(
        points[index][0] - points[index - 1][0],
        points[index][1] - points[index - 1][1]
      )
    );
  }
  const rest = steps.slice(1).sort((a, b) => a - b);
  const middle = rest.length >> 1;
  const median =
    rest.length % 2 ? rest[middle] : (rest[middle - 1] + rest[middle]) / 2;
  return median > 0 && steps[0] > STRAY_POINT_STEP_RATIO * median
    ? points.slice(1)
    : points;
}

/**
 * Decode a cleaning-path packet into { session, heading, points: [[x, y]] },
 * or null for any other packet. Throws on a malformed path packet. Layout
 * as in python-roborock's Q10 map parser (Apache-2.0).
 */
function parseTracePacket(payload) {
  if (payload.length < 2 || payload[0] !== 2 || payload[1] !== 1) {
    return null;
  }
  if (payload.length < TRACE_HEADER_LENGTH) {
    throw new Error("path packet is shorter than its header");
  }
  const body = payload.subarray(TRACE_HEADER_LENGTH);
  if (body.length % 4 !== 0) {
    throw new Error("path packet points are not 4-byte pairs");
  }
  if (payload.readUInt16BE(TRACE_COUNT_OFFSET) !== body.length / 4) {
    throw new Error("path packet point count does not match its length");
  }
  const points = [];
  for (let offset = 0; offset < body.length; offset += 4) {
    points.push([body.readInt16BE(offset), body.readInt16BE(offset + 2)]);
  }
  return {
    session: payload[TRACE_SESSION_OFFSET],
    heading: payload.readInt16BE(TRACE_HEADING_OFFSET),
    points: dropStrayLeadingPoint(points),
  };
}

function decodeBase64Blob(value) {
  if (typeof value !== "string" || value === "") {
    return Buffer.alloc(0);
  }
  return Buffer.from(value, "base64");
}

// dpRestrictedZoneUp (55): [version u8][count u8], then count records of the
// same size, each [type u8][vertex count u8] and s16 BE (x, y) vertices in
// 5 mm units, zero-padded. Type 2 is a no-mop zone, 3 a door threshold and
// anything else a no-go zone.
const ZONE_RECORD_SIZE = 38;

/** The zones of a dpRestrictedZoneUp blob as [{ type, vertices }]. */
function parseZoneBlob(value) {
  const raw = decodeBase64Blob(value);
  if (raw.length < 2 || raw[1] === 0) {
    return [];
  }
  const count = raw[1];
  const body = raw.subarray(2);
  const size =
    body.length % count === 0 ? body.length / count : ZONE_RECORD_SIZE;
  if (size < 2) {
    return [];
  }
  const zones = [];
  for (let index = 0; index < count; index++) {
    const record = body.subarray(index * size, (index + 1) * size);
    if (record.length < 2) {
      break;
    }
    const vertexCount = record[1];
    if (2 + vertexCount * 4 > record.length) {
      continue;
    }
    const vertices = [];
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      vertices.push([
        record.readInt16BE(2 + vertex * 4),
        record.readInt16BE(4 + vertex * 4),
      ]);
    }
    zones.push({ type: record[0], vertices });
  }
  return zones;
}

// dpVirtualWallUp (57): [count u8], then count 8-byte records of two s16 BE
// (x, y) end points in 5 mm units.
const WALL_RECORD_SIZE = 8;

/** The virtual walls of a dpVirtualWallUp blob as [[x0, y0, x1, y1]]. */
function parseVirtualWallBlob(value) {
  const raw = decodeBase64Blob(value);
  if (raw.length < 1) {
    return [];
  }
  const walls = [];
  for (let index = 0; index < raw[0]; index++) {
    const offset = 1 + index * WALL_RECORD_SIZE;
    if (offset + WALL_RECORD_SIZE > raw.length) {
      break;
    }
    walls.push([
      raw.readInt16BE(offset),
      raw.readInt16BE(offset + 2),
      raw.readInt16BE(offset + 4),
      raw.readInt16BE(offset + 6),
    ]);
  }
  return walls;
}

module.exports = {
  DP,
  isQ10Model,
  encodeCommand,
  encodeCleanMode,
  encodePayload,
  flattenDps,
  toV1Status,
  describeFault,
  parseMapRooms,
  parseMapPacket,
  parseTracePacket,
  parseZoneBlob,
  parseVirtualWallBlob,
  lz4BlockDecompress,
};
