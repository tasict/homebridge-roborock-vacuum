import { RoborockReturnToDockAccessory } from "./return_to_dock_accessory";
let hap: any;
beforeAll(async () => {
  // Use the real HAP implementation; Homebridge 2.5 ships it as ESM.
  hap = await import(
    require.resolve("@homebridge/hap-nodejs", {
      paths: [require.resolve("homebridge")],
    })
  );
});
const { Roborock } = require("../roborockLib/roborockAPI");
const DUID = "robot-1";

function makeAccessory(
  appCharge = jest.fn().mockResolvedValue(undefined),
  cached?: any
) {
  const log = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const accessory =
    cached ||
    new hap.Accessory(
      "Saros Z70 zur Station",
      hap.uuid.generate(`roborock-return-to-dock:${DUID}`)
    );
  accessory.context = { duid: DUID, returnToDock: true };
  const handler = new RoborockReturnToDockAccessory(
    { hap } as any,
    log as any,
    accessory,
    { app_charge: appCharge } as any
  );
  const characteristic = accessory
    .getService(hap.Service.Switch)
    .getCharacteristic(hap.Characteristic.On);
  return { accessory, handler, characteristic, appCharge, log };
}

describe("return-to-dock HomeKit action", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("starts OFF without transmitting and uses a HomeKit switch", () => {
    const { accessory, characteristic, appCharge } = makeAccessory();
    expect(characteristic.value).toBe(false);
    expect(accessory.getService(hap.Service.Switch)).toBeDefined();
    expect(appCharge).not.toHaveBeenCalled();
  });

  it("awaits the actual request before HAP applies ON, then resets OFF", async () => {
    let accept!: () => void;
    const appCharge = jest.fn(
      () => new Promise<void>((resolve) => (accept = resolve))
    );
    const { characteristic } = makeAccessory(appCharge);
    let settled = false;
    const write = characteristic
      .handleSetRequest(true)
      .then(() => (settled = true));
    await jest.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);
    expect(characteristic.value).toBe(false);
    accept();
    await write;
    expect(appCharge).toHaveBeenCalledWith(DUID);
    expect(characteristic.value).toBe(true);
    await jest.advanceTimersByTimeAsync(1000);
    expect(characteristic.value).toBe(false);
  });

  it("returns a HomeKit failure and resets after failure for a successful repeat", async () => {
    const appCharge = jest
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const { characteristic, log } = makeAccessory(appCharge);
    await expect(characteristic.handleSetRequest(true)).rejects.toBe(
      hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to return"),
      expect.any(Error)
    );
    await jest.advanceTimersByTimeAsync(1000);
    expect(characteristic.value).toBe(false);
    await characteristic.handleSetRequest(true);
    expect(characteristic.value).toBe(true);
    await jest.advanceTimersByTimeAsync(1000);
    expect(characteristic.value).toBe(false);
    expect(appCharge).toHaveBeenCalledTimes(2);
  });

  it("OFF has no device effect", async () => {
    const { characteristic, appCharge } = makeAccessory();
    await characteristic.handleSetRequest(false);
    expect(appCharge).not.toHaveBeenCalled();
  });

  it("restores a cached switch OFF with one service and no startup command", () => {
    const initial = makeAccessory();
    initial.characteristic.updateValue(true);
    initial.handler.dispose();
    const restored = makeAccessory(undefined, initial.accessory);
    expect(restored.characteristic.value).toBe(false);
    expect(
      restored.accessory.services.filter(
        (s: any) => s.UUID === hap.Service.Switch.UUID
      )
    ).toHaveLength(1);
    expect(restored.appCharge).not.toHaveBeenCalled();
  });

  it("cancels the reset when the accessory is disposed", async () => {
    const { handler, characteristic } = makeAccessory();
    await characteristic.handleSetRequest(true);
    handler.dispose();
    await jest.advanceTimersByTimeAsync(1000);
    expect(characteristic.value).toBe(true);
  });
});

describe("app_charge acknowledgement", () => {
  function makeRoborock() {
    const api = new Roborock({
      log: {
        info: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
      },
    });
    api.bInited = true;
    api.vacuums[DUID] = {};
    api.sceneRunner.cancel = jest.fn();
    api.messageQueueHandler.sendRequest = jest.fn();
    return api;
  }

  it("cancels the scene and stays pending until the actual dock request is answered", async () => {
    const api = makeRoborock();
    let accept!: () => void;
    api.messageQueueHandler.sendRequest.mockReturnValue(
      new Promise<string[]>((resolve) => (accept = () => resolve(["ok"])))
    );
    let settled = false;
    const command = api.app_charge(DUID).then(() => (settled = true));
    await Promise.resolve();
    expect(api.sceneRunner.cancel).toHaveBeenCalledWith(DUID);
    expect(api.messageQueueHandler.sendRequest).toHaveBeenCalledWith(
      DUID,
      "app_charge",
      []
    );
    expect(settled).toBe(false);
    accept();
    await command;
    expect(settled).toBe(true);
  });

  it("propagates actual transport failure instead of reporting success", async () => {
    const api = makeRoborock();
    const failure = new Error("local and cloud timed out");
    api.messageQueueHandler.sendRequest.mockRejectedValue(failure);
    await expect(api.app_charge(DUID)).rejects.toBe(failure);
  });

  it.each([undefined, null, [], ["error"], { error: "busy" }])(
    "rejects once the robot has refused every attempt (%p)",
    async (result) => {
      jest.useFakeTimers();
      try {
        const api = makeRoborock();
        api.messageQueueHandler.sendRequest.mockResolvedValue(result);
        const command = expect(api.app_charge(DUID)).rejects.toThrow(
          /not acknowledged/
        );
        // HAP drops a write that takes 9 seconds.
        await jest.advanceTimersByTimeAsync(6000);
        await command;
        expect(api.messageQueueHandler.sendRequest).toHaveBeenCalledTimes(3);
      } finally {
        jest.useRealTimers();
      }
    }
  );

  describe("while the robot is still busy with a stop", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** Refuses the first dock commands; state is what a status poll reads. */
    function makeBusyRobot(
      refusals: number,
      state: number | "",
      inCleaning = 0
    ) {
      const api = makeRoborock();
      let refused = 0;
      api.messageQueueHandler.sendRequest.mockImplementation(
        async (_duid: string, method: string) =>
          method === "app_charge" && refused++ < refusals ? undefined : ["ok"]
      );
      api.pollStatus = jest.fn(async () => {
        if (state === "") return false;
        api.recordLiveStatus(DUID, { state, in_cleaning: inCleaning });
        return true;
      });
      const docks = () =>
        api.messageQueueHandler.sendRequest.mock.calls.filter(
          (call: unknown[]) => call[1] === "app_charge"
        ).length;
      return { api, docks };
    }

    it("asks again until the robot accepts", async () => {
      const { api, docks } = makeBusyRobot(2, 3);
      const command = expect(api.app_charge(DUID)).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(6000);
      await command;
      expect(docks()).toBe(3);
    });

    it("stays under HomeKit's 9 seconds when the status never arrives", async () => {
      const { api, docks } = makeBusyRobot(5, "");
      api.pollStatus = jest.fn(() => new Promise(() => {}));
      const command = expect(api.app_charge(DUID)).rejects.toThrow(
        /not acknowledged/
      );
      await jest.advanceTimersByTimeAsync(8000);
      await command;
      expect(docks()).toBe(3);
    });

    it("asks again when the status cannot be read", async () => {
      const { api, docks } = makeBusyRobot(1, "");
      const command = expect(api.app_charge(DUID)).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(6000);
      await command;
      expect(docks()).toBe(2);
    });

    it.each([6, 8, 15, 22, 23, 100])(
      "is done when the robot is on its dock or on the way (state %i)",
      async (state) => {
        const { api, docks } = makeBusyRobot(5, state);
        const command = expect(api.app_charge(DUID)).resolves.toBeUndefined();
        await jest.advanceTimersByTimeAsync(6000);
        await command;
        expect(docks()).toBe(1);
      }
    );

    it("keeps asking a robot that washes its mop in the middle of a clean", async () => {
      const { api, docks } = makeBusyRobot(5, 23, 1);
      const command = expect(api.app_charge(DUID)).rejects.toThrow(
        /not acknowledged/
      );
      await jest.advanceTimersByTimeAsync(6000);
      await command;
      expect(docks()).toBe(3);
    });

    it.each([
      ["app_start", (api: any) => api.app_start(DUID)],
      ["app_segment_clean", (api: any) => api.app_segment_clean(DUID, [16])],
      ["resume_segment_clean", (api: any) => api.resume_segment_clean(DUID)],
      ["app_pause", (api: any) => api.app_pause(DUID)],
      ["a scene", (api: any) => api.executeScene({ val: 7 })],
    ])("does not send the robot home from a later %s", async (_name, later) => {
      const { api, docks } = makeBusyRobot(5, 3);
      api.vacuums[DUID] = { command: jest.fn() };
      api.scenesData = { result: [{ id: 7, name: "Kitchen" }] };
      api.sceneRunner.targets = jest.fn(() => [DUID]);
      api.sceneRunner.localItems = jest.fn(() => null);
      api.executeSceneInCloud = jest.fn();
      const command = expect(api.app_charge(DUID)).rejects.toThrow(
        /another command/
      );
      await jest.advanceTimersByTimeAsync(500);
      await later(api);
      await jest.advanceTimersByTimeAsync(6000);
      await command;
      expect(docks()).toBe(1);
    });

    it("stops asking when the plugin shuts down", async () => {
      const { api, docks } = makeBusyRobot(5, 3);
      const command = expect(api.app_charge(DUID)).rejects.toThrow(
        /another command|not initialized/
      );
      await jest.advanceTimersByTimeAsync(500);
      api.bInited = false;
      await jest.advanceTimersByTimeAsync(6000);
      await command;
      expect(docks()).toBe(1);
    });
  });

  it("accepts the Q10 queue's write acknowledgement", async () => {
    const api = makeRoborock();
    api.messageQueueHandler.sendRequest.mockResolvedValue("ok");
    await expect(api.app_charge(DUID)).resolves.toBeUndefined();
  });

  it("rejects before transmission when the adapter or device is unavailable", async () => {
    const api = makeRoborock();
    api.bInited = false;
    await expect(api.app_charge(DUID)).rejects.toThrow(/not initialized/);
    api.bInited = true;
    delete api.vacuums[DUID];
    await expect(api.app_charge(DUID)).rejects.toThrow(/unknown device/);
    expect(api.messageQueueHandler.sendRequest).not.toHaveBeenCalled();
  });
});
