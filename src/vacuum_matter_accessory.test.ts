import { MatterStatus } from "homebridge";
import { RoborockVacuumMatterAccessory } from "./vacuum_matter_accessory";

const { Roborock } = require("../roborockLib/roborockAPI");
const { deviceFeatures } = require("../roborockLib/lib/deviceFeatures");

const DUID = "duid-1";

const ROOMS = [
  { segmentId: 16, name: "Kitchen" },
  { segmentId: 17, name: "Living Room" },
  { segmentId: 18, name: "Bedroom" },
];

function makeApi() {
  const updateAccessoryState = jest.fn().mockResolvedValue(undefined);
  return {
    matter: {
      uuid: { generate: (seed: string) => `uuid-${seed}` },
      deviceTypes: { RoboticVacuumCleaner: "RoboticVacuumCleaner" },
      updateAccessoryState,
    },
    updateAccessoryState,
  } as any;
}

function makeLog() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as any;
}

function makeRoborockAPI(overrides: Record<string, unknown> = {}) {
  return {
    app_start: jest.fn().mockResolvedValue(undefined),
    app_stop: jest.fn().mockResolvedValue(undefined),
    app_pause: jest.fn().mockResolvedValue(undefined),
    app_charge: jest.fn().mockResolvedValue(undefined),
    app_segment_clean: jest.fn().mockResolvedValue(undefined),
    resume_segment_clean: jest.fn().mockResolvedValue(undefined),
    findMe: jest.fn().mockResolvedValue(undefined),
    setCleanModeParameters: jest.fn().mockResolvedValue(undefined),
    getVacuumDeviceData: jest.fn().mockReturnValue({ deviceStatus: {} }),
    getVacuumDeviceStatus: jest.fn().mockReturnValue(""),
    // A robot without off-peak charging (see Roborock.isBatteryCharging).
    isBatteryCharging: jest.fn(
      (_duid: string, chargeStatus: number, state: number) =>
        chargeStatus !== 0 || state === 8
    ),
    getSegmentRooms: jest.fn().mockReturnValue(ROOMS),
    getCleanModeCapabilities: jest.fn().mockReturnValue({
      fanOff: 105,
      fanDefault: 102,
      waterOff: 200,
      waterDefault: 202,
      mopSupported: true,
    }),
    ...overrides,
  } as any;
}

function makeAccessory(apiOverrides: Record<string, unknown> = {}) {
  const api = makeApi();
  const roborockAPI = makeRoborockAPI(apiOverrides);
  const accessory = new RoborockVacuumMatterAccessory(
    api,
    makeLog(),
    makeLog(),
    {
      duid: DUID,
      name: "Robo",
      sn: "SN1",
      productModel: "roborock.vacuum.a15",
    },
    roborockAPI
  );
  return {
    accessory,
    roborockAPI,
    updateAccessoryState: api.updateAccessoryState,
  };
}

function clusterUpdates(
  updateAccessoryState: jest.Mock,
  cluster: string
): Record<string, unknown>[] {
  return updateAccessoryState.mock.calls
    .filter((call: unknown[]) => call[1] === cluster)
    .map((call: unknown[]) => call[2] as Record<string, unknown>);
}

describe("RoborockVacuumMatterAccessory", () => {
  describe("cluster definition", () => {
    it("keeps Vacuum & Mop supported for the Saros Z70's real capabilities", () => {
      const model = "roborock.vacuum.a179";
      const roborock = new Roborock({ log: makeLog() });
      roborock.getProductAttribute = jest.fn(() => model);
      roborock.vacuums[DUID] = {
        features: new deviceFeatures(roborock, 0, "0", DUID),
      };
      const accessory = new RoborockVacuumMatterAccessory(
        makeApi(),
        makeLog(),
        makeLog(),
        { duid: DUID, name: "Saros Z70", sn: "SN1", productModel: model },
        makeRoborockAPI({
          getCleanModeCapabilities:
            roborock.getCleanModeCapabilities.bind(roborock),
        })
      );

      const cleanMode = (accessory.clusters as any).rvcCleanMode;
      // Mode 2 may already be persisted by a commissioned Matter accessory.
      expect(cleanMode.supportedModes.map((mode: any) => mode.mode)).toEqual([
        0, 1, 2,
      ]);
      expect(cleanMode.currentMode).toBe(2);
    });

    it("offers Vacuum, Mop, and Vacuum & Mop when the model has a water box", () => {
      const { accessory } = makeAccessory();
      const modes = (accessory.clusters as any).rvcCleanMode.supportedModes;
      expect(modes.map((m: any) => m.label)).toEqual([
        "Vacuum",
        "Mop",
        "Vacuum & Mop",
      ]);
    });

    it("offers only Vacuum when the model has no water box", () => {
      const { accessory } = makeAccessory({
        getCleanModeCapabilities: jest.fn().mockReturnValue({
          fanOff: 105,
          fanDefault: 102,
          waterOff: 200,
          waterDefault: 202,
          mopSupported: false,
        }),
      });
      const cleanMode = (accessory.clusters as any).rvcCleanMode;
      expect(cleanMode.supportedModes.map((m: any) => m.label)).toEqual([
        "Vacuum",
      ]);
      expect(cleanMode.currentMode).toBe(0);
    });

    it("limits run modes to Idle and Cleaning", () => {
      const { accessory } = makeAccessory();
      const modes = (accessory.clusters as any).rvcRunMode.supportedModes;
      expect(modes.map((m: any) => m.label)).toEqual(["Idle", "Cleaning"]);
    });

    it("publishes the known rooms as supported areas", () => {
      const { accessory } = makeAccessory();
      const areas = (accessory.clusters as any).serviceArea.supportedAreas;
      expect(areas.map((a: any) => a.areaId)).toEqual([16, 17, 18]);
      expect(areas[0].areaInfo.locationInfo.locationName).toBe("Kitchen");
    });

    it("publishes the rooms on a single supported map", () => {
      const { accessory } = makeAccessory();
      const serviceArea = (accessory.clusters as any).serviceArea;
      expect(serviceArea.supportedMaps).toEqual([{ mapId: 1, name: "Map" }]);
      expect(serviceArea.supportedAreas.every((a: any) => a.mapId === 1)).toBe(
        true
      );
    });

    it("starts with an empty area list when rooms are not cached yet", () => {
      const { accessory } = makeAccessory({
        getSegmentRooms: jest.fn().mockReturnValue([]),
      });
      expect((accessory.clusters as any).serviceArea.supportedAreas).toEqual(
        []
      );
    });
  });

  describe("operational state mapping", () => {
    it.each([
      [5, 1], // Cleaning → Running
      [6, 64], // Returning to dock → Seeking charger
      [8, 65], // Charging → Charging
      [10, 2], // Paused → Paused
      [12, 3], // Error → Error
      [23, 68], // Washing the mop → Cleaning mop
      [26, 1], // Going to wash the mop → Running
      [37, 1], // Dancing → Running
      [38, 1], // Sorting items → Running
      [39, 1], // Picking up by remote control → Running
      [41, 1], // Retracting the arm → Running
      [100, 66], // Fully charged → Docked
      [99, 0], // Unknown → Stopped
    ])("maps Roborock state %i to Matter state %i", (state, expected) => {
      const { accessory, updateAccessoryState } = makeAccessory();
      // Leave the initial Docked state first (via a state that maps to a
      // different Matter state than the one under test) so every mapping,
      // including back-to-Docked, produces a push.
      accessory.updateFromRoborockData({ state: expected === 1 ? 3 : 5 });
      updateAccessoryState.mockClear();
      accessory.updateFromRoborockData({ state });
      const updates = clusterUpdates(
        updateAccessoryState,
        "rvcOperationalState"
      );
      expect(updates).toContainEqual({ operationalState: expected });
    });

    it("does not re-push an unchanged state", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ state: 5 });
      updateAccessoryState.mockClear();
      accessory.updateFromRoborockData({ state: 5 });
      expect(
        clusterUpdates(updateAccessoryState, "rvcOperationalState")
      ).toEqual([]);
    });
  });

  describe("battery", () => {
    it("doubles the percentage and flags critical below 20%", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ battery: 15 });
      expect(
        clusterUpdates(updateAccessoryState, "powerSource")
      ).toContainEqual({ batPercentRemaining: 30, batChargeLevel: 2 });
    });

    it.each([
      [{ charge_status: 0, state: 5, battery: 80 }, 3], // Not charging
      [{ charge_status: 1, state: 8, battery: 80 }, 1], // Charging
      [{ charge_status: 0, state: 8, battery: 80 }, 1], // Charging, no off-peak
      [{ charge_status: 1, state: 8, battery: 100 }, 2], // Full
      [{ state: 8, battery: 80 }, 1], // No charge_status: charging state
      [{ state: 100 }, 2], // No charge_status: fully charged state
      [{ state: 3, battery: 80 }, 3], // No charge_status: off the charger
    ])("derives the charge state from %j as %i", (data, expected) => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData(data);
      expect(
        clusterUpdates(updateAccessoryState, "powerSource")
      ).toContainEqual({ batChargeState: expected });
    });

    it("clamps to the 0-200 range", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ battery: 120 });
      expect(
        clusterUpdates(updateAccessoryState, "powerSource")
      ).toContainEqual({ batPercentRemaining: 200, batChargeLevel: 0 });
    });
  });

  describe("clean mode detection", () => {
    it("reports Mop when suction is off", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ fan_power: 105, water_box_mode: 202 });
      expect(
        clusterUpdates(updateAccessoryState, "rvcCleanMode")
      ).toContainEqual({ currentMode: 1 });
    });

    it("reports Vacuum when water is off", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ fan_power: 102, water_box_mode: 200 });
      expect(
        clusterUpdates(updateAccessoryState, "rvcCleanMode")
      ).toContainEqual({ currentMode: 0 });
    });
  });

  describe("clean mode handler", () => {
    function makeSliderAccessory(reportedWater: number) {
      return makeAccessory({
        getCleanModeCapabilities: jest.fn().mockReturnValue({
          fanOff: 105,
          fanDefault: 102,
          waterOff: 200,
          waterDefault: 233,
          mopSupported: true,
        }),
        getVacuumDeviceStatus: jest.fn((_duid: string, field: string) =>
          field === "water_box_mode" ? reportedWater : 102
        ),
      });
    }

    it("keeps the reported water level on a classic model", async () => {
      const { accessory, roborockAPI } = makeAccessory({
        getVacuumDeviceStatus: jest.fn((_duid: string, field: string) =>
          field === "water_box_mode" ? 203 : 102
        ),
      });
      await (accessory.handlers as any).rvcCleanMode.changeToMode({
        newMode: 1,
      });
      expect(roborockAPI.setCleanModeParameters).toHaveBeenCalledWith(DUID, {
        fan_power: 105,
        water_box_mode: 203,
      });
    });

    it("keeps a slider position on a water-slide model", async () => {
      const { accessory, roborockAPI } = makeSliderAccessory(240);
      await (accessory.handlers as any).rvcCleanMode.changeToMode({
        newMode: 2,
      });
      expect(roborockAPI.setCleanModeParameters).toHaveBeenCalledWith(DUID, {
        fan_power: 102,
        water_box_mode: 240,
      });
    });

    it("does not send a pushed legacy level back to a water-slide model", async () => {
      const { accessory, roborockAPI } = makeSliderAccessory(202);
      await (accessory.handlers as any).rvcCleanMode.changeToMode({
        newMode: 1,
      });
      expect(roborockAPI.setCleanModeParameters).toHaveBeenCalledWith(DUID, {
        fan_power: 105,
        water_box_mode: 233,
      });
    });
  });

  describe("run mode handler", () => {
    it("stops (not docks) on Idle", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).rvcRunMode.changeToMode({ newMode: 0 });
      expect(roborockAPI.app_stop).toHaveBeenCalledWith(DUID);
      expect(roborockAPI.app_charge).not.toHaveBeenCalled();
    });

    it("starts a full clean when no rooms are selected", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).rvcRunMode.changeToMode({ newMode: 1 });
      expect(roborockAPI.app_start).toHaveBeenCalledWith(DUID);
      expect(roborockAPI.app_segment_clean).not.toHaveBeenCalled();
    });

    it("starts a segment clean for a subset selection", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).serviceArea.selectAreas({
        newAreas: [16, 18],
      });
      await (accessory.handlers as any).rvcRunMode.changeToMode({ newMode: 1 });
      expect(roborockAPI.app_segment_clean).toHaveBeenCalledWith(
        DUID,
        [16, 18]
      );
      expect(roborockAPI.app_start).not.toHaveBeenCalled();
    });

    it("degrades to a full clean when every room is selected", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).serviceArea.selectAreas({
        newAreas: [16, 17, 18],
      });
      await (accessory.handlers as any).rvcRunMode.changeToMode({ newMode: 1 });
      expect(roborockAPI.app_start).toHaveBeenCalledWith(DUID);
      expect(roborockAPI.app_segment_clean).not.toHaveBeenCalled();
    });

    it("rejects unknown run modes", async () => {
      const { accessory } = makeAccessory();
      await expect(
        (accessory.handlers as any).rvcRunMode.changeToMode({ newMode: 2 })
      ).rejects.toBeInstanceOf(MatterStatus.InvalidAction);
    });
  });

  describe("selectAreas handler", () => {
    it("rejects unknown area ids", async () => {
      const { accessory } = makeAccessory();
      await expect(
        (accessory.handlers as any).serviceArea.selectAreas({ newAreas: [99] })
      ).rejects.toBeInstanceOf(MatterStatus.InvalidAction);
    });
  });

  describe("pause and resume", () => {
    it("pauses through app_pause while running", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      accessory.updateFromRoborockData({ state: 5 }); // Running
      await (accessory.handlers as any).rvcOperationalState.pause();
      expect(roborockAPI.app_pause).toHaveBeenCalledWith(DUID);
    });

    it("refuses to pause while docked", async () => {
      const { accessory } = makeAccessory();
      await expect(
        (accessory.handlers as any).rvcOperationalState.pause()
      ).rejects.toBeInstanceOf(MatterStatus.InvalidInState);
    });

    it("resumes a paused segment clean with resume_segment_clean", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).serviceArea.selectAreas({
        newAreas: [16],
      });
      await (accessory.handlers as any).rvcRunMode.changeToMode({ newMode: 1 });
      accessory.updateFromRoborockData({ state: 10 }); // Paused
      await (accessory.handlers as any).rvcOperationalState.resume();
      expect(roborockAPI.resume_segment_clean).toHaveBeenCalledWith(DUID);
      expect(roborockAPI.app_start).not.toHaveBeenCalled();
    });

    it("resumes a paused full clean with app_start", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      accessory.updateFromRoborockData({ state: 10 }); // Paused
      await (accessory.handlers as any).rvcOperationalState.resume();
      expect(roborockAPI.app_start).toHaveBeenCalledWith(DUID);
      expect(roborockAPI.resume_segment_clean).not.toHaveBeenCalled();
    });

    it("starts a clean when Resume arrives while docked", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      accessory.updateFromRoborockData({ state: 8 }); // Charging
      await (accessory.handlers as any).rvcOperationalState.resume();
      expect(roborockAPI.app_start).toHaveBeenCalledWith(DUID);
    });

    it("honors the room selection when Resume starts a clean", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).serviceArea.selectAreas({
        newAreas: [17],
      });
      await (accessory.handlers as any).rvcOperationalState.resume();
      expect(roborockAPI.app_segment_clean).toHaveBeenCalledWith(DUID, [17]);
      expect(roborockAPI.app_start).not.toHaveBeenCalled();
    });

    it("refuses to resume while the dock is emptying the bin", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      accessory.updateFromRoborockData({ state: 22 }); // Emptying dust bin
      await expect(
        (accessory.handlers as any).rvcOperationalState.resume()
      ).rejects.toBeInstanceOf(MatterStatus.InvalidInState);
      expect(roborockAPI.app_start).not.toHaveBeenCalled();
    });

    it("docks through goHome", async () => {
      const { accessory, roborockAPI } = makeAccessory();
      await (accessory.handlers as any).rvcOperationalState.goHome();
      expect(roborockAPI.app_charge).toHaveBeenCalledWith(DUID);
    });
  });

  describe("operational error reporting", () => {
    it("maps a stuck vacuum to the Matter Stuck error", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ state: 12, error_code: 8 });
      expect(
        clusterUpdates(updateAccessoryState, "rvcOperationalState")
      ).toContainEqual({
        operationalError: {
          errorStateId: 65,
          errorStateLabel: "Device stuck",
          errorStateDetails: "Roborock error 8",
        },
      });
    });

    it("clears the error when the device recovers", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ state: 12, error_code: 8 });
      updateAccessoryState.mockClear();
      accessory.updateFromRoborockData({ state: 5, error_code: 0 });
      expect(
        clusterUpdates(updateAccessoryState, "rvcOperationalState")
      ).toContainEqual({ operationalError: { errorStateId: 0 } });
    });
  });

  describe("refreshFromDevice", () => {
    it("publishes the cached status even when it matches the defaults", () => {
      const CACHE: Record<string, number> = {
        state: 100, // Fully charged → Docked, the constructor default
        battery: 100,
        charge_status: 1,
        fan_power: 102,
        water_box_mode: 202,
        error_code: 0,
      };
      const { accessory, roborockAPI, updateAccessoryState } = makeAccessory({
        getVacuumDeviceStatus: jest.fn(
          (_duid: string, field: string) => CACHE[field] ?? ""
        ),
      });

      accessory.refreshFromDevice(true);

      expect(roborockAPI.getVacuumDeviceStatus).toHaveBeenCalledWith(
        DUID,
        "state"
      );
      // Docked equals the mirror's starting value, but attribute state
      // restored from the Matter cache may be stale — the forced refresh
      // must publish regardless.
      expect(
        clusterUpdates(updateAccessoryState, "rvcOperationalState")
      ).toContainEqual({ operationalState: 66 });
      expect(clusterUpdates(updateAccessoryState, "rvcRunMode")).toContainEqual(
        { currentMode: 0 }
      );
      expect(
        clusterUpdates(updateAccessoryState, "powerSource")
      ).toContainEqual({ batPercentRemaining: 200, batChargeLevel: 0 });
      expect(
        clusterUpdates(updateAccessoryState, "powerSource")
      ).toContainEqual({ batChargeState: 2 });
      expect(
        clusterUpdates(updateAccessoryState, "rvcCleanMode")
      ).toContainEqual({ currentMode: 2 });
    });

    it("keeps change detection without force", () => {
      const CACHE: Record<string, number> = { state: 100, battery: 100 };
      const { accessory, updateAccessoryState } = makeAccessory({
        getVacuumDeviceStatus: jest.fn(
          (_duid: string, field: string) => CACHE[field] ?? ""
        ),
      });

      accessory.refreshFromDevice(true);
      updateAccessoryState.mockClear();

      // Unchanged values on the periodic (unforced) refresh stay silent.
      accessory.refreshFromDevice();
      expect(updateAccessoryState).not.toHaveBeenCalled();

      CACHE.battery = 99;
      accessory.refreshFromDevice();
      expect(
        clusterUpdates(updateAccessoryState, "powerSource")
      ).toContainEqual({ batPercentRemaining: 198, batChargeLevel: 0 });
    });

    it("does nothing when the cache has no status yet", () => {
      const { accessory, updateAccessoryState } = makeAccessory({
        getVacuumDeviceStatus: jest.fn().mockReturnValue(""),
      });

      accessory.refreshFromDevice();
      expect(updateAccessoryState).not.toHaveBeenCalled();
    });
  });

  describe("service area updates", () => {
    it("pushes new rooms once they become known", () => {
      const { accessory, roborockAPI, updateAccessoryState } = makeAccessory({
        getSegmentRooms: jest.fn().mockReturnValue([]),
      });
      roborockAPI.getSegmentRooms.mockReturnValue(ROOMS);
      accessory.updateSupportedAreas();
      const updates = clusterUpdates(updateAccessoryState, "serviceArea");
      expect(updates).toHaveLength(1);
      expect((updates[0].supportedAreas as any[]).map((a) => a.areaId)).toEqual(
        [16, 17, 18]
      );
    });

    it("republishes the supported map with the areas", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.refreshServiceArea();
      const [update] = clusterUpdates(updateAccessoryState, "serviceArea");
      expect(Object.keys(update)[0]).toBe("supportedMaps");
      expect(update.supportedMaps).toEqual([{ mapId: 1, name: "Map" }]);
    });

    it("does not push an unchanged room list", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateSupportedAreas();
      expect(clusterUpdates(updateAccessoryState, "serviceArea")).toEqual([]);
    });

    it("tracks the room being cleaned as currentArea", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({
        state: 18,
        cleaning_info: { segment_id: 17 },
      });
      expect(
        clusterUpdates(updateAccessoryState, "serviceArea")
      ).toContainEqual({ currentArea: 17 });
    });

    it("clears currentArea for unknown or idle segments", () => {
      const { accessory, updateAccessoryState } = makeAccessory();
      accessory.updateFromRoborockData({ cleaning_info: { segment_id: 17 } });
      updateAccessoryState.mockClear();
      accessory.updateFromRoborockData({ cleaning_info: { segment_id: -1 } });
      expect(
        clusterUpdates(updateAccessoryState, "serviceArea")
      ).toContainEqual({ currentArea: null });
    });
  });

  describe("multi-floor maps", () => {
    // Ground floor (mapFlag 0) loaded; first floor (2) has rooms that reuse
    // segment id 16; attic (3) has no named rooms.
    const MULTI = {
      currentMapFlag: 0,
      maps: [
        { mapFlag: 0, name: "Ground" },
        { mapFlag: 2, name: "First" },
        { mapFlag: 3, name: "Attic" },
      ],
      rooms: [
        { mapFlag: 0, segmentId: 16, name: "Kitchen" },
        { mapFlag: 0, segmentId: 17, name: "Hall" },
        { mapFlag: 2, segmentId: 16, name: "Bedroom" },
        { mapFlag: 2, segmentId: 17, name: "Study" },
      ],
    };

    function makeMulti(overrides: Record<string, unknown> = {}) {
      let current = 0;
      const made = makeAccessory({
        getMultiMapAreas: jest.fn(() => ({
          ...MULTI,
          currentMapFlag: current,
        })),
        getCurrentMapFlag: jest.fn(() => current),
        switchToMap: jest.fn(async (_duid: string, mapFlag: number) => {
          current = mapFlag;
          return (
            (
              {
                0: { 16: "Kitchen", 17: "Hall" },
                2: { 16: "Bedroom", 17: "Study" },
              } as Record<number, Record<string, string>>
            )[mapFlag] ?? {}
          );
        }),
        ...overrides,
      });
      return { ...made, setCurrent: (flag: number) => (current = flag) };
    }

    const select = (accessory: any, newAreas: number[]) =>
      accessory.handlers.serviceArea.selectAreas({ newAreas });
    const start = (accessory: any) =>
      accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });

    it("publishes one map per floor and unique area ids", () => {
      const { accessory } = makeMulti();
      const serviceArea = (accessory.clusters as any).serviceArea;
      expect(serviceArea.supportedMaps).toEqual([
        { mapId: 1, name: "Ground" },
        { mapId: 3, name: "First" },
        { mapId: 4, name: "Attic" },
      ]);
      expect(
        serviceArea.supportedAreas.map((a: any) => [
          a.areaId,
          a.mapId,
          a.areaInfo.locationInfo.locationName,
        ])
      ).toEqual([
        // The first map keeps the single-map ids.
        [16, 1, "Kitchen"],
        [17, 1, "Hall"],
        [3016, 3, "Bedroom"],
        [3017, 3, "Study"],
        [4999, 4, "Attic"],
      ]);
    });

    it("de-duplicates map names", () => {
      const { accessory } = makeMulti({
        getMultiMapAreas: jest.fn(() => ({
          ...MULTI,
          maps: MULTI.maps.map((map) => ({ ...map, name: "Floor" })),
        })),
      });
      expect(
        (accessory.clusters as any).serviceArea.supportedMaps.map(
          (m: any) => m.name
        )
      ).toEqual(["Floor", "Floor (3)", "Floor (4)"]);
    });

    it("checks the loaded floor's rooms before cleaning them", async () => {
      const { accessory, roborockAPI } = makeMulti();
      await select(accessory, [17]);
      await start(accessory);
      expect(roborockAPI.switchToMap).toHaveBeenCalledWith(DUID, 0);
      expect(roborockAPI.app_segment_clean).toHaveBeenCalledWith(DUID, [17]);
    });

    it("refuses a room renamed on the loaded floor", async () => {
      const { accessory, roborockAPI } = makeMulti({
        switchToMap: jest.fn().mockResolvedValue({ 17: "Office" }),
      });
      await select(accessory, [17]);
      await expect(start(accessory)).rejects.toBeInstanceOf(
        MatterStatus.InvalidInState
      );
      expect(roborockAPI.app_segment_clean).not.toHaveBeenCalled();
    });

    it("cleans a single-map vacuum's rooms without map checks", async () => {
      const { accessory, roborockAPI } = makeMulti({
        getMultiMapAreas: jest.fn(() => ({
          currentMapFlag: 0,
          maps: [{ mapFlag: 0, name: "Map" }],
          rooms: MULTI.rooms.filter((room) => room.mapFlag === 0),
        })),
      });
      await select(accessory, [17]);
      await start(accessory);
      expect(roborockAPI.switchToMap).not.toHaveBeenCalled();
      expect(roborockAPI.app_segment_clean).toHaveBeenCalledWith(DUID, [17]);
    });

    it("loads another floor's map before cleaning its rooms", async () => {
      const { accessory, roborockAPI } = makeMulti();
      await select(accessory, [3016]);
      expect(roborockAPI.switchToMap).not.toHaveBeenCalled();
      await start(accessory);
      expect(roborockAPI.switchToMap).toHaveBeenCalledWith(DUID, 2);
      expect(roborockAPI.app_segment_clean).toHaveBeenCalledWith(DUID, [16]);
    });

    it("runs a full clean for a floor without named rooms", async () => {
      const { accessory, roborockAPI } = makeMulti();
      await select(accessory, [4999]);
      await start(accessory);
      expect(roborockAPI.switchToMap).toHaveBeenCalledWith(DUID, 3);
      expect(roborockAPI.app_start).toHaveBeenCalledWith(DUID);
      expect(roborockAPI.app_segment_clean).not.toHaveBeenCalled();
    });

    it("refuses rooms on several floors", async () => {
      const { accessory } = makeMulti();
      await expect(select(accessory, [16, 3016])).rejects.toBeInstanceOf(
        MatterStatus.InvalidAction
      );
    });

    it("refuses to clean when the switched map no longer lists the room", async () => {
      const { accessory, roborockAPI } = makeMulti({
        switchToMap: jest.fn().mockResolvedValue({ 16: "Office" }),
      });
      await select(accessory, [3016]);
      await expect(start(accessory)).rejects.toBeInstanceOf(
        MatterStatus.InvalidInState
      );
      expect(roborockAPI.app_segment_clean).not.toHaveBeenCalled();
      expect(roborockAPI.app_start).not.toHaveBeenCalled();
    });

    it("refuses to clean when the map switch fails", async () => {
      const { accessory, roborockAPI } = makeMulti({
        switchToMap: jest.fn().mockRejectedValue(new Error("vacuum is busy")),
      });
      await select(accessory, [3016]);
      await expect(start(accessory)).rejects.toBeInstanceOf(
        MatterStatus.InvalidInState
      );
      expect(roborockAPI.app_segment_clean).not.toHaveBeenCalled();
    });

    it("reports the current room on the loaded floor", () => {
      const { accessory, updateAccessoryState, setCurrent } = makeMulti();
      setCurrent(2);
      accessory.updateFromRoborockData({
        state: 18,
        cleaning_info: { segment_id: 16 },
      });
      expect(
        clusterUpdates(updateAccessoryState, "serviceArea")
      ).toContainEqual({ currentArea: 3016 });
    });
  });
});
