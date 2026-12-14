import fs from "fs";
import os from "os";
import path from "path";
import { MapService, MapServiceApi } from "./map_service";
import { closeMap, mapState } from "./map_ui";
import {
  MAP_LEASE_MS,
  MapLive,
  MapPlan,
  leaseFile,
  liveFile,
  mapDir,
  mapFile,
  readJsonFile,
  writeJsonFile,
} from "./map_files";
import { DEVICE_ERRORS_FILE } from "../device_error_bridge";

const V1_MAP = fs.readFileSync(
  path.join(
    __dirname,
    "__fixtures__",
    "v1",
    "s6_fw2652_with_active_segment_and_no_mop_zone.bin"
  )
);
const Q10_MAP = fs.readFileSync(
  path.join(__dirname, "__fixtures__", "q10", "b01_q10_map.bin")
);

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createApi(overrides: Partial<MapServiceApi> = {}) {
  const status: Record<string, number | string> = {
    state: 5,
    battery: 81,
    clean_area: 23450000,
    clean_time: 1500,
    fan_power: 102,
    water_box_mode: 202,
    error_code: 0,
  };
  const api: MapServiceApi & { status: typeof status } = {
    status,
    isQ10Device: jest.fn(() => false),
    isMapDiscoveryRunning: jest.fn(() => false),
    onlineChecker: jest.fn(async () => true),
    getMapV1: jest.fn(async () => V1_MAP),
    requestQ10Status: jest.fn(async () => undefined),
    getQ10MapData: jest.fn(() => ({
      map: null,
      calibratedMap: null,
      trace: null,
      mapAt: 0,
      traceAt: 0,
    })),
    getSegmentRooms: jest.fn(() => [{ segmentId: 17, name: "Kitchen" }]),
    getVacuumDeviceStatus: jest.fn((_duid: string, name: string) =>
      status[name] === undefined ? "" : status[name]
    ),
    getVacuumDeviceInfo: jest.fn((_duid: string, name: string) =>
      name === "pv" ? "1.0" : undefined
    ),
    isCleaning: jest.fn((state: number | string) => Number(state) === 5),
    ...overrides,
  };
  return api;
}

describe("map view", () => {
  let storage: string;
  let now: number;
  let api: ReturnType<typeof createApi>;
  let service: MapService;
  const log = { debug: jest.fn() };

  beforeEach(() => {
    storage = fs.mkdtempSync(path.join(os.tmpdir(), "roborock-map-"));
    now = 1_000_000;
    api = createApi();
    service = new MapService(
      storage,
      api,
      (duid) => duid === "d1" || duid === "q1",
      log,
      () => now
    );
    writeJsonFile(path.join(storage, DEVICE_ERRORS_FILE), {
      updatedAt: now,
      devices: [{ duid: "d1", name: "3F", errorCode: 0, dockErrorCode: 0 }],
    });
  });

  afterEach(() => {
    service.stop();
    fs.rmSync(storage, { recursive: true, force: true });
  });

  async function tick() {
    service.tick();
    await flush();
    await flush();
    service.tick();
  }

  it("reads nothing while the page holds no lease", async () => {
    await tick();
    expect(api.getMapV1).not.toHaveBeenCalled();
  });

  it("serves a V1 map and its status while the page holds a lease", async () => {
    expect(mapState(storage, "d1", null, now)).toEqual({
      ok: true,
      live: null,
      liveAge: null,
    });
    await tick();

    expect(api.getMapV1).toHaveBeenCalledTimes(1);
    const answer = mapState(storage, "d1", null, now);
    expect(answer.ok).toBe(true);
    if (!answer.ok) {
      return;
    }
    const live = answer.live as MapLive;
    expect(answer.plan!.source).toBe("v1");
    expect(answer.plan!.rooms.find((room) => room.id === 17)!.name).toBe(
      "Kitchen"
    );
    expect(live.planRevision).toBe(answer.plan!.revision);
    expect(live.activeRooms).toEqual([17]);
    expect(live.currentRoom).toBe(17);
    expect(live.problem).toBeNull();
    expect(live.beta).toBe(false);
    expect(live.status).toEqual({
      state: 5,
      stateName: "Cleaning",
      cleaning: true,
      docked: false,
      battery: 81,
      cleanArea: 23.5,
      cleanTime: 25,
      fanPower: "Balanced",
      waterLevel: "Medium",
      errorCode: 0,
    });

    // A page that has this plan is not sent it again.
    const again = mapState(storage, "d1", answer.plan!.revision, now + 2500);
    expect(again.ok && again.plan).toBeUndefined();
    expect(again.ok && again.liveAge).toBe(2500);
  });

  it("reads the map often while cleaning and rarely otherwise", async () => {
    mapState(storage, "d1", null, now);
    await tick();
    now += 4000;
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(1);
    now += 1000;
    mapState(storage, "d1", null, now);
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(2);

    api.status.state = 8;
    now += 5000;
    mapState(storage, "d1", null, now);
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(3);
    now += 20000;
    mapState(storage, "d1", null, now);
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(3);
  });

  it("stops and removes the files when the lease runs out", async () => {
    mapState(storage, "d1", null, now);
    await tick();
    expect(fs.existsSync(mapFile(storage, "d1"))).toBe(true);

    now += MAP_LEASE_MS + 1;
    await tick();
    expect(fs.existsSync(mapFile(storage, "d1"))).toBe(false);
    expect(fs.existsSync(liveFile(storage, "d1"))).toBe(false);
  });

  it("stops when the page closes the map", async () => {
    mapState(storage, "d1", null, now);
    await tick();
    closeMap(storage, "d1");
    await tick();
    expect(fs.existsSync(leaseFile(storage, "d1"))).toBe(false);
    expect(fs.existsSync(liveFile(storage, "d1"))).toBe(false);
  });

  it("reports a timeout, keeps the last map and backs off", async () => {
    mapState(storage, "d1", null, now);
    await tick();
    (api.getMapV1 as jest.Mock).mockRejectedValue(
      new Error("Cloud request with id 3 timed out after 10 seconds.")
    );
    now += 5000;
    await tick();
    let live = readJsonFile<MapLive>(liveFile(storage, "d1"))!;
    expect(live.problem).toBe("timeout");
    expect(live.planRevision).not.toBeNull();

    // Retry after 5 s, then after 10 s.
    now += 5000;
    mapState(storage, "d1", null, now);
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(3);
    now += 5000;
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(3);

    (api.getMapV1 as jest.Mock).mockResolvedValue(V1_MAP);
    now += 5000;
    mapState(storage, "d1", null, now);
    await tick();
    live = readJsonFile<MapLive>(liveFile(storage, "d1"))!;
    expect(live.problem).toBeNull();
  });

  it("says when the cloud or the robot is not reachable", async () => {
    (api.getMapV1 as jest.Mock).mockRejectedValue(undefined);
    mapState(storage, "d1", null, now);
    await tick();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBe(
      "cloud"
    );

    (api.onlineChecker as jest.Mock).mockResolvedValue(false);
    now += 5000;
    await tick();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBe(
      "offline"
    );
  });

  it("reads no map while the plugin switches floor maps", async () => {
    (api.isMapDiscoveryRunning as jest.Mock).mockReturnValue(true);
    mapState(storage, "d1", null, now);
    await tick();
    expect(api.getMapV1).not.toHaveBeenCalled();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBe(
      "switching-maps"
    );
  });

  it("says when the robot sends something that is not a map", async () => {
    (api.getMapV1 as jest.Mock).mockResolvedValue(Buffer.from("not a map"));
    mapState(storage, "d1", null, now);
    await tick();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBe(
      "no-map"
    );
  });

  it("asks a busy robot again soon without calling the map missing", async () => {
    (api.getMapV1 as jest.Mock).mockResolvedValue(null);
    mapState(storage, "d1", null, now);
    await tick();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBeNull();
    now += 3000;
    await tick();
    expect(api.getMapV1).toHaveBeenCalledTimes(2);
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBeNull();

    // A third busy answer with nothing to show: the robot has no map.
    now += 3000;
    mapState(storage, "d1", null, now);
    await tick();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBe(
      "no-map"
    );
  });

  it("keeps the map it has while the robot is busy", async () => {
    mapState(storage, "d1", null, now);
    await tick();
    (api.getMapV1 as jest.Mock).mockResolvedValue(null);
    for (let attempt = 0; attempt < 4; attempt++) {
      now += 5000;
      mapState(storage, "d1", null, now);
      await tick();
    }
    const live = readJsonFile<MapLive>(liveFile(storage, "d1"))!;
    expect(live.problem).toBeNull();
    expect(live.planRevision).not.toBeNull();
  });

  it("asks robots of other protocols for nothing", async () => {
    (api.getVacuumDeviceInfo as jest.Mock).mockReturnValue("A01");
    mapState(storage, "d1", null, now);
    await tick();
    now += 60000;
    mapState(storage, "d1", null, now);
    await tick();
    expect(api.getMapV1).not.toHaveBeenCalled();
    expect(api.requestQ10Status).not.toHaveBeenCalled();
    expect(readJsonFile<MapLive>(liveFile(storage, "d1"))!.problem).toBe(
      "unsupported"
    );
  });

  it("draws a Q10 map from what it pushed and hides what it does not report", async () => {
    writeJsonFile(path.join(storage, DEVICE_ERRORS_FILE), {
      updatedAt: now,
      devices: [{ duid: "q1", name: "Q10", errorCode: 0, dockErrorCode: 0 }],
    });
    (api.isQ10Device as jest.Mock).mockReturnValue(true);
    mapState(storage, "q1", null, now);
    await tick();
    expect(api.requestQ10Status).toHaveBeenCalledWith("q1", {
      countStall: false,
    });
    expect(fs.existsSync(mapFile(storage, "q1"))).toBe(false);

    (api.getQ10MapData as jest.Mock).mockReturnValue({
      map: Q10_MAP,
      calibratedMap: null,
      trace: null,
      mapAt: now,
      traceAt: 0,
    });
    await tick();
    const plan = readJsonFile<MapPlan>(mapFile(storage, "q1"))!;
    expect(plan.source).toBe("q10");
    expect(plan.rooms.map((room) => room.name)).toEqual([
      "Living Room",
      "bedroom",
    ]);
    const live = readJsonFile<MapLive>(liveFile(storage, "q1"))!;
    expect(live.beta).toBe(true);
    expect(live.status.cleanArea).toBeNull();
    expect(live.status.cleanTime).toBeNull();
  });

  it("says when a Q10 pushes no map", async () => {
    writeJsonFile(path.join(storage, DEVICE_ERRORS_FILE), {
      updatedAt: now,
      devices: [{ duid: "q1", name: "Q10", errorCode: 0, dockErrorCode: 0 }],
    });
    (api.isQ10Device as jest.Mock).mockReturnValue(true);
    mapState(storage, "q1", null, now);
    await tick();
    now += 21000;
    mapState(storage, "q1", null, now);
    await tick();
    expect(readJsonFile<MapLive>(liveFile(storage, "q1"))!.problem).toBe(
      "no-map"
    );
  });

  it("refuses robots the plugin does not serve", async () => {
    expect(mapState(storage, "d2", null, now)).toMatchObject({
      ok: false,
      reason: "device",
    });
    expect(mapState(storage, "../d1", null, now)).toMatchObject({
      ok: false,
      reason: "device",
    });
    // A lease file written by hand for an unserved robot is ignored too.
    fs.mkdirSync(mapDir(storage), { recursive: true });
    writeJsonFile(leaseFile(storage, "d3"), { until: now + 10000 });
    await tick();
    expect(api.getMapV1).not.toHaveBeenCalled();
  });

  it("says when the plugin is not running", () => {
    fs.rmSync(path.join(storage, DEVICE_ERRORS_FILE));
    expect(mapState(storage, "d1", null, now)).toMatchObject({
      ok: false,
      reason: "plugin",
    });
  });

  it("clears what an earlier run left behind", () => {
    fs.mkdirSync(mapDir(storage), { recursive: true });
    writeJsonFile(liveFile(storage, "d1"), {});
    service.start();
    expect(fs.readdirSync(mapDir(storage))).toEqual([]);
  });
});
