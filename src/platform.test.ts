import { APIEvent, PlatformAccessory } from "homebridge";

import RoborockPlatform from "./platform";
import { PLATFORM_NAME, PLUGIN_NAME } from "./settings";

jest.mock("../roborockLib/roborockAPI", () => ({
  Roborock: jest.fn().mockImplementation(() => ({
    getVacuumList: jest.fn(() => []),
    isInited: jest.fn(() => false),
    setDeviceNotify: jest.fn(),
    startService: jest.fn(),
    stopService: jest.fn(),
  })),
}));

type TestAccessory = PlatformAccessory<String> & {
  UUID: string;
  displayName: string;
  context: string;
};

function createAccessory(
  displayName: string,
  uuid: string,
  context: string
): TestAccessory {
  return {
    UUID: uuid,
    displayName,
    context,
  } as TestAccessory;
}

function createPlatform(
  skipDevices?: string,
  extraConfig: Record<string, unknown> = {}
) {
  const logger = {
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  };
  const api = {
    hap: {
      Characteristic: jest.fn(),
      Service: jest.fn(),
      uuid: {
        generate: jest.fn((value: string) => `uuid-${value}`),
      },
    },
    on: jest.fn(),
    platformAccessory: jest.fn(),
    registerPlatformAccessories: jest.fn(),
    unregisterPlatformAccessories: jest.fn(),
    updatePlatformAccessories: jest.fn(),
    user: {
      storagePath: jest.fn(() => "/tmp"),
    },
  };

  const platform = new RoborockPlatform(
    logger as any,
    {
      email: "user@example.com",
      password: "password",
      platform: PLATFORM_NAME,
      skipDevices,
      ...extraConfig,
    },
    api as any
  );

  return { api, logger, platform };
}

describe("RoborockPlatform cached accessories", () => {
  it("defers removing skipped cached accessories until launch is complete", async () => {
    const { api, platform } = createPlatform("skip-this-device");
    const accessory = createAccessory("S8", "uuid-s8", "skip-this-device");

    platform.configureAccessory(accessory);

    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();

    await platform.configurePlugin();

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      PLUGIN_NAME,
      PLATFORM_NAME,
      [accessory]
    );
  });

  it("defers duplicate cached accessory removal until launch is complete", async () => {
    const { api, platform } = createPlatform();
    const firstAccessory = createAccessory("S7", "uuid-s7", "s7-device");
    const duplicateAccessory = createAccessory("S7 Copy", "uuid-s7", "s7-copy");

    platform.configureAccessory(firstAccessory);
    platform.configureAccessory(duplicateAccessory);

    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();

    await platform.configurePlugin();

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      PLUGIN_NAME,
      PLATFORM_NAME,
      [duplicateAccessory]
    );
  });

  it("registers discovery after Homebridge finishes restoring cached accessories", () => {
    const { api } = createPlatform();

    expect(api.on).toHaveBeenCalledWith(
      APIEvent.DID_FINISH_LAUNCHING,
      expect.any(Function)
    );
  });
});

function setupMatterPlatform({
  devices = [{ duid: "dev1", name: "V1" }],
  scenes = (_duid: string): unknown[] => [],
  statusCache = { state: 5, battery: 80, charge_status: 0 },
  extraConfig = {},
}: {
  devices?: { duid: string; name: string }[];
  scenes?: (duid: string) => unknown[];
  statusCache?: Record<string, number>;
  extraConfig?: Record<string, unknown>;
} = {}) {
  const { api, platform } = createPlatform(undefined, {
    matterDevices: devices.map((device) => device.duid).join(","),
    ...extraConfig,
  });

  const matter = {
    uuid: { generate: jest.fn((value: string) => `m-${value}`) },
    deviceTypes: { RoboticVacuumCleaner: "rvc", OnOffOutlet: "outlet" },
    registerPlatformAccessories: jest.fn().mockResolvedValue(undefined),
    unregisterPlatformAccessories: jest.fn().mockResolvedValue(undefined),
    updateAccessoryState: jest.fn().mockResolvedValue(undefined),
  };
  (api as any).matter = matter;
  (api as any).isMatterAvailable = () => true;
  (api as any).isMatterEnabled = () => true;

  const roborockAPI = platform.roborockAPI;
  roborockAPI.isInited = jest.fn(() => true);
  roborockAPI.getVacuumList = jest.fn(() => devices);
  roborockAPI.getProductAttribute = jest.fn(() => "roborock.vacuum.a15");
  roborockAPI.getVacuumDeviceData = jest.fn(() => ({}));
  roborockAPI.getScenesForDevice = jest.fn(scenes);
  roborockAPI.getSegmentRooms = jest.fn(() => []);
  roborockAPI.getVacuumDeviceStatus = jest.fn(
    (_duid: string, field: string) => statusCache[field] ?? ""
  );

  return { api, matter, platform, roborockAPI, statusCache };
}

describe("RoborockPlatform Matter status updates", () => {
  it("seeds the vacuum status after Matter registration", async () => {
    const { matter, platform } = setupMatterPlatform();

    await platform.configurePlugin();
    await (platform as any).discoverDevices();

    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      "m-dev1",
      "rvcOperationalState",
      { operationalState: 1 },
      undefined
    );
  });

  it("refreshes the vacuum status when HomeData updates", async () => {
    const { matter, platform, roborockAPI, statusCache } =
      setupMatterPlatform();

    await platform.configurePlugin();
    await (platform as any).discoverDevices();
    matter.updateAccessoryState.mockClear();

    statusCache.state = 100; // Fully charged → Docked
    const notify = roborockAPI.setDeviceNotify.mock.calls[0][0];
    notify("HomeData", {});

    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      "m-dev1",
      "rvcOperationalState",
      { operationalState: 66 },
      undefined
    );
  });

  it("translates dps status payloads for the Matter vacuums", async () => {
    const { matter, platform, roborockAPI } = setupMatterPlatform();

    await platform.configurePlugin();
    await (platform as any).discoverDevices();
    matter.updateAccessoryState.mockClear();

    const notify = roborockAPI.setDeviceNotify.mock.calls[0][0];
    notify("CloudMessage", { dps: { "121": 8, "122": 55 } });

    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      "m-dev1",
      "rvcOperationalState",
      { operationalState: 65 },
      undefined
    );
  });

  it("routes duid-tagged transport payloads only to the matching device", async () => {
    const { matter, platform, roborockAPI } = setupMatterPlatform({
      devices: [
        { duid: "dev1", name: "V1" },
        { duid: "dev2", name: "V2" },
      ],
    });

    await platform.configurePlugin();
    await (platform as any).discoverDevices();
    matter.updateAccessoryState.mockClear();

    const notify = roborockAPI.setDeviceNotify.mock.calls[0][0];
    notify("CloudMessage", { dps: { "121": 8 } }, "dev2");

    const touchedUuids = matter.updateAccessoryState.mock.calls.map(
      (call: unknown[]) => call[0]
    );
    expect(touchedUuids).toContain("m-dev2");
    expect(touchedUuids).not.toContain("m-dev1");
  });
});

describe("RoborockPlatform Matter scene buttons", () => {
  it("suffixes duplicate scene names on every device regardless of discovery order", async () => {
    const { matter, platform } = setupMatterPlatform({
      devices: [
        { duid: "dev1", name: "V1" },
        { duid: "dev2", name: "V2" },
      ],
      scenes: (duid: string) => [
        { id: duid === "dev1" ? 10 : 20, name: "Clean", enabled: true },
      ],
    });

    await platform.configurePlugin();
    await (platform as any).discoverDevices();

    const registered = matter.registerPlatformAccessories.mock.calls.flatMap(
      (call: unknown[]) => call[2] as any[]
    );
    const sceneNames = registered
      .filter((accessory) => accessory.context?.sceneId !== undefined)
      .map((accessory) => accessory.displayName)
      .sort();
    expect(sceneNames).toEqual(["Clean (V1)", "Clean (V2)"]);
  });

  it("does not register scene buttons for devices excluded by matterSceneDevices", async () => {
    const { matter, platform } = setupMatterPlatform({
      devices: [
        { duid: "dev1", name: "V1" },
        { duid: "dev2", name: "V2" },
      ],
      scenes: () => [{ id: 10, name: "Clean", enabled: true }],
      extraConfig: { matterSceneDevices: "dev2" },
    });

    await platform.configurePlugin();
    await (platform as any).discoverDevices();

    const registered = matter.registerPlatformAccessories.mock.calls.flatMap(
      (call: unknown[]) => call[2] as any[]
    );
    const sceneOwners = registered
      .filter((accessory) => accessory.context?.sceneId !== undefined)
      .map((accessory) => accessory.context.duid);
    expect(sceneOwners).toEqual(["dev2"]);
  });
});

let actionHap: any;
beforeAll(async () => {
  // Use the real HAP implementation; Homebridge 2.5 ships it as ESM.
  actionHap = await import(
    require.resolve("@homebridge/hap-nodejs", {
      paths: [require.resolve("homebridge")],
    })
  );
});
function setupActionPlatform(extraConfig: Record<string, unknown> = {}) {
  const result = setupMatterPlatform({
    devices: [
      { duid: "dev1", name: "Saros Z70" },
      { duid: "dev2", name: "S8" },
    ],
    extraConfig: {
      returnToDockDevices: ["dev1", "dev2"],
      language: "de",
      ...extraConfig,
    },
  });
  (result.api as any).hap = actionHap;
  (result.api as any).platformAccessory = class extends actionHap.Accessory {
    context: any = {};
  };
  // HAP vacuum behavior has its own tests; exercise action registration and
  // cache isolation across protocol choices here.
  result.platform.createRoborockAccessory = jest.fn();
  result.roborockAPI.app_charge = jest.fn().mockResolvedValue(undefined);
  // Names come from the bundled catalog the API loads for `language`.
  const language = (extraConfig.language as string | undefined) ?? "de";
  const catalog = require(`../roborockLib/i18n/${language}/translations.json`);
  result.roborockAPI.getTranslation = jest.fn(
    (key: string) => catalog[key] || key
  );
  return result;
}
function cachedAction(api: any, duid = "dev1") {
  const a = new api.platformAccessory(
    "My dock action",
    actionHap.uuid.generate(`roborock-return-to-dock:${duid}`)
  );
  a.context = { duid, returnToDock: true };
  a.addService(actionHap.Service.Switch).updateCharacteristic(
    actionHap.Characteristic.On,
    true
  );
  return a;
}
function actionModel(accessory: any) {
  return accessory
    .getService(actionHap.Service.AccessoryInformation)
    .getCharacteristic(actionHap.Characteristic.Model).value;
}
function hapRegistered(api: any) {
  return api.registerPlatformAccessories.mock.calls.flatMap(
    (call: unknown[]) => call[2] as any[]
  );
}

describe("RoborockPlatform optional HomeKit return-to-dock actions", () => {
  it("is disabled by default", async () => {
    const { api, platform } = setupActionPlatform({
      returnToDockDevices: undefined,
    });
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(hapRegistered(api)).toEqual([]);
  });

  it("publishes both opted-in actions over HAP alongside native Matter vacuums", async () => {
    const { api, matter, platform } = setupActionPlatform({
      matterSceneDevices: "",
    });
    await platform.configurePlugin();
    await platform.discoverDevices();
    const actions = hapRegistered(api);
    expect(actions.map((a: any) => a.displayName)).toEqual([
      "Saros Z70 zur Station",
      "S8 zur Station",
    ]);
    expect(actions.map((a: any) => a.context.duid)).toEqual(["dev1", "dev2"]);
    expect(
      actions.every((a: any) => a.getService(actionHap.Service.Switch))
    ).toBe(true);
    expect(actions.map(actionModel)).toEqual([
      "roborock.vacuum.a15",
      "roborock.vacuum.a15",
    ]);
    const matterItems = matter.registerPlatformAccessories.mock.calls.flatMap(
      (call: unknown[]) => call[2] as any[]
    );
    expect(matterItems.filter((a: any) => a.deviceType === "rvc")).toHaveLength(
      2
    );
    expect(matterItems.some((a: any) => a.context?.returnToDock)).toBe(false);
  });

  it.each([
    ["en", "Saros Z70 Return to dock"],
    ["zh-tw", "Saros Z70 返回基座"],
    ["zh-cn", "Saros Z70 返回基座"],
  ])("names the action from the %s catalog", async (language, displayName) => {
    const { api, platform } = setupActionPlatform({
      language,
      returnToDockDevices: "dev1",
    });
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(hapRegistered(api).map((a: any) => a.displayName)).toEqual([
      displayName,
    ]);
  });

  it("also publishes actions for HAP vacuums and never duplicates them on rediscovery", async () => {
    const { api, platform } = setupActionPlatform({ matterDevices: "" });
    await platform.configurePlugin();
    await platform.discoverDevices();
    await platform.discoverDevices();
    expect(
      hapRegistered(api).filter((a: any) => a.context?.returnToDock)
    ).toHaveLength(2);
  });

  it("restores cache handlers and OFF even when login fails, without removing opted-in actions", async () => {
    const { api, platform, roborockAPI } = setupActionPlatform();
    roborockAPI.isInited = jest.fn(() => false);
    const cached = cachedAction(api);
    platform.configureAccessory(cached);
    expect(
      cached
        .getService(actionHap.Service.Switch)
        .getCharacteristic(actionHap.Characteristic.On).value
    ).toBe(false);
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(roborockAPI.app_charge).not.toHaveBeenCalled();
  });

  it("sets a restored action's model once the devices are known, not while restoring it", async () => {
    const { api, platform, roborockAPI } = setupActionPlatform({
      returnToDockDevices: "dev1",
    });
    const cached = cachedAction(api);
    cached
      .getService(actionHap.Service.AccessoryInformation)
      .setCharacteristic(actionHap.Characteristic.Model, "Vacuum");
    platform.configureAccessory(cached);
    // Before login the device list is empty, and a lookup only logs a warning.
    expect(roborockAPI.getProductAttribute).not.toHaveBeenCalled();
    expect(actionModel(cached)).toBe("Vacuum");
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(roborockAPI.getProductAttribute).toHaveBeenCalledWith(
      "dev1",
      "model"
    );
    expect(actionModel(cached)).toBe("roborock.vacuum.a15");
    expect(api.updatePlatformAccessories).toHaveBeenCalledWith([cached]);
  });

  it.each(["dev1", ""])(
    "keeps cached action identity across vacuum protocol choice (%s)",
    async (matterDevices) => {
      const { api, platform } = setupActionPlatform({
        matterDevices,
        returnToDockDevices: "dev1",
      });
      const cached = cachedAction(api);
      platform.configureAccessory(cached);
      await platform.configurePlugin();
      await platform.discoverDevices();
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalledWith(
        PLUGIN_NAME,
        PLATFORM_NAME,
        [cached]
      );
      expect(hapRegistered(api).some((a: any) => a.context?.returnToDock)).toBe(
        false
      );
      expect((platform as any).returnToDockAccessories.get(cached.UUID)).toBe(
        cached
      );
      expect((platform as any).accessories).not.toContain(cached);
    }
  );

  it.each([{ returnToDockDevices: "" }, { skipDevices: "dev1" }])(
    "removes only an explicitly disabled or skipped action (%p)",
    async (config) => {
      const { api, platform } = setupActionPlatform(config);
      const cached = cachedAction(api);
      platform.configureAccessory(cached);
      await platform.configurePlugin();
      await platform.discoverDevices();
      expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
        PLUGIN_NAME,
        PLATFORM_NAME,
        [cached]
      );
      expect((platform as any).returnToDockAccessories.has(cached.UUID)).toBe(
        false
      );
    }
  );

  it("preserves existing Matter endpoints when HomeKit actions are enabled", async () => {
    const { api, matter, platform } = setupActionPlatform();
    const scene = {
      UUID: "scene",
      displayName: "Scene",
      context: { duid: "dev1", sceneId: 10 },
    };
    const wash = {
      UUID: "wash",
      displayName: "Wash",
      context: { duid: "dev1", dockWash: true },
    };
    const vacuum = {
      UUID: "m-dev1",
      displayName: "Vacuum",
      context: { duid: "dev1" },
    };
    for (const a of [scene, wash, vacuum])
      platform.configureMatterAccessory(a as any);
    await platform.configurePlugin();
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect((platform as any).matterAccessories.has(scene.UUID)).toBe(true);
    expect((platform as any).matterAccessories.has(wash.UUID)).toBe(true);
    expect((platform as any).matterAccessories.has(vacuum.UUID)).toBe(true);
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  it("removes a disappeared robot's action only after successful discovery", async () => {
    const { api, platform, roborockAPI } = setupActionPlatform();
    const cached = cachedAction(api);
    platform.configureAccessory(cached);
    roborockAPI.getVacuumList = jest.fn(() => []);
    roborockAPI.getVacuumDeviceData = jest.fn(() => undefined);
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      PLUGIN_NAME,
      PLATFORM_NAME,
      [cached]
    );
  });

  it("disposes reset timers on shutdown", async () => {
    jest.useFakeTimers();
    try {
      const { api, platform } = setupActionPlatform({
        returnToDockDevices: "dev1",
      });
      await platform.configurePlugin();
      await platform.discoverDevices();
      const action = hapRegistered(api)[0];
      const characteristic = action
        .getService(actionHap.Service.Switch)
        .getCharacteristic(actionHap.Characteristic.On);
      await characteristic.handleSetRequest(true);
      const shutdown = api.on.mock.calls.find(
        (call) => call[0] === APIEvent.SHUTDOWN
      )![1];
      shutdown();
      await jest.advanceTimersByTimeAsync(1000);
      expect(characteristic.value).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("RoborockPlatform optional HomeKit status sensors", () => {
  const isSensor = (accessory: any) => accessory.context?.statusSensor;
  const contact = (accessory: any) =>
    accessory
      .getService(actionHap.Service.ContactSensor)
      .getCharacteristic(actionHap.Characteristic.ContactSensorState).value;

  function setup(extraConfig: Record<string, unknown> = {}) {
    const result = setupActionPlatform({
      returnToDockDevices: "",
      statusSensorDevices: "dev1",
      language: "en",
      ...extraConfig,
    });
    const status: Record<string, Record<string, number>> = {};
    result.roborockAPI.getVacuumDeviceStatus = jest.fn(
      (duid: string, field: string) => status[duid]?.[field] ?? ""
    );
    result.roborockAPI.pollStatus = jest.fn(async () => false);
    return { ...result, status };
  }

  function cachedSensor(api: any, kind = "cleaning", duid = "dev1") {
    const accessory = new api.platformAccessory(
      "My sensor",
      actionHap.uuid.generate(`roborock-status-sensor:${kind}:${duid}`)
    );
    accessory.context = { duid, statusSensor: kind };
    accessory.addService(actionHap.Service.ContactSensor);
    return accessory;
  }

  it("is disabled by default", async () => {
    const { api, platform } = setup({ statusSensorDevices: undefined });
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(hapRegistered(api).filter(isSensor)).toEqual([]);
  });

  it.each(["", "dev1,dev2"])(
    "adds both sensors of an opted-in vacuum once (Matter devices: '%s')",
    async (matterDevices) => {
      const { api, platform, status } = setup({ matterDevices });
      status.dev1 = { state: 5, in_cleaning: 1, error_code: 0 };
      await platform.configurePlugin();
      await platform.discoverDevices();
      await platform.discoverDevices();
      const sensors = hapRegistered(api).filter(isSensor);
      expect(sensors.map((a: any) => a.displayName)).toEqual([
        "Saros Z70 Cleaning",
        "Saros Z70 Error",
      ]);
      expect(sensors.map(contact)).toEqual([1, 0]);
      expect(sensors.map(actionModel)).toEqual([
        "roborock.vacuum.a15",
        "roborock.vacuum.a15",
      ]);
    }
  );

  it("follows status messages of its own vacuum and the periodic refresh", async () => {
    const { api, platform, roborockAPI, status } = setup();
    status.dev1 = { state: 8, in_cleaning: 0, error_code: 0 };
    await platform.configurePlugin();
    await platform.discoverDevices();
    const [cleaning, error] = hapRegistered(api).filter(isSensor);
    const notify = roborockAPI.setDeviceNotify.mock.calls[0][0];

    notify("CloudMessage", { dps: { "121": 5 } }, "dev2");
    expect(contact(cleaning)).toBe(0);
    notify("CloudMessage", { dps: { "121": 5 } }, "dev1");
    expect(contact(cleaning)).toBe(1);
    notify("LocalMessage", [{ state: 12, error_code: 8 }], "dev1");
    expect(contact(error)).toBe(1);

    notify("HomeData", {});
    expect(contact(cleaning)).toBe(0);
    expect(contact(error)).toBe(0);
  });

  it("keeps a restored sensor out of the vacuum cache while the login fails", async () => {
    const { api, platform, roborockAPI } = setup();
    roborockAPI.isInited = jest.fn(() => false);
    const cached = cachedSensor(api);
    platform.configureAccessory(cached);
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect((platform as any).accessories).toEqual([]);
  });

  it("reuses a restored sensor and keeps its name", async () => {
    const { api, platform } = setup();
    const cached = cachedSensor(api);
    platform.configureAccessory(cached);
    await platform.configurePlugin();
    await platform.discoverDevices();
    expect(
      hapRegistered(api)
        .filter(isSensor)
        .map((a: any) => a.context.statusSensor)
    ).toEqual(["error"]);
    expect(cached.displayName).toBe("My sensor");
  });

  it.each([{ statusSensorDevices: "" }, { skipDevices: "dev1" }])(
    "removes restored sensors with %p, also without a login",
    async (config) => {
      const { api, platform, roborockAPI } = setup(config);
      roborockAPI.isInited = jest.fn(() => false);
      const cached = cachedSensor(api);
      platform.configureAccessory(cached);
      await platform.configurePlugin();
      expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
        PLUGIN_NAME,
        PLATFORM_NAME,
        [cached]
      );
      expect((platform as any).statusSensorAccessories.size).toBe(0);
    }
  );

  it("adds no sensors for a skipped vacuum after a login", async () => {
    const { api, platform } = setup({ skipDevices: "dev1" });
    await platform.configurePlugin();
    await platform.discoverDevices();
    await platform.discoverDevices();
    expect(hapRegistered(api).filter(isSensor)).toEqual([]);
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  it("removes the sensors of a vacuum that left the account and of an unknown kind", async () => {
    const { api, platform, roborockAPI } = setup({
      statusSensorDevices: "dev1,gone",
    });
    roborockAPI.getVacuumDeviceData = jest.fn((duid: string) =>
      duid === "gone" ? undefined : { duid }
    );
    const gone = cachedSensor(api, "error", "gone");
    const unknown = cachedSensor(api, "mopping");
    platform.configureAccessory(gone);
    platform.configureAccessory(unknown);
    await platform.configurePlugin();
    await platform.discoverDevices();
    const removed = api.unregisterPlatformAccessories.mock.calls.flatMap(
      (call: unknown[]) => call[2] as any[]
    );
    expect(removed.map((a: any) => a.UUID).sort()).toEqual(
      [gone.UUID, unknown.UUID].sort()
    );
  });
});
