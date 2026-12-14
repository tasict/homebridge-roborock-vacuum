/**
 * Settings-page server side of the map view (see map_files.ts): hold the
 * lease on a robot's map while the page shows it, and hand the page what the
 * plugin wrote.
 */

import fs from "fs";
import path from "path";
import {
  DEVICE_ERRORS_FILE,
  DeviceErrorsFile,
  readJson,
} from "../device_error_bridge";
import {
  MAP_LEASE_MS,
  MapLease,
  MapLive,
  MapPlan,
  isValidDuid,
  leaseFile,
  liveFile,
  mapDir,
  mapFile,
  readJsonFile,
  removeFile,
  writeJsonFile,
} from "./map_files";

export type MapStateAnswer =
  | {
      ok: true;
      // null until the plugin has written anything for this robot.
      live: MapLive | null;
      // How long ago the plugin last wrote it, by this server's clock; the
      // plugin rewrites it every few seconds while it serves the map.
      liveAge: number | null;
      // Left out when the page already has this revision.
      plan?: MapPlan;
    }
  | { ok: false; reason: "device" | "plugin"; message: string };

/**
 * Whether the running plugin serves this robot: it lists every bridged,
 * not skipped vacuum in the device-errors file. null when the plugin has
 * not written that file (not running, or an older version).
 */
function isServed(storagePath: string, duid: string): boolean | null {
  const file = readJson(
    path.join(storagePath, DEVICE_ERRORS_FILE)
  ) as DeviceErrorsFile | null;
  if (!file || !Array.isArray(file.devices)) {
    return null;
  }
  return file.devices.some((device) => device.duid === duid);
}

/**
 * Take or renew the lease on a robot's map and return what the plugin has
 * written for it. knownRevision is the plan the page already shows.
 */
export function mapState(
  storagePath: string,
  duid: unknown,
  knownRevision: unknown,
  now = Date.now()
): MapStateAnswer {
  if (!isValidDuid(duid)) {
    return { ok: false, reason: "device", message: "Unknown device." };
  }
  const served = isServed(storagePath, duid);
  if (served === null) {
    return {
      ok: false,
      reason: "plugin",
      message:
        "The plugin is not running. Start Homebridge with this version of the plugin to see the map.",
    };
  }
  if (!served) {
    return {
      ok: false,
      reason: "device",
      message:
        "This robot is not bridged. Robots set to Skip have no map view.",
    };
  }

  try {
    fs.mkdirSync(mapDir(storagePath), { recursive: true });
    const lease: MapLease = { until: now + MAP_LEASE_MS };
    writeJsonFile(leaseFile(storagePath, duid), lease);
  } catch (error: any) {
    return {
      ok: false,
      reason: "plugin",
      message: `Could not ask the plugin for the map: ${error?.message || error}`,
    };
  }

  const live = readJsonFile<MapLive>(liveFile(storagePath, duid));
  const answer: MapStateAnswer = {
    ok: true,
    live,
    liveAge:
      live && typeof live.updatedAt === "number"
        ? Math.max(0, now - live.updatedAt)
        : null,
  };
  if (live && live.planRevision && live.planRevision !== knownRevision) {
    const plan = readJsonFile<MapPlan>(mapFile(storagePath, duid));
    // The plan is written before the live file that names it, so a newer
    // plan can be read here; the page takes whichever it gets.
    if (plan) {
      answer.plan = plan;
    }
  }
  return answer;
}

/** Give up the lease: the plugin stops reading this robot's map. */
export function closeMap(storagePath: string, duid: unknown): { ok: true } {
  if (isValidDuid(duid)) {
    removeFile(leaseFile(storagePath, duid));
  }
  return { ok: true };
}
