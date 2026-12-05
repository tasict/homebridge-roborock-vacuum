/** Momentary HomeKit action on the existing HAP bridge, alongside any vacuum protocol. */
import type {
  API,
  CharacteristicValue,
  Logger,
  PlatformAccessory,
  Service,
} from "homebridge";
import { RoborockApi } from "./roborock_api";

export interface ReturnToDockContext {
  duid: string;
  returnToDock: true;
}

const RESET_DELAY_MS = 1000;

export class RoborockReturnToDockAccessory {
  private readonly service: Service;
  private currentOn = false;
  private resetTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly api: API,
    private readonly log: Logger,
    private readonly accessory: PlatformAccessory<ReturnToDockContext>,
    private readonly roborockAPI: RoborockApi
  ) {
    const { Service, Characteristic } = api.hap;
    // The model is set by updateModel() once the Roborock account is loaded.
    accessory
      .getService(Service.AccessoryInformation)
      ?.setCharacteristic(Characteristic.Manufacturer, "Roborock")
      .setCharacteristic(
        Characteristic.SerialNumber,
        `${accessory.context.duid}-RTD`
      );
    this.service =
      accessory.getService(Service.Switch) ||
      accessory.addService(
        Service.Switch,
        accessory.displayName,
        "return-to-dock"
      );
    this.service
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.currentOn)
      .onSet((value) => this.handleSet(value));
    // Cached ON state is a previous action, never a request to dock on startup.
    this.reset();
  }

  private async handleSet(value: CharacteristicValue): Promise<void> {
    if (!value) {
      this.currentOn = false;
      return;
    }
    this.log.info(`[${this.accessory.displayName}] Returning vacuum to dock`);
    try {
      await this.roborockAPI.app_charge(this.accessory.context.duid);
      this.currentOn = true;
    } catch (error) {
      this.log.error(
        `[${this.accessory.displayName}] Failed to return vacuum to dock:`,
        error
      );
      throw new this.api.hap.HapStatusError(
        this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
      );
    } finally {
      // HAP applies the requested ON value after onSet resolves. Publish OFF
      // later, even after errors, so a subsequent automation can trigger again.
      if (!this.disposed) {
        clearTimeout(this.resetTimer);
        this.resetTimer = setTimeout(() => {
          this.resetTimer = undefined;
          this.reset();
        }, RESET_DELAY_MS);
        this.resetTimer.unref?.();
      }
    }
  }

  /**
   * Show the robot's model. A switch restored from cache is set up before
   * login, when the model is not known yet, so the platform calls this once
   * the device list has loaded.
   */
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

  public reset(): void {
    if (this.disposed) {
      return;
    }
    this.currentOn = false;
    this.service.updateCharacteristic(this.api.hap.Characteristic.On, false);
  }

  public dispose(): void {
    this.disposed = true;
    clearTimeout(this.resetTimer);
    this.resetTimer = undefined;
  }
}
