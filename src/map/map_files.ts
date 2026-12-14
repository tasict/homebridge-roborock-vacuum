/**
 * The files through which the plugin serves maps to its settings page.
 *
 * The settings page runs in the Homebridge UI's process, which cannot open
 * a second cloud session for the account (see device_error_bridge.ts), so
 * the exchange goes through MAP_DIR in the Homebridge storage directory:
 * - while a robot's map is open, the UI server keeps renewing its lease
 *   file, <duid>.lease.json;
 * - while a lease is current, the plugin fetches that robot's map and writes
 *   <duid>.map.json (the floor plan, rewritten only when it changes) and
 *   <duid>.live.json (the robot, its path and its status, rewritten every few
 *   seconds);
 * - when the lease runs out, the plugin stops fetching and removes both.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { MapModel, MapPose } from "./map_model";

export const MAP_DIR = "roborock.map";
// The settings page renews its lease every few seconds; a closed page stops
// renewing, and the plugin stops fetching this long after.
export const MAP_LEASE_MS = 20 * 1000;

const DUID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidDuid(duid: unknown): duid is string {
  return typeof duid === "string" && DUID_PATTERN.test(duid);
}

export function mapDir(storagePath: string): string {
  return path.join(storagePath, MAP_DIR);
}

export function leaseFile(storagePath: string, duid: string): string {
  return path.join(mapDir(storagePath), `${duid}.lease.json`);
}

export function mapFile(storagePath: string, duid: string): string {
  return path.join(mapDir(storagePath), `${duid}.map.json`);
}

export function liveFile(storagePath: string, duid: string): string {
  return path.join(mapDir(storagePath), `${duid}.live.json`);
}

export interface MapLease {
  until: number;
}

/** The floor plan: what changes only when the robot redraws its map. */
export interface MapPlan {
  revision: string;
  source: MapModel["source"];
  width: number;
  height: number;
  grid: string;
  rooms: MapModel["rooms"];
  charger: MapPose | null;
  noGo: number[][];
  noMop: number[][];
  walls: number[][];
}

/** Why the map cannot be shown or is not current. */
export type MapProblem =
  // The cloud connection is down; maps are only served over the cloud.
  | "cloud"
  | "offline"
  // The robot did not answer the map request in time.
  | "timeout"
  // The robot has no map yet, or sent one that cannot be read.
  | "no-map"
  // Another floor map is loaded briefly to read its rooms.
  | "switching-maps"
  // A robot whose map protocol the plugin does not read.
  | "unsupported";

export interface MapStatus {
  state: number | null;
  stateName: string | null;
  cleaning: boolean;
  docked: boolean;
  battery: number | null;
  // Square metres and minutes of the running or last clean; null when the
  // robot does not report them (Q10).
  cleanArea: number | null;
  cleanTime: number | null;
  fanPower: string | null;
  waterLevel: string | null;
  errorCode: number;
}

export interface MapLive {
  updatedAt: number;
  // The plan this live view belongs to; null until a map was read.
  planRevision: string | null;
  // When the map was last read from the robot.
  mapAt: number | null;
  robot: MapPose | null;
  path: number[];
  currentRoom: number | null;
  activeRooms: number[];
  status: MapStatus;
  problem: MapProblem | null;
  // Q10 maps are drawn from the protocol as documented, not yet checked
  // against a robot.
  beta: boolean;
}

export function planOf(model: MapModel): MapPlan {
  const plan = {
    source: model.source,
    width: model.width,
    height: model.height,
    grid: model.grid,
    rooms: model.rooms,
    charger: model.charger,
    noGo: model.noGo,
    noMop: model.noMop,
    walls: model.walls,
  };
  const revision = crypto
    .createHash("sha1")
    .update(JSON.stringify(plan))
    .digest("hex")
    .slice(0, 12);
  return { revision, ...plan };
}

/** Compact JSON through a temporary file, so readers never see half a file. */
export function writeJsonFile(filePath: string, value: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch (error) {
    return null;
  }
}

export function removeFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    // Already gone.
  }
}

/** Remove every file in MAP_DIR, e.g. ones a crashed run left behind. */
export function clearMapDir(storagePath: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(mapDir(storagePath));
  } catch (error) {
    return;
  }
  for (const entry of entries) {
    removeFile(path.join(mapDir(storagePath), entry));
  }
}
