/**
 * Optional contact sensors on the existing HAP bridge that follow a vacuum's
 * status, alongside any vacuum protocol: Apple Home can start automations and
 * send notifications from them, which it cannot do from a Matter vacuum.
 */
import type { API, Logger, PlatformAccessory, Service } from "homebridge";
import {
  ROBOROCK_DOCK_ERROR_LABELS,
  ROBOROCK_ERROR_LABELS,
} from "./error_codes";
import type { RoborockApi } from "./roborock_api";

export const STATUS_SENSOR_KINDS = ["cleaning", "error"] as const;
export type StatusSensorKind = (typeof STATUS_SENSOR_KINDS)[number];

export interface StatusSensorContext {
  duid: string;
  statusSensor: StatusSensorKind;
}

/** Status fields the sensors are derived from (get_status names). */
interface SensorStatus {
  state?: number;
  in_cleaning?: number;
  error_code?: number;
  dock_error_status?: number;
}

const STATUS_FIELDS = [
  "state",
  "in_cleaning",
  "error_code",
  "dock_error_status",
] as const;

// The vacuum is cleaning: whole home, spot, zones, rooms, and the mopping
// states of the B01/Q10 generation.
const CLEANING_STATES = new Set([
  5, 11, 17, 18, 6301, 6302, 6303, 6304, 6305, 6306, 6307, 6308, 6309,
]);

// Stops on the way that belong to a clean only while in_cleaning says it is
// unfinished: returning, paused, in error, docking, emptying the bin, washing
// the mop, attaching or detaching the mop, and the robotic arm at work. The
// same states after the last room are not cleaning any more.
const INTERRUPTED_STATES = new Set([
  6, 10, 12, 15, 22, 23, 25, 26, 33, 34, 38, 41, 6310,
]);

/** Whether a clean is under way, or undefined while the state is unknown. */
export function isCleanUnderWay(status: SensorStatus): boolean | undefined {
  if (status.state === undefined) {
    return undefined;
  }
  return (
    CLEANING_STATES.has(status.state) ||
    (INTERRUPTED_STATES.has(status.state) && (status.in_cleaning ?? 0) > 0)
  );
}

/** Whether the vacuum or its dock reports an error; undefined when unknown. */
export function hasError(status: SensorStatus): boolean | undefined {
  if (
    status.error_code === undefined &&
    status.dock_error_status === undefined
  ) {
    return undefined;
  }
  return !!status.error_code || !!status.dock_error_status;
}

function describeError(status: SensorStatus): string {
  const parts: string[] = [];
  if (status.error_code) {
    const label = ROBOROCK_ERROR_LABELS[status.error_code] ?? "Unknown error";
    parts.push(`${label} (error ${status.error_code})`);
  }
  if (status.dock_error_status) {
    const label =
      ROBOROCK_DOCK_ERROR_LABELS[status.dock_error_status] ??
      "Unknown dock error";
    parts.push(`${label} (dock error ${status.dock_error_status})`);
  }
  return parts.join(", ");
}

export class RoborockStatusSensorAccessory {
  private readonly service: Service;
  private readonly kind: StatusSensorKind;
  // Undefined until the vacuum's status is known; a sensor restored from
  // cache keeps showing its last value until then.
  private open?: boolean;
  private lastState?: number;
  private confirming = false;

  constructor(
    private readonly api: API,
    private readonly log: Logger,
    private readonly accessory: PlatformAccessory<StatusSensorContext>,
    private readonly roborockAPI: RoborockApi
  ) {
    const { Service, Characteristic } = api.hap;
    this.kind = accessory.context.statusSensor;
    accessory
      .getService(Service.AccessoryInformation)
      ?.setCharacteristic(Characteristic.Manufacturer, "Roborock")
      .setCharacteristic(
        Characteristic.SerialNumber,
        `${accessory.context.duid}-${this.kind}`
      );
    this.service =
      accessory.getService(Service.ContactSensor) ||
      accessory.addService(
        Service.ContactSensor,
        accessory.displayName,
        `status-${this.kind}`
      );
  }

  /** Show the robot's model, known once the device list has loaded. */
  public updateModel(): void {
    const { Service, Characteristic } = this.api.hap;
    this.accessory
      .getService(Service.AccessoryInformation)
      ?.setCharacteristic(
        Characteristic.Model,
        this.roborockAPI.getProductAttribute?.(
          this.accessory.context.duid,
          "model"
        ) || "Vacuum"
      );
  }

  /**
   * Follow a status message. Fields it does not carry (a push names only what
   * changed) come from the last known status.
   */
  public updateFromRoborockData(data: Record<string, unknown> = {}): void {
    const status: SensorStatus = {};
    for (const field of STATUS_FIELDS) {
      const value =
        data[field] ??
        this.roborockAPI.getVacuumDeviceStatus(
          this.accessory.context.duid,
          field
        );
      if (typeof value === "number") {
        status[field] = value;
      }
    }

    if (this.kind === "cleaning" && this.needsConfirmation(data, status)) {
      return;
    }
    const open =
      this.kind === "cleaning" ? isCleanUnderWay(status) : hasError(status);
    if (open === undefined || open === this.open) {
      return;
    }
    // The first value after a start is a state, not a change worth logging,
    // unless it is an error.
    if (this.open !== undefined || (open && this.kind === "error")) {
      this.log.info(
        `[${this.accessory.displayName}] ${this.describe(open, status)}`
      );
    }
    this.open = open;

    const { ContactSensorState } = this.api.hap.Characteristic;
    this.service.updateCharacteristic(
      ContactSensorState,
      open
        ? ContactSensorState.CONTACT_NOT_DETECTED
        : ContactSensorState.CONTACT_DETECTED
    );
  }

  /**
   * A push names the new state but not in_cleaning, which can be minutes old
   * by then. When a running clean is interrupted, ask the vacuum whether the
   * clean is over before the sensor closes; a vacuum that does not answer is
   * judged by its last known status.
   */
  private needsConfirmation(
    data: Record<string, unknown>,
    status: SensorStatus
  ): boolean {
    const changed = status.state !== this.lastState;
    this.lastState = status.state;
    if (
      !this.open ||
      data.in_cleaning !== undefined ||
      status.state === undefined ||
      !INTERRUPTED_STATES.has(status.state)
    ) {
      return false;
    }
    if (!this.confirming && changed && data.state !== undefined) {
      this.confirming = true;
      this.roborockAPI
        .pollStatus(this.accessory.context.duid)
        .catch(() => false)
        .then(() => {
          this.confirming = false;
          this.updateFromRoborockData();
        });
    }
    return this.confirming;
  }

  private describe(open: boolean, status: SensorStatus): string {
    if (this.kind === "error") {
      return open ? `Open: ${describeError(status)}` : "Closed: no error";
    }
    return open ? "Open: cleaning" : "Closed: not cleaning";
  }
}
