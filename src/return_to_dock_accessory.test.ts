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
    "rejects an absent or unrecognized command acknowledgement (%p)",
    async (result) => {
      const api = makeRoborock();
      api.messageQueueHandler.sendRequest.mockResolvedValue(result);
      await expect(api.app_charge(DUID)).rejects.toThrow(/not acknowledged/);
    }
  );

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
