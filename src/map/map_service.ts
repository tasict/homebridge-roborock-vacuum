/**
 * Plugin side of the map view: while the settings page holds a lease on a
 * robot's map (see map_files.ts), read the robot's map and status and write
 * them where the page's server picks them up.
 *
 * A V1 robot is asked for its map (get_map_v1, over the cloud) every few
 * seconds while it cleans and less often otherwise. A Q10 pushes its map and
 * cleaning path by itself after a status request, so it is asked for one and
 * the map is redrawn from whatever it last pushed. Map requests never count
 * against the connection's health (see messageQueueHandler), so an open map
 * cannot make HomeKit control worse; while the plugin switches floor maps to
 * read their rooms, no map is read.
 */

import fs from "fs";
import path from "path";
import { MapModel } from "./map_model";
import { parseRRMap, v1MapToModel } from "./v1_map_parser";
import { q10MapToModel, Q10MapPacket } from "./q10_map";
import {
  MapLease,
  MapLive,
  MapProblem,
  MapStatus,
  clearMapDir,
  isValidDuid,
  liveFile,
  mapDir,
  mapFile,
  planOf,
  readJsonFile,
  removeFile,
  writeJsonFile,
} from "./map_files";
import { RoborockApi } from "../roborock_api";
import {
  fanPowerName,
  isDockedState,
  stateName,
  waterLevelName,
} from "../roborock_states";

const b01Q10 = require("../../roborockLib/lib/b01Q10");

export type MapServiceApi = Pick<
  RoborockApi,
  | "isQ10Device"
  | "isMapDiscoveryRunning"
  | "onlineChecker"
  | "getMapV1"
  | "requestQ10Status"
  | "getQ10MapData"
  | "getSegmentRooms"
  | "getVacuumDeviceStatus"
  | "getVacuumDeviceInfo"
  | "isCleaning"
>;

type MapKind = "v1" | "q10" | "unsupported";

interface MapServiceLogger {
  debug(message: string): void;
}

const TICK_MS = 1000;
// How often a map is read: often while the robot cleans, so its path grows
// on screen, and rarely otherwise.
const V1_CLEANING_INTERVAL_MS = 5 * 1000;
const Q10_CLEANING_INTERVAL_MS = 10 * 1000;
const IDLE_INTERVAL_MS = 30 * 1000;
const SWITCHING_MAPS_INTERVAL_MS = 5 * 1000;
// A busy robot answers "retry"; ask again soon, and only call it a missing
// map after a few of those with no map to show.
const BUSY_RETRY_MS = 3 * 1000;
const BUSY_ANSWERS_BEFORE_NO_MAP = 3;
// After a failed read, wait 5 s, then twice as long each time, up to 60 s.
const RETRY_BASE_MS = 5 * 1000;
const RETRY_MAX_MS = 60 * 1000;
// The live file is rewritten at least this often, so the page can tell the
// plugin is still serving it.
const LIVE_HEARTBEAT_MS = 5 * 1000;
// A Q10 that has pushed no map this long after the first request has none.
const Q10_MAP_WAIT_MS = 20 * 1000;

interface Session {
  duid: string;
  kind: MapKind;
  q10: boolean;
  startedAt: number;
  model: MapModel | null;
  mapAt: number | null;
  planRevision: string | null;
  problem: MapProblem | null;
  nextReadAt: number;
  failures: number;
  busyAnswers: number;
  reading: boolean;
  // What the Q10 map was last drawn from.
  q10Source: string | null;
  lastLive: string | null;
  lastLiveAt: number;
}

function numberOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export class MapService {
  private readonly sessions = new Map<string, Session>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly storagePath: string,
    private readonly api: MapServiceApi,
    // Whether a robot may be served: a bridged vacuum, not skipped.
    private readonly isServed: (duid: string) => boolean,
    private readonly log: MapServiceLogger,
    private readonly now: () => number = Date.now
  ) {}

  start(): void {
    if (this.timer) {
      return;
    }
    clearMapDir(this.storagePath);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.sessions.clear();
    clearMapDir(this.storagePath);
  }

  /** The robots whose map the settings page holds a current lease on. */
  private leasedRobots(now: number): Set<string> {
    const leased = new Set<string>();
    let entries: string[];
    try {
      entries = fs.readdirSync(mapDir(this.storagePath));
    } catch (error) {
      return leased;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".lease.json")) {
        continue;
      }
      const duid = entry.slice(0, -".lease.json".length);
      const lease = readJsonFile<MapLease>(
        path.join(mapDir(this.storagePath), entry)
      );
      if (
        isValidDuid(duid) &&
        lease &&
        typeof lease.until === "number" &&
        lease.until > now &&
        this.isServed(duid)
      ) {
        leased.add(duid);
      }
    }
    return leased;
  }

  tick(): void {
    const now = this.now();
    const leased = this.leasedRobots(now);

    for (const duid of [...this.sessions.keys()]) {
      if (!leased.has(duid)) {
        this.sessions.delete(duid);
        removeFile(mapFile(this.storagePath, duid));
        removeFile(liveFile(this.storagePath, duid));
        this.log.debug(`Map view of ${duid} closed.`);
      }
    }

    for (const duid of leased) {
      let session = this.sessions.get(duid);
      if (!session) {
        const kind = this.kindOf(duid);
        session = {
          duid,
          kind,
          q10: kind === "q10",
          startedAt: now,
          model: null,
          mapAt: null,
          planRevision: null,
          problem: kind === "unsupported" ? "unsupported" : null,
          nextReadAt: kind === "unsupported" ? Infinity : now,
          failures: 0,
          busyAnswers: 0,
          reading: false,
          q10Source: null,
          lastLive: null,
          lastLiveAt: 0,
        };
        this.sessions.set(duid, session);
        this.log.debug(`Map view of ${duid} opened.`);
      }
      if (!session.reading && now >= session.nextReadAt) {
        void this.read(session);
      }
      if (session.q10) {
        this.drawQ10(session, now);
      }
      this.write(session, now);
    }
  }

  // V1 robots answer get_map_v1 and Q10 robots push their map; other
  // protocols (A01, other B01 robots) have maps the plugin does not read.
  private kindOf(duid: string): MapKind {
    if (this.api.isQ10Device(duid)) {
      return "q10";
    }
    return this.api.getVacuumDeviceInfo(duid, "pv") === "1.0"
      ? "v1"
      : "unsupported";
  }

  private status(session: Session): MapStatus {
    const field = (name: string): number | null =>
      numberOf(this.api.getVacuumDeviceStatus(session.duid, name));
    const state = field("state");
    const area = session.q10 ? null : field("clean_area");
    const time = session.q10 ? null : field("clean_time");
    return {
      state,
      stateName: stateName(state),
      cleaning: state !== null && this.api.isCleaning(state),
      docked: isDockedState(state),
      battery: field("battery"),
      // clean_area is in mm², clean_time in seconds.
      cleanArea: area === null ? null : Math.round(area / 100000) / 10,
      cleanTime: time === null ? null : Math.round(time / 60),
      fanPower: fanPowerName(field("fan_power")),
      waterLevel: waterLevelName(field("water_box_mode")),
      errorCode: field("error_code") ?? 0,
    };
  }

  private scheduleNext(session: Session, now: number): void {
    session.failures = 0;
    const cleaning = this.status(session).cleaning;
    session.nextReadAt =
      now +
      (cleaning
        ? session.q10
          ? Q10_CLEANING_INTERVAL_MS
          : V1_CLEANING_INTERVAL_MS
        : IDLE_INTERVAL_MS);
  }

  private scheduleRetry(
    session: Session,
    now: number,
    problem: MapProblem
  ): void {
    session.problem = problem;
    session.failures++;
    session.nextReadAt =
      now + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (session.failures - 1));
  }

  private async read(session: Session): Promise<void> {
    session.reading = true;
    try {
      if (this.api.isMapDiscoveryRunning(session.duid)) {
        session.problem = "switching-maps";
        session.nextReadAt = this.now() + SWITCHING_MAPS_INTERVAL_MS;
        return;
      }
      if (!(await this.api.onlineChecker(session.duid))) {
        this.scheduleRetry(session, this.now(), "offline");
        return;
      }
      if (session.q10) {
        await this.api.requestQ10Status(session.duid, { countStall: false });
        if (session.problem !== "no-map") {
          session.problem = null;
        }
        this.scheduleNext(session, this.now());
        return;
      }
      await this.readV1(session);
    } catch (error) {
      this.log.debug(
        `Map of ${session.duid} could not be read: ${
          error instanceof Error ? error.message : "no cloud connection"
        }`
      );
      const timedOut =
        error instanceof Error && /timed out/i.test(error.message);
      this.scheduleRetry(session, this.now(), timedOut ? "timeout" : "cloud");
    } finally {
      session.reading = false;
    }
  }

  private async readV1(session: Session): Promise<void> {
    const raw = await this.api.getMapV1(session.duid);
    const now = this.now();
    if (!this.sessions.has(session.duid)) {
      return; // Closed while the map was on its way.
    }
    let model: MapModel | null = null;
    if (raw) {
      try {
        const names = new Map(
          this.api
            .getSegmentRooms(session.duid)
            .map((room) => [room.segmentId, room.name])
        );
        model = v1MapToModel(parseRRMap(raw), names);
      } catch (error) {
        this.log.debug(
          `Map of ${session.duid} could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
    if (!raw) {
      // Busy ("retry"): keep what is shown and ask again soon.
      session.busyAnswers++;
      if (!session.model && session.busyAnswers >= BUSY_ANSWERS_BEFORE_NO_MAP) {
        this.scheduleRetry(session, now, "no-map");
      } else {
        session.nextReadAt = now + BUSY_RETRY_MS;
      }
      return;
    }
    session.busyAnswers = 0;
    if (!model) {
      this.scheduleRetry(session, now, "no-map");
      return;
    }
    session.model = model;
    session.mapAt = now;
    session.problem = null;
    this.scheduleNext(session, now);
  }

  // Redraw a Q10's map when it pushed something new.
  private drawQ10(session: Session, now: number): void {
    const data = this.api.getQ10MapData(session.duid);
    const docked = this.status(session).docked;
    const source = [
      data.mapAt,
      data.traceAt,
      data.zones ?? "",
      data.walls ?? "",
      docked,
    ].join("|");
    if (source === session.q10Source) {
      if (
        !data.map &&
        !session.problem &&
        now - session.startedAt > Q10_MAP_WAIT_MS
      ) {
        session.problem = "no-map";
      }
      return;
    }
    session.q10Source = source;
    if (!data.map) {
      return;
    }

    try {
      const map: Q10MapPacket = b01Q10.parseMapPacket(data.map);
      // A keepalive packet does not place the map; the last packet that did
      // still holds for the same map.
      if (
        map.header.originX === 0 &&
        map.header.originY === 0 &&
        data.calibratedMap
      ) {
        const placed: Q10MapPacket = b01Q10.parseMapPacket(data.calibratedMap);
        if (
          placed.mapId === map.mapId &&
          placed.width === map.width &&
          placed.height === map.height
        ) {
          map.header = placed.header;
        }
      }
      let trace = null;
      try {
        trace = data.trace ? b01Q10.parseTracePacket(data.trace) : null;
      } catch (error) {
        // The map is still worth drawing without the path.
      }
      session.model = q10MapToModel({
        map,
        trace,
        zones: b01Q10.parseZoneBlob(data.zones),
        walls: b01Q10.parseVirtualWallBlob(data.walls),
        docked,
      });
      session.mapAt = data.mapAt;
      if (session.problem === "no-map") {
        session.problem = null;
      }
    } catch (error) {
      this.log.debug(
        `Q10 map of ${session.duid} could not be drawn: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      session.problem = "no-map";
    }
  }

  private write(session: Session, now: number): void {
    const { model } = session;
    try {
      fs.mkdirSync(mapDir(this.storagePath), { recursive: true });
      if (model) {
        const plan = planOf(model);
        if (plan.revision !== session.planRevision) {
          writeJsonFile(mapFile(this.storagePath, session.duid), plan);
          session.planRevision = plan.revision;
        }
      }

      const live: Omit<MapLive, "updatedAt"> = {
        planRevision: session.planRevision,
        mapAt: session.mapAt,
        robot: model ? model.robot : null,
        path: model ? model.path : [],
        currentRoom: model ? model.currentRoom : null,
        activeRooms: model ? model.activeRooms : [],
        status: this.status(session),
        problem: session.problem,
        beta: session.q10,
      };
      const content = JSON.stringify(live);
      if (
        content === session.lastLive &&
        now - session.lastLiveAt < LIVE_HEARTBEAT_MS
      ) {
        return;
      }
      writeJsonFile(liveFile(this.storagePath, session.duid), {
        updatedAt: now,
        ...live,
      });
      session.lastLive = content;
      session.lastLiveAt = now;
    } catch (error) {
      this.log.debug(`Map of ${session.duid} could not be written: ${error}`);
    }
  }
}
