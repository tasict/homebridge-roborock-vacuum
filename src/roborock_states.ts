/**
 * Names of the Roborock status codes, for the log and the settings page's
 * map view.
 */

/** get_status state (Q10 states are translated to these numbers). */
const STATE_NAMES: Record<number, string> = {
  0: "Unknown",
  1: "Initiating",
  2: "Sleeping",
  3: "Idle",
  4: "Remote Control",
  5: "Cleaning",
  6: "Returning Dock",
  7: "Manual Mode",
  8: "Charging",
  9: "Charging Error",
  10: "Paused",
  11: "Spot Cleaning",
  12: "In Error",
  13: "Shutting Down",
  14: "Updating",
  15: "Docking",
  16: "Go To",
  17: "Zone Clean",
  18: "Room Clean",
  22: "Emptying dust container",
  23: "Washing the mop",
  25: "Washing the mop",
  26: "Going to wash the mop",
  28: "In call",
  29: "Mapping",
  30: "Egg attack",
  32: "Patrol",
  33: "Attaching the mop",
  34: "Detaching the mop",
  37: "Dancing",
  38: "Sorting items",
  39: "Picking up by remote control",
  41: "Retracting the arm",
  100: "Fully Charged",
  101: "Device offline",
  103: "Locked",
  202: "Air drying stopping",
  6301: "Mopping",
  6302: "Cleaning and mopping (vacuum phase)",
  6303: "Cleaning and mopping (mop phase)",
  6304: "Segment mopping",
  6305: "Segment cleaning and mopping (vacuum phase)",
  6306: "Segment cleaning and mopping (mop phase)",
  6307: "Zoned mopping",
  6308: "Zoned cleaning and mopping (vacuum phase)",
  6309: "Zoned cleaning and mopping (mop phase)",
  6310: "Washing the duster at dock",
};

/**
 * get_status fan_power of the robots that number their levels from 101;
 * older robots report a percentage, which is not named.
 */
const FAN_POWER_NAMES: Record<number, string> = {
  101: "Quiet",
  102: "Balanced",
  103: "Turbo",
  104: "Max",
  105: "Gentle",
  106: "Auto",
  // Q10 "max+" (see roborockLib/lib/b01Q10.js).
  108: "Max+",
};

/** get_status water_box_mode. */
const WATER_LEVEL_NAMES: Record<number, string> = {
  200: "Off",
  201: "Low",
  202: "Medium",
  203: "High",
  207: "Custom",
};

// States in which the robot sits on its dock.
const DOCKED_STATES = new Set([8, 22, 23, 25, 100]);

function lookup(names: Record<number, string>, code: unknown): string | null {
  const value = typeof code === "string" && code !== "" ? Number(code) : code;
  return typeof value === "number" && Number.isInteger(value)
    ? (names[value] ?? null)
    : null;
}

export function stateName(code: unknown): string | null {
  return lookup(STATE_NAMES, code);
}

export function fanPowerName(code: unknown): string | null {
  return lookup(FAN_POWER_NAMES, code);
}

export function waterLevelName(code: unknown): string | null {
  return lookup(WATER_LEVEL_NAMES, code);
}

export function isDockedState(code: unknown): boolean {
  return DOCKED_STATES.has(Number(code));
}
