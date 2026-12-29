import {
  RoborockStatusSensorAccessory,
  StatusSensorKind,
  hasError,
  isCleanUnderWay,
} from "./status_sensor_accessory";

let hap: any;
beforeAll(async () => {
  // Use the real HAP implementation; Homebridge 2.5 ships it as ESM.
  hap = await import(
    require.resolve("@homebridge/hap-nodejs", {
      paths: [require.resolve("homebridge")],
    })
  );
});

const DUID = "robot-1";
const CLOSED = 0; // CONTACT_DETECTED
const OPEN = 1; // CONTACT_NOT_DETECTED

function makeSensor(
  kind: StatusSensorKind,
  known: Record<string, number> = {},
  cached?: any
) {
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const pollStatus = jest.fn(async () => false);
  const accessory =
    cached ||
    new hap.Accessory(
      `S8 ${kind}`,
      hap.uuid.generate(`roborock-status-sensor:${kind}:${DUID}`)
    );
  accessory.context = { duid: DUID, statusSensor: kind };
  const sensor = new RoborockStatusSensorAccessory(
    { hap } as any,
    log as any,
    accessory,
    {
      getVacuumDeviceStatus: jest.fn(
        (_duid: string, field: string) => known[field] ?? ""
      ),
      getProductAttribute: jest.fn(() => "roborock.vacuum.a51"),
      pollStatus,
    } as any
  );
  const value = () =>
    accessory
      .getService(hap.Service.ContactSensor)
      .getCharacteristic(hap.Characteristic.ContactSensorState).value;
  return { accessory, sensor, value, known, log, pollStatus };
}

describe("isCleanUnderWay", () => {
  it.each([5, 11, 17, 18, 6301, 6305, 6309])(
    "is cleaning in state %i",
    (state) => {
      expect(isCleanUnderWay({ state })).toBe(true);
    }
  );

  it.each([6, 10, 12, 15, 22, 23, 26, 33])(
    "counts state %i only while the clean is unfinished",
    (state) => {
      expect(isCleanUnderWay({ state, in_cleaning: 1 })).toBe(true);
      expect(isCleanUnderWay({ state, in_cleaning: 0 })).toBe(false);
      expect(isCleanUnderWay({ state })).toBe(false);
    }
  );

  it.each([2, 3, 4, 8, 14, 16, 29, 100])(
    "is not cleaning in state %i, even with a clean left unfinished",
    (state) => {
      expect(isCleanUnderWay({ state, in_cleaning: 3 })).toBe(false);
    }
  );

  it("is unknown without a state", () => {
    expect(isCleanUnderWay({ in_cleaning: 1 })).toBeUndefined();
  });
});

describe("hasError", () => {
  it("covers the vacuum and its dock, and is unknown without either", () => {
    expect(hasError({ error_code: 8 })).toBe(true);
    expect(hasError({ error_code: 0, dock_error_status: 38 })).toBe(true);
    expect(hasError({ error_code: 0, dock_error_status: 0 })).toBe(false);
    expect(hasError({ error_code: 0 })).toBe(false);
    expect(hasError({ state: 5 })).toBeUndefined();
  });
});

describe("status contact sensors", () => {
  it("follows a clean with a mop wash in the middle, without closing in between", () => {
    const { sensor, value, log } = makeSensor("cleaning");
    const seen = [
      { state: 8, in_cleaning: 0 },
      { state: 18, in_cleaning: 3 },
      { state: 26, in_cleaning: 3 },
      { state: 23, in_cleaning: 3 },
      { state: 18, in_cleaning: 3 },
      { state: 10, in_cleaning: 3 },
      { state: 18, in_cleaning: 3 },
      { state: 6, in_cleaning: 0 },
      { state: 23, in_cleaning: 0 },
      { state: 8, in_cleaning: 0 },
    ].map((status) => {
      sensor.updateFromRoborockData(status);
      return value();
    });
    expect(seen).toEqual([
      CLOSED,
      OPEN,
      OPEN,
      OPEN,
      OPEN,
      OPEN,
      OPEN,
      CLOSED,
      CLOSED,
      CLOSED,
    ]);
    expect(log.info).toHaveBeenCalledTimes(2);
  });

  it("completes a push that names only the state from the last known status", () => {
    const { sensor, value } = makeSensor("cleaning", { in_cleaning: 1 });
    sensor.updateFromRoborockData({ state: 23 });
    expect(value()).toBe(OPEN);
  });

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("asks the vacuum before it closes on a push with an outdated in_cleaning", async () => {
    const { sensor, value, known, log, pollStatus } = makeSensor("cleaning", {
      in_cleaning: 0,
    });
    pollStatus.mockImplementation(async () => {
      Object.assign(known, { state: 26, in_cleaning: 3 });
      sensor.updateFromRoborockData({ state: 26, in_cleaning: 3 });
      return true;
    });
    sensor.updateFromRoborockData({ state: 18 });
    known.state = 26;
    sensor.updateFromRoborockData({ state: 26 });
    sensor.updateFromRoborockData({ state: 26 });
    sensor.updateFromRoborockData();
    expect(value()).toBe(OPEN);
    await settle();
    expect(value()).toBe(OPEN);
    expect(pollStatus).toHaveBeenCalledTimes(1);
    expect(log.info).not.toHaveBeenCalled();
  });

  it("closes as soon as the vacuum confirms that the clean is over", async () => {
    const { sensor, value, known, pollStatus } = makeSensor("cleaning", {
      in_cleaning: 3,
    });
    pollStatus.mockImplementation(async () => {
      Object.assign(known, { state: 6, in_cleaning: 0 });
      return true;
    });
    sensor.updateFromRoborockData({ state: 18 });
    sensor.updateFromRoborockData({ state: 6 });
    await settle();
    expect(value()).toBe(CLOSED);
  });

  it("goes by the last known status when the vacuum does not answer", async () => {
    const { sensor, value, known, pollStatus } = makeSensor("cleaning");
    pollStatus.mockRejectedValue(new Error("timeout"));
    sensor.updateFromRoborockData({ state: 5 });
    known.state = 10;
    sensor.updateFromRoborockData({ state: 10 });
    await settle();
    expect(value()).toBe(CLOSED);
    expect(pollStatus).toHaveBeenCalledTimes(1);
  });

  it("opens on a vacuum error and says which one in the log", () => {
    const { sensor, value, log } = makeSensor("error", {
      error_code: 0,
      dock_error_status: 0,
    });
    sensor.updateFromRoborockData();
    expect(value()).toBe(CLOSED);
    expect(log.info).not.toHaveBeenCalled();

    sensor.updateFromRoborockData({ error_code: 8 });
    expect(value()).toBe(OPEN);
    expect(log.info).toHaveBeenLastCalledWith(
      "[S8 error] Open: Device stuck (error 8)"
    );

    sensor.updateFromRoborockData({ error_code: 0 });
    expect(value()).toBe(CLOSED);
  });

  it("stays open for a dock error when a push reports the vacuum as fine", () => {
    const { sensor, value, log } = makeSensor("error", {
      error_code: 0,
      dock_error_status: 38,
    });
    sensor.updateFromRoborockData();
    sensor.updateFromRoborockData({ error_code: 0 });
    expect(value()).toBe(OPEN);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      "[S8 error] Open: Clean water tank empty (dock error 38)"
    );
  });

  it("keeps the cached value until the status is known, on one service", () => {
    const first = makeSensor("cleaning");
    first.sensor.updateFromRoborockData({ state: 5 });
    const restored = makeSensor("cleaning", {}, first.accessory);
    restored.sensor.updateFromRoborockData();
    expect(restored.value()).toBe(OPEN);
    restored.known.state = 8;
    restored.sensor.updateFromRoborockData();
    expect(restored.value()).toBe(CLOSED);
    expect(
      restored.accessory.services.filter(
        (service: any) => service.UUID === hap.Service.ContactSensor.UUID
      )
    ).toHaveLength(1);
  });

  it("ignores values that are not numbers", () => {
    const { sensor, value } = makeSensor("error");
    sensor.updateFromRoborockData({ error_code: "8", dock_error_status: {} });
    expect(value()).toBe(CLOSED);
  });
});
