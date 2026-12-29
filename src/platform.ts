import {
  API,
  APIEvent,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  MatterAccessory,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from "homebridge";

import RoborockVacuumAccessory from "./vacuum_accessory";
import { RoborockVacuumMatterAccessory } from "./vacuum_matter_accessory";
import { RoborockSceneMatterAccessory } from "./scene_matter_accessory";
import { RoborockDockWashMatterAccessory } from "./dock_wash_matter_accessory";
import {
  RoborockReturnToDockAccessory,
  ReturnToDockContext,
} from "./return_to_dock_accessory";
import {
  RoborockStatusSensorAccessory,
  STATUS_SENSOR_KINDS,
  StatusSensorContext,
  StatusSensorKind,
} from "./status_sensor_accessory";

import RoborockPlatformLogger from "./logger";
import { RoborockApi } from "./roborock_api";
import { RoborockPlatformConfig } from "./types";
import { PLATFORM_NAME, PLUGIN_NAME } from "./settings";
import { decryptSession } from "./crypto";
import { DeviceErrorBridge, DeviceErrorEntry } from "./device_error_bridge";
import { MapService } from "./map/map_service";
import {
  DeviceProtocol,
  isMatterFallback,
  parseDeviceIds,
  resolveDeviceProtocol,
} from "./protocol";

const DEP0040_CODE = "DEP0040";
let dep0040FilterInstalled = false;

function installDeprecationWarningFilter(): void {
  if (dep0040FilterInstalled) {
    return;
  }

  dep0040FilterInstalled = true;

  const originalEmitWarning = process.emitWarning.bind(process);
  let dep0040Logged = false;

  process.emitWarning = ((
    warning: string | Error,
    type?: string,
    code?: string,
    ctor?: Function
  ): void => {
    const warningCode =
      typeof warning === "object" && warning !== null && "code" in warning
        ? String((warning as { code?: string }).code)
        : code;

    if (warningCode === DEP0040_CODE) {
      if (!dep0040Logged) {
        dep0040Logged = true;
        process.stderr.write(
          "[Roborock Vacuum] Suppressed Node.js DEP0040 warning from upstream dependency.\n"
        );
      }
      return;
    }

    (originalEmitWarning as (...args: unknown[]) => void)(
      warning,
      type,
      code,
      ctor
    );
  }) as typeof process.emitWarning;
}

installDeprecationWarningFilter();

const Roborock = require("../roborockLib/roborockAPI").Roborock;
const { forLog } = require("../roborockLib/lib/redact");

// Spontaneous MQTT status messages arrive as schema-id "dps" maps instead of
// named get_status fields. Translated once in the device-notify fan-out so
// every accessory (HAP and Matter) consumes named fields only.
const DPS_STATUS_FIELDS: Record<string, string> = {
  "120": "error_code",
  "121": "state",
  "122": "battery",
  "123": "fan_power",
  "124": "water_box_mode",
  "133": "charge_status",
};

function translateDpsFields(payload: Record<string, any>): Record<string, any> {
  const dps = payload.dps;
  if (!dps || typeof dps !== "object") {
    return payload;
  }

  const translated = { ...payload };
  for (const [dpsId, field] of Object.entries(DPS_STATUS_FIELDS)) {
    if (dps[dpsId] !== undefined) {
      translated[field] = dps[dpsId];
    }
  }
  return translated;
}

/**
 * Roborock App Platform Plugin for Homebridge
 * Based on https://github.com/homebridge/homebridge-plugin-template
 */
export default class RoborockPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // Used to track restored cached accessories
  private readonly accessories: PlatformAccessory<String>[] = [];
  private readonly cachedAccessoriesToRemove: PlatformAccessory<String>[] = [];
  private readonly vacuums: RoborockVacuumAccessory[] = [];

  // Matter (Homebridge 2.x) — populated only when Matter is available.
  private readonly matterAccessories: Map<string, MatterAccessory> = new Map();
  private readonly matterVacuums: Map<string, RoborockVacuumMatterAccessory> =
    new Map();
  private matterEnabled = false;
  // Matter scene buttons registered this session, and per-device info needed
  // to (re)create them when scenes finish loading after startup.
  private readonly matterSceneUuids: Set<string> = new Set();
  private readonly matterDeviceInfo: Map<string, any> = new Map();
  private matterSceneSyncInProgress = false;
  // Dock mop-wash switches, keyed by duid (only washing-capable docks).
  private readonly matterDockWash: Map<
    string,
    RoborockDockWashMatterAccessory
  > = new Map();
  // Action accessories use HAP regardless of the native vacuum protocol.
  private readonly returnToDockAccessories = new Map<
    string,
    PlatformAccessory<ReturnToDockContext>
  >();
  private readonly returnToDockHandlers = new Map<
    string,
    RoborockReturnToDockAccessory
  >();
  // Status sensors, keyed by accessory UUID (one per vacuum and kind).
  private readonly statusSensorAccessories = new Map<
    string,
    PlatformAccessory<StatusSensorContext>
  >();
  private readonly statusSensorHandlers = new Map<
    string,
    RoborockStatusSensorAccessory
  >();

  public readonly roborockAPI: RoborockApi;
  public readonly log: RoborockPlatformLogger;
  private readonly homebridgeLogger: Logger;

  public platformConfig: RoborockPlatformConfig;
  private readonly skippedDeviceIds: Set<string>;
  private readonly matterDeviceIds: Set<string>;
  // Devices whose scenes are bridged as Matter buttons. null means the
  // option is absent from the config (legacy) — enabled for every device.
  private readonly matterSceneDeviceIds: Set<string> | null;
  private readonly returnToDockDeviceIds: Set<string>;
  private readonly statusSensorDeviceIds: Set<string>;
  // Device errors shown on the settings page, which can ask for them to be
  // resolved (see device_error_bridge.ts).
  private readonly errorBridge: DeviceErrorBridge;
  // Maps for the settings page's map view (see map/map_service.ts).
  private readonly mapService: MapService;

  /**
   * This constructor is where you should parse the user config
   * and discover/register accessories with Homebridge.
   *
   * @param logger Homebridge logger
   * @param config Homebridge platform config
   * @param api Homebridge API
   */
  constructor(
    homebridgeLogger: Logger,
    config: PlatformConfig,
    private readonly api: API
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.platformConfig = config as RoborockPlatformConfig;
    this.homebridgeLogger = homebridgeLogger;
    this.skippedDeviceIds = new Set(
      parseDeviceIds(this.platformConfig.skipDevices)
    );
    this.matterDeviceIds = new Set(
      parseDeviceIds(this.platformConfig.matterDevices)
    );
    this.matterSceneDeviceIds =
      this.platformConfig.matterSceneDevices === undefined
        ? null
        : new Set(parseDeviceIds(this.platformConfig.matterSceneDevices));
    this.returnToDockDeviceIds = new Set(
      parseDeviceIds(this.platformConfig.returnToDockDevices)
    );
    this.statusSensorDeviceIds = new Set(
      parseDeviceIds(this.platformConfig.statusSensorDevices)
    );

    // Initialise logging utility
    this.log = new RoborockPlatformLogger(
      homebridgeLogger,
      this.platformConfig.debugMode
    );
    // Create Roborock App communication module

    const username = this.platformConfig.email;
    const password = this.platformConfig.password;
    const baseURL = this.platformConfig.baseURL;
    const debugMode = this.platformConfig.debugMode;

    const storagePath = this.api.user.storagePath();
    const decryptedSession = this.platformConfig.encryptedToken
      ? decryptSession(this.platformConfig.encryptedToken, storagePath)
      : null;

    this.roborockAPI = new Roborock({
      username: username,
      password: password,
      debug: debugMode,
      baseURL: baseURL,
      language: this.platformConfig.language,
      log: this.log,
      userData: decryptedSession,
      storagePath: storagePath,
      currentRoomMqtt: this.platformConfig.currentRoomMqtt,
    });

    this.errorBridge = new DeviceErrorBridge(
      storagePath,
      async (duid) => {
        const sent = await this.roborockAPI.resolveError(duid);
        this.publishDeviceErrors();
        return sent;
      },
      this.log
    );

    this.mapService = new MapService(
      storagePath,
      this.roborockAPI,
      (duid) =>
        this.roborockAPI.isInited() &&
        !this.isSkippedDeviceId(duid) &&
        this.roborockAPI.getVacuumList().some((device) => device.duid === duid),
      this.log
    );

    /**
     * When this event is fired it means Homebridge has restored all cached accessories from disk.
     * Dynamic Platform plugins should only register new accessories after this event was fired,
     * in order to ensure they weren't added to homebridge already. This event can also be used
     * to start discovery of new accessories.
     */
    this.api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      this.log.debug("Finished launching and restored cached accessories.");
      this.configurePlugin().catch((error) => {
        this.log.error(
          `Failed to start the Roborock platform: ${error}. ` +
            "The plugin will stay idle; fix the configuration or connectivity " +
            "issue and restart Homebridge."
        );
        this.log.debug(error);
      });
    });

    this.api.on(APIEvent.SHUTDOWN, () => {
      this.log.debug("Shutting down...");

      this.errorBridge.stop();
      this.mapService.stop();
      for (const returnToDock of this.returnToDockHandlers.values()) {
        returnToDock.dispose();
      }

      if (this.roborockAPI) {
        this.roborockAPI.stopService();
      }
    });
  }

  async configurePlugin() {
    await this.detectMatterSupport();
    this.reconcileHapCachedAccessories();
    this.reconcileReturnToDockAccessories();
    this.reconcileStatusSensors();
    await this.reconcileMatterCachedAccessories();
    this.removeDeferredCachedAccessories();
    await this.loginAndDiscoverDevices();
  }

  /**
   * Detect whether the Homebridge runtime exposes an enabled Matter bridge.
   * On Homebridge 1.x, or when Matter is disabled, this stays false and every
   * device is published over HAP (Matter selections fall back with a warning).
   */
  private async detectMatterSupport(): Promise<void> {
    const available = this.api.isMatterAvailable?.() ?? false;
    const enabled = this.api.isMatterEnabled?.() ?? false;

    if (available && enabled) {
      this.matterEnabled = true;
      this.log.info("Matter support is enabled.");
      return;
    }

    this.matterEnabled = false;
    if (this.matterDeviceIds.size > 0) {
      this.log.warn(
        "One or more devices are configured for Matter, but Matter is not " +
          "available in this Homebridge. They will be published over HAP instead. " +
          'Enable Matter (Homebridge 2.x, "matter": true on the bridge or ' +
          '"_bridge") to use it.'
      );
    }
  }

  private resolveProtocol(deviceId: unknown): DeviceProtocol {
    if (typeof deviceId !== "string" && !(deviceId instanceof String)) {
      return "hap";
    }

    return resolveDeviceProtocol(`${deviceId}`, {
      skipIds: this.skippedDeviceIds,
      matterIds: this.matterDeviceIds,
      matterEnabled: this.matterEnabled,
    });
  }

  private isMatterFallbackDevice(deviceId: string): boolean {
    return isMatterFallback(deviceId, {
      skipIds: this.skippedDeviceIds,
      matterIds: this.matterDeviceIds,
      matterEnabled: this.matterEnabled,
    });
  }

  async loginAndDiscoverDevices() {
    if (!this.platformConfig.email) {
      this.log.error(
        "Email is not configured - aborting plugin start. " +
          "Please set the field `email` in your config and restart Homebridge."
      );
      return;
    }

    if (!this.platformConfig.password && !this.platformConfig.encryptedToken) {
      this.log.error(
        "Password is not configured - aborting plugin start. " +
          "Please set `password` or complete login in the Config UI."
      );
      return;
    }

    const self = this;

    self.roborockAPI.setDeviceNotify(function (id, homeData, duid) {
      self.log.debug(`${id} notifyDeviceUpdater:${forLog(homeData)}`);

      if (id === "CloudMessage" || id === "LocalMessage") {
        // Transport messages belong to one device: unwrap the single-element
        // result array, translate schema-id dps fields once, and deliver the
        // payload only to that device's accessories. Applying it to every
        // accessory would make vacuum B show vacuum A's state and battery.
        // A payload without a duid (older lib) falls back to the broadcast.
        const payload = Array.isArray(homeData) ? homeData[0] : homeData;
        if (!payload || typeof payload !== "object") {
          return;
        }
        const data = translateDpsFields(payload);

        for (const vacuum of self.vacuums) {
          if (duid === undefined || vacuum.duid === duid) {
            vacuum.notifyDeviceUpdater(id, data);
          }
        }
        for (const [matterDuid, matterVacuum] of self.matterVacuums) {
          if (duid !== undefined && matterDuid !== duid) {
            continue;
          }
          matterVacuum.updateFromRoborockData(data);
          matterVacuum.updateSupportedAreas();
        }
        for (const [dockDuid, dockWash] of self.matterDockWash) {
          if (duid === undefined || dockDuid === duid) {
            dockWash.updateFromRoborockData(data);
          }
        }
        self.updateStatusSensors(duid, data);
        self.publishDeviceErrors();
        return;
      }

      for (const vacuum of self.vacuums) {
        vacuum.notifyDeviceUpdater(id, homeData);
      }

      if (id === "HomeData") {
        // Scenes load asynchronously; sync the Matter scene buttons once
        // they are available (or when they change).
        self.syncMatterScenes();
        // Periodic status sync. getVacuumDeviceStatus serves the device's
        // live status (get_status polls and broadcasts) and falls back to
        // the HomeData snapshot. Mirror it into the Matter vacuums the same
        // way updateDeviceState does for the HAP accessories.
        for (const matterVacuum of self.matterVacuums.values()) {
          matterVacuum.refreshFromDevice();
          // Floor maps and their rooms (multi-map discovery).
          matterVacuum.updateSupportedAreas();
        }
        // Keep the dock-wash switches in line with the cached device state.
        for (const dockWash of self.matterDockWash.values()) {
          dockWash.refreshFromDevice();
        }
        self.updateStatusSensors();
        self.publishDeviceErrors();
      }
    });

    Promise.resolve(
      self.roborockAPI.startService(function () {
        self.log.info("Service started");
        //call the discoverDevices function
        self.discoverDevices();
        self.publishDeviceErrors();
        self.errorBridge.start();
        self.mapService.start();
      })
    ).catch((error) => {
      self.log.error(
        `Failed to start the Roborock service: ${error}. ` +
          "The plugin will stay idle; fix the configuration or connectivity " +
          "issue and restart Homebridge."
      );
      self.log.debug(error);
    });
  }

  /**
   * This function is invoked when Homebridge restores cached accessories from disk at startup.
   * It should be used to set up event handlers for characteristics and update respective values.
   */
  configureAccessory(restoredAccessory: PlatformAccessory) {
    // HAP action accessories must not enter the vacuum's string-context cache.
    const context = restoredAccessory.context;
    if (context?.returnToDock === true && typeof context.duid === "string") {
      this.returnToDockAccessories.set(
        restoredAccessory.UUID,
        restoredAccessory as PlatformAccessory<ReturnToDockContext>
      );
      if (
        this.returnToDockDeviceIds.has(context.duid) &&
        !this.isSkippedDeviceId(context.duid)
      ) {
        // Restore handlers and clear an interrupted pulse even when login
        // fails. Commands then report the API's initialization error honestly.
        this.returnToDockHandlers.set(
          context.duid,
          new RoborockReturnToDockAccessory(
            this.api,
            this.homebridgeLogger,
            restoredAccessory as PlatformAccessory<ReturnToDockContext>,
            this.roborockAPI
          )
        );
      }
      return;
    }
    if (
      typeof context?.statusSensor === "string" &&
      typeof context.duid === "string"
    ) {
      const sensor =
        restoredAccessory as PlatformAccessory<StatusSensorContext>;
      this.statusSensorAccessories.set(sensor.UUID, sensor);
      if (this.isStatusSensorWanted(sensor.context)) {
        this.createStatusSensorHandler(sensor);
      }
      return;
    }
    // Vacuum accessories store the device id (duid) string directly in context.
    const accessory = restoredAccessory as PlatformAccessory<String>;
    this.log.info(`Loading accessory '${accessory.displayName}' from cache.`);

    if (this.isSkippedDeviceId(accessory.context)) {
      this.log.info(
        `Accessory '${accessory.displayName}' (${accessory.context}) is configured ` +
          "to be skipped and will be removed after Homebridge finishes launching."
      );
      this.accessories.push(accessory);
      return;
    }

    // Store restored accessory in the cached accessories list
    // remove duplicates accessories

    try {
      const existingAccessory = this.accessories.find(
        (a) => a.UUID === accessory.UUID
      );
      if (existingAccessory) {
        this.log.info(
          `Accessory '${accessory.displayName}' is a duplicate and will be ` +
            "removed after Homebridge finishes launching."
        );
        this.cachedAccessoriesToRemove.push(accessory);
        return;
      }
    } catch (e) {
      this.log.error("Error loading accessory from cache: " + e);
    }

    this.accessories.push(accessory);
  }

  /**
   * Invoked by Homebridge 2.x when it restores cached Matter accessories from
   * disk at startup. Never called on Homebridge 1.x.
   */
  configureMatterAccessory(accessory: MatterAccessory) {
    this.log.info(
      `Loading Matter accessory '${accessory.displayName}' from cache.`
    );
    this.matterAccessories.set(accessory.UUID, accessory);
  }

  isSupportedDevice(model: string | null): boolean {
    // model must start with "roborock.vacuum."
    return typeof model === "string" && model.startsWith("roborock.vacuum.");
  }

  /**
   * Publish every bridged vacuum's current robot and dock error for the
   * settings page. Cheap when nothing changed (the bridge skips the write).
   */
  private publishDeviceErrors(): void {
    if (!this.roborockAPI.isInited()) {
      return;
    }

    const errorCode = (duid: string, field: string): number =>
      Number(this.roborockAPI.getVacuumDeviceStatus(duid, field)) || 0;
    const devices: DeviceErrorEntry[] = this.roborockAPI
      .getVacuumList()
      .filter((device) => !this.isSkippedDeviceId(device.duid))
      .map((device) => ({
        duid: device.duid,
        name: device.name,
        errorCode: errorCode(device.duid, "error_code"),
        dockErrorCode: errorCode(device.duid, "dock_error_status"),
      }));
    this.errorBridge.publish(devices);
  }

  isSkippedDeviceId(deviceId: unknown): boolean {
    return this.resolveProtocol(deviceId) === "skip";
  }

  /**
   * Remove HAP cached accessories whose device is no longer published over HAP
   * (now skipped, or now published over Matter). Matter fallback devices keep
   * their HAP accessory because resolveProtocol reports them as "hap".
   */
  private reconcileHapCachedAccessories(): void {
    for (const cachedAccessory of [...this.accessories]) {
      const protocol = this.resolveProtocol(cachedAccessory.context);
      if (protocol === "hap") {
        continue;
      }

      this.unregisterCachedAccessory(
        cachedAccessory,
        protocol === "skip"
          ? "because it is configured to be skipped"
          : "because it is now published over Matter"
      );
    }
  }

  /**
   * Remove Matter cached accessories whose device is no longer published over
   * Matter (switched back to HAP, or now skipped).
   */
  private async reconcileMatterCachedAccessories(): Promise<void> {
    if (!this.matterEnabled) {
      return;
    }

    for (const [uuid, cachedAccessory] of [...this.matterAccessories]) {
      const duid = cachedAccessory.context?.duid as string | undefined;
      if (duid && this.resolveProtocol(duid) === "matter") {
        continue;
      }

      await this.unregisterMatterAccessory(
        uuid,
        cachedAccessory,
        "because it is no longer published over Matter"
      );
    }
  }

  private async unregisterMatterAccessory(
    uuid: string,
    accessory: MatterAccessory,
    reason: string
  ): Promise<void> {
    if (!this.api.matter) {
      return;
    }
    this.log.info(
      `Removing Matter accessory '${accessory.displayName}' (${uuid}) ${reason}.`
    );

    try {
      await this.api.matter.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        [accessory]
      );
    } catch (error) {
      this.log.error(
        `Unable to remove Matter accessory '${accessory.displayName}': ${error}`
      );
      this.log.debug(error);
    }

    const duid = accessory.context?.duid as string | undefined;
    if (duid && accessory.context?.dockWash !== undefined) {
      this.matterDockWash.delete(duid);
    } else if (duid && accessory.context?.sceneId === undefined) {
      this.matterVacuums.delete(duid);
    }
    this.matterAccessories.delete(uuid);
  }

  private removeDeferredCachedAccessories(): void {
    for (const cachedAccessory of [...this.cachedAccessoriesToRemove]) {
      this.unregisterCachedAccessory(
        cachedAccessory,
        "because another cached accessory with the same UUID was already restored"
      );
    }
  }

  private unregisterCachedAccessory(
    accessory: PlatformAccessory<String>,
    reason: string
  ): void {
    this.log.info(
      `Removing accessory '${accessory.displayName}' (${accessory.context}) ${reason}.`
    );

    try {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
        accessory,
      ]);
      this.removeTrackedAccessory(accessory);
    } catch (error) {
      this.log.error(
        `Unable to remove accessory '${accessory.displayName}' (${accessory.context}): ${error}`
      );
      this.log.debug(error);
    }
  }

  private removeTrackedAccessory(accessory: PlatformAccessory<String>): void {
    const accessoryIndex = this.accessories.indexOf(accessory);
    if (accessoryIndex !== -1) {
      this.accessories.splice(accessoryIndex, 1);
    }

    const deferredIndex = this.cachedAccessoriesToRemove.indexOf(accessory);
    if (deferredIndex !== -1) {
      this.cachedAccessoriesToRemove.splice(deferredIndex, 1);
    }
  }

  /**
   * Fetches all of the user's devices from Roborock App and sets up handlers.
   *
   * Accessories must only be registered once. Previously created accessories
   * must not be registered again to prevent "duplicate UUID" errors.
   */
  async discoverDevices() {
    this.log.info("Discovering vacuum devices...");

    try {
      const self = this;
      const matterToRegister: MatterAccessory[] = [];

      if (self.roborockAPI.isInited()) {
        self.roborockAPI.getVacuumList().forEach(function (device) {
          var duid = device.duid;
          var name = device.name;
          var model = self.roborockAPI.getProductAttribute(duid, "model");

          const protocol = self.resolveProtocol(duid);

          if (protocol === "skip") {
            self.log.info(
              `Skipping device '${name}' (${duid}) because it is configured to be skipped.`
            );

            return;
          }

          if (!self.isSupportedDevice(model)) {
            self.log.info(`Device '${name}' (${duid}) is not supported.`);

            return;
          }

          self.discoverReturnToDockAccessory(device);
          self.discoverStatusSensors(device);

          if (self.isMatterFallbackDevice(duid)) {
            self.log.warn(
              `Device '${name}' (${duid}) is configured for Matter, but Matter ` +
                "is unavailable; publishing it over HAP instead."
            );
          }

          if (protocol === "matter") {
            self.discoverMatterDevice(device, duid, name, matterToRegister);
            return;
          }

          const uuid = self.api.hap.uuid.generate(device.duid);

          const existingAccessory = self.accessories.find(
            (accessory) => accessory.UUID === uuid
          );

          if (existingAccessory !== undefined) {
            self.log.info(
              `Restoring accessory '${existingAccessory.displayName}' ` +
                `(${uuid}) from cache.`
            );

            // If you need to update the accessory.context then you should run
            // `api.updatePlatformAccessories`. eg.:
            existingAccessory.context = duid;
            self.api.updatePlatformAccessories([existingAccessory]);

            // Create the accessory handler for the restored accessory

            self.createRoborockAccessory(existingAccessory);
          } else {
            // The accessory already exists, so we need to create it

            self.log.info(`Adding accessory '${name}' (${uuid}).`);
            // The accessory does not yet exist, so we need to create it
            const accessory = new self.api.platformAccessory<String>(
              name,
              uuid
            );

            // Store a copy of the device object in the `accessory.context` property,
            // which can be used to store any data about the accessory you may need.
            accessory.context = duid;

            // Create the accessory handler for the newly create accessory
            // this is imported from `platformAccessory.ts`
            self.createRoborockAccessory(accessory);

            // Link the accessory to your platform
            self.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
              accessory,
            ]);
          }
        });
      }

      // Collect the scene buttons only after every Matter device is known,
      // so duplicate-scene-name detection sees the complete scene list
      // regardless of the order devices were discovered in.
      for (const [duid, device] of self.matterDeviceInfo) {
        self.collectMatterSceneAccessories(device, duid, matterToRegister);
        self.collectMatterDockWashAccessory(device, duid, matterToRegister);
      }

      // Register all newly discovered Matter accessories in a single batch.
      if (
        matterToRegister.length > 0 &&
        self.matterEnabled &&
        self.api.matter
      ) {
        self.log.info(
          `Registering ${matterToRegister.length} new Matter accessory(ies)...`
        );
        await self.api.matter.registerPlatformAccessories(
          PLUGIN_NAME,
          PLATFORM_NAME,
          matterToRegister
        );

        for (const vacuum of self.matterVacuums.values()) {
          vacuum.refreshCleanModes();
          vacuum.refreshServiceArea();
          // Status pushed before registration is discarded by the Matter
          // server, so the initial seed must happen here; force so stale
          // attribute state restored from the Matter cache is overwritten.
          vacuum.refreshFromDevice(true);
        }
        for (const dockWash of self.matterDockWash.values()) {
          dockWash.refreshFromDevice(true);
        }
      }

      // At this point, we set up all devices from Roborock App, but we did not unregister
      // cached devices that do not exist on the Roborock App account anymore.
      // Only do this when the Roborock service initialized successfully;
      // otherwise a login/network failure would wipe every cached accessory.
      if (!self.roborockAPI.isInited()) {
        this.log.warn(
          "Skipping cached accessory cleanup because the Roborock service " +
            "did not initialize successfully."
        );
        return;
      }
      this.reconcileReturnToDockAccessories(true);
      this.reconcileStatusSensors(true);
      for (const cachedAccessory of [...this.accessories]) {
        if (cachedAccessory.context) {
          const protocol = this.resolveProtocol(cachedAccessory.context);
          if (protocol !== "hap") {
            this.unregisterCachedAccessory(
              cachedAccessory,
              protocol === "skip"
                ? "because it is configured to be skipped"
                : "because it is now published over Matter"
            );
            continue;
          }

          const vacuum = self.roborockAPI.getVacuumDeviceData(
            `${cachedAccessory.context}`
          );

          if (vacuum === undefined) {
            // This cached devices does not exist on the Roborock App account (anymore).
            this.unregisterCachedAccessory(
              cachedAccessory,
              "because it does not exist on the Roborock account anymore"
            );
          }
        }
      }

      // Remove Matter cached accessories whose device is gone from the account.
      if (self.matterEnabled) {
        for (const [uuid, cachedAccessory] of [...self.matterAccessories]) {
          const duid = cachedAccessory.context?.duid as string | undefined;
          if (
            duid &&
            self.roborockAPI.getVacuumDeviceData(duid) === undefined
          ) {
            await self.unregisterMatterAccessory(
              uuid,
              cachedAccessory,
              "because it does not exist on the Roborock account anymore"
            );
          }
        }
      }
    } catch (error) {
      this.log.error(
        "An error occurred during device discovery. " +
          "Turn on debug mode for more information."
      );
      this.log.debug(error);
    }
  }

  private discoverMatterDevice(
    device: any,
    duid: string,
    name: string,
    toRegister: MatterAccessory[]
  ): void {
    const matter = this.api.matter;
    if (!matter) {
      this.log.warn(
        `Cannot publish '${name}' over Matter because the Matter API is unavailable.`
      );
      return;
    }
    const uuid = matter.uuid.generate(duid);
    const isCached = this.matterAccessories.has(uuid);

    const vacuum = new RoborockVacuumMatterAccessory(
      this.api,
      this.homebridgeLogger,
      this.log,
      device,
      this.roborockAPI
    );
    this.matterVacuums.set(duid, vacuum);
    this.matterDeviceInfo.set(duid, device);

    // Unlike HAP, Homebridge does not rebuild Matter endpoints or command
    // handlers from its cache — the plugin must register every accessory on
    // every launch. The Matter cache only preserves attribute state and the
    // commissioning info, so re-registering never requires re-pairing.
    this.log.info(
      isCached
        ? `Re-registering Matter accessory '${name}' (${uuid}) from cache.`
        : `Adding Matter accessory '${name}' (${uuid}).`
    );
    const accessory = vacuum.toAccessory();
    this.matterAccessories.set(uuid, accessory);
    toRegister.push(accessory);
  }

  /** Whether the device's scenes should be bridged as Matter buttons. */
  private matterSceneButtonsEnabled(duid: string): boolean {
    return (
      this.matterSceneDeviceIds === null || this.matterSceneDeviceIds.has(duid)
    );
  }

  /**
   * Enabled Roborock scenes targeting the device (empty when unknown or
   * when scene buttons are disabled for the device — the collect pass then
   * unregisters any previously cached buttons).
   */
  private getMatterScenes(duid: string): any[] {
    if (!this.matterSceneButtonsEnabled(duid)) {
      return [];
    }
    try {
      const scenes = this.roborockAPI.getScenesForDevice(duid) || [];
      return scenes.filter((scene: any) => scene.enabled !== false);
    } catch (error) {
      this.log.debug(`Failed to read scenes for ${duid}: ${error}`);
      return [];
    }
  }

  /**
   * Scene names that appear on more than one Matter device (or more than
   * once). Buttons for these get the vacuum name appended so they stay
   * distinguishable in the controller app.
   */
  private duplicateMatterSceneNames(): Set<string> {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const duid of this.matterDeviceInfo.keys()) {
      for (const scene of this.getMatterScenes(duid)) {
        const sceneName = String(scene.name || "");
        if (seen.has(sceneName)) {
          duplicates.add(sceneName);
        } else {
          seen.add(sceneName);
        }
      }
    }
    return duplicates;
  }

  /**
   * Create Matter scene buttons (one bridged on/off outlet per enabled
   * Roborock scene that targets the device) and queue the new ones for
   * registration. Bridged accessories carry BridgedDeviceBasicInformation,
   * so controllers show their names — child endpoints of the vacuum's node
   * do not (Apple Home renders them nameless and mislabels the node).
   * Cached buttons whose scene no longer exists are unregistered.
   */
  private collectMatterSceneAccessories(
    device: any,
    duid: string,
    toRegister: MatterAccessory[]
  ): void {
    const matter = this.api.matter;
    if (!matter) {
      return;
    }

    const duplicates = this.duplicateMatterSceneNames();
    const activeUuids = new Set<string>();
    for (const scene of this.getMatterScenes(duid)) {
      const uuid = matter.uuid.generate(`${duid}-scene-${scene.id}`);
      activeUuids.add(uuid);
      if (this.matterSceneUuids.has(uuid)) {
        continue; // Already registered this session.
      }

      const sceneName = String(scene.name || `Scene ${scene.id}`);
      const displayName = duplicates.has(sceneName)
        ? `${sceneName} (${device.name})`
        : sceneName;

      const sceneAccessory = new RoborockSceneMatterAccessory(
        this.api,
        this.homebridgeLogger,
        device,
        scene,
        displayName,
        this.roborockAPI
      ).toAccessory();

      this.log.info(
        `Adding Matter scene button '${displayName}' (${uuid}) ` +
          `for '${device.name}'.`
      );
      this.matterSceneUuids.add(uuid);
      this.matterAccessories.set(uuid, sceneAccessory);
      toRegister.push(sceneAccessory);
    }

    for (const [uuid, cached] of [...this.matterAccessories]) {
      const context = cached.context || {};
      if (
        context.duid === duid &&
        context.sceneId !== undefined &&
        !activeUuids.has(uuid)
      ) {
        this.matterSceneUuids.delete(uuid);
        this.unregisterMatterAccessory(
          uuid,
          cached,
          "because its scene no longer exists"
        ).catch((error) => {
          this.log.debug(`Failed to remove stale scene button: ${error}`);
        });
      }
    }
  }

  /**
   * Create the dock mop-wash switch for a Matter-published vacuum whose dock
   * can wash the mop, and queue it for registration. The switch name comes
   * from the bundled translation catalog (localized by the `language`
   * option); the UUID only depends on the duid, so a language change only
   * renames the switch and never requires re-pairing. A cached switch whose
   * device turns out not to support washing is unregistered.
   */
  private collectMatterDockWashAccessory(
    device: any,
    duid: string,
    toRegister: MatterAccessory[]
  ): void {
    const matter = this.api.matter;
    if (!matter) {
      return;
    }

    const uuid = matter.uuid.generate(`${duid}-dock-wash`);
    const supported = !!this.roborockAPI.isDockWashSupported?.(duid);

    if (!supported) {
      const cached = this.matterAccessories.get(uuid);
      if (cached) {
        this.unregisterMatterAccessory(
          uuid,
          cached,
          "because the device's dock cannot wash the mop"
        ).catch((error) => {
          this.log.debug(`Failed to remove stale dock wash switch: ${error}`);
        });
      }
      return;
    }

    if (this.matterDockWash.has(duid)) {
      return; // Already created this session.
    }

    const baseName = String(
      this.roborockAPI.getTranslation?.("app_start_wash") || "Mop Washing"
    );
    // The localized label is the same for every vacuum; append the vacuum
    // name when more than one washing-capable dock is bridged.
    const washCapableCount = [...this.matterDeviceInfo.keys()].filter((id) =>
      this.roborockAPI.isDockWashSupported?.(id)
    ).length;
    const displayName =
      washCapableCount > 1 ? `${baseName} (${device.name})` : baseName;

    const dockWash = new RoborockDockWashMatterAccessory(
      this.api,
      this.homebridgeLogger,
      device,
      displayName,
      this.roborockAPI
    );

    this.log.info(
      `Adding Matter dock wash switch '${displayName}' (${uuid}) ` +
        `for '${device.name}'.`
    );
    this.matterDockWash.set(duid, dockWash);
    const accessory = dockWash.toAccessory();
    this.matterAccessories.set(uuid, accessory);
    toRegister.push(accessory);
  }

  private discoverReturnToDockAccessory(device: any): void {
    const duid = device.duid;
    if (!this.returnToDockDeviceIds.has(duid)) {
      return;
    }
    const uuid = this.api.hap.uuid.generate(`roborock-return-to-dock:${duid}`);
    const cached = this.returnToDockAccessories.get(uuid);
    // A switch restored from cache got its handler before login, when the
    // robot's model was not known yet.
    const restored = this.returnToDockHandlers.get(duid);
    if (restored) {
      restored.updateModel();
      if (cached) {
        this.api.updatePlatformAccessories([cached]);
      }
      return;
    }
    const label =
      this.roborockAPI.getTranslation?.("app_charge") || "Return to dock";
    const accessory =
      cached ||
      new this.api.platformAccessory<ReturnToDockContext>(
        `${device.name || duid} ${label}`,
        uuid
      );
    accessory.context = { duid, returnToDock: true };
    const handler = new RoborockReturnToDockAccessory(
      this.api,
      this.homebridgeLogger,
      accessory,
      this.roborockAPI
    );
    handler.updateModel();
    this.returnToDockAccessories.set(uuid, accessory);
    this.returnToDockHandlers.set(duid, handler);
    if (cached) {
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.log.info(
        `Adding HomeKit return-to-dock switch '${accessory.displayName}' (${uuid}).`
      );
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
        accessory,
      ]);
    }
  }

  private reconcileReturnToDockAccessories(removeMissing = false): void {
    for (const [uuid, accessory] of this.returnToDockAccessories) {
      const duid = accessory.context.duid;
      const disabled =
        !this.returnToDockDeviceIds.has(duid) || this.isSkippedDeviceId(duid);
      const missing =
        removeMissing &&
        this.roborockAPI.getVacuumDeviceData(duid) === undefined;
      if (!disabled && !missing) {
        continue;
      }
      try {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.returnToDockHandlers.get(duid)?.dispose();
        this.returnToDockHandlers.delete(duid);
        this.returnToDockAccessories.delete(uuid);
      } catch (error) {
        this.log.error(
          `Unable to remove return-to-dock switch '${accessory.displayName}': ${error}`
        );
      }
    }
  }

  private isStatusSensorWanted(context: StatusSensorContext): boolean {
    return (
      this.statusSensorDeviceIds.has(context.duid) &&
      !this.isSkippedDeviceId(context.duid) &&
      STATUS_SENSOR_KINDS.includes(context.statusSensor)
    );
  }

  private createStatusSensorHandler(
    accessory: PlatformAccessory<StatusSensorContext>
  ): RoborockStatusSensorAccessory {
    const handler = new RoborockStatusSensorAccessory(
      this.api,
      this.homebridgeLogger,
      accessory,
      this.roborockAPI
    );
    this.statusSensorHandlers.set(accessory.UUID, handler);
    return handler;
  }

  /**
   * Add the opted-in contact sensors of a vacuum to the existing HAP bridge,
   * whichever protocol the vacuum itself uses, and show its current status.
   */
  private discoverStatusSensors(device: any): void {
    const duid: string = device.duid;
    if (!this.statusSensorDeviceIds.has(duid)) {
      return;
    }
    const names: Record<StatusSensorKind, string> = {
      cleaning: this.roborockAPI.getTranslation("sensor_cleaning"),
      error: this.roborockAPI.getTranslation("sensor_error"),
    };
    for (const kind of STATUS_SENSOR_KINDS) {
      const uuid = this.api.hap.uuid.generate(
        `roborock-status-sensor:${kind}:${duid}`
      );
      const cached = this.statusSensorAccessories.get(uuid);
      const accessory =
        cached ||
        new this.api.platformAccessory<StatusSensorContext>(
          `${device.name || duid} ${names[kind]}`,
          uuid
        );
      accessory.context = { duid, statusSensor: kind };
      const handler =
        this.statusSensorHandlers.get(uuid) ||
        this.createStatusSensorHandler(accessory);
      handler.updateModel();
      handler.updateFromRoborockData();
      this.statusSensorAccessories.set(uuid, accessory);
      if (cached) {
        this.api.updatePlatformAccessories([accessory]);
      } else {
        this.log.info(
          `Adding HomeKit status sensor '${accessory.displayName}' (${uuid}).`
        );
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
      }
    }
  }

  /** Pass a vacuum's status on to its sensors (all vacuums without a duid). */
  private updateStatusSensors(
    duid?: string,
    data?: Record<string, unknown>
  ): void {
    for (const [uuid, handler] of this.statusSensorHandlers) {
      const owner = this.statusSensorAccessories.get(uuid)?.context.duid;
      if (duid === undefined || owner === duid) {
        handler.updateFromRoborockData(data);
      }
    }
  }

  private reconcileStatusSensors(removeMissing = false): void {
    for (const [uuid, accessory] of this.statusSensorAccessories) {
      const missing =
        removeMissing &&
        this.roborockAPI.getVacuumDeviceData(accessory.context.duid) ===
          undefined;
      if (this.isStatusSensorWanted(accessory.context) && !missing) {
        continue;
      }
      try {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.statusSensorHandlers.delete(uuid);
        this.statusSensorAccessories.delete(uuid);
      } catch (error) {
        this.log.error(
          `Unable to remove status sensor '${accessory.displayName}': ${error}`
        );
      }
    }
  }

  /**
   * Register scene buttons that become known after startup — the Roborock
   * scene list loads asynchronously, so the first HomeData notification is
   * often the earliest moment scenes exist.
   */
  private syncMatterScenes(): void {
    if (
      !this.matterEnabled ||
      !this.api.matter ||
      this.matterSceneSyncInProgress ||
      this.matterDeviceInfo.size === 0
    ) {
      return;
    }

    this.matterSceneSyncInProgress = true;
    const toRegister: MatterAccessory[] = [];
    for (const [duid, device] of this.matterDeviceInfo) {
      this.collectMatterSceneAccessories(device, duid, toRegister);
    }

    if (toRegister.length === 0) {
      this.matterSceneSyncInProgress = false;
      return;
    }

    this.api.matter
      .registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRegister)
      .catch((error) => {
        this.log.warn(`Failed to register Matter scene buttons: ${error}`);
      })
      .finally(() => {
        this.matterSceneSyncInProgress = false;
      });
  }

  createRoborockAccessory(accessory: PlatformAccessory<String>) {
    this.vacuums.push(new RoborockVacuumAccessory(this, accessory));
  }

  /**
   * Write the accessory cache to disk now. Homebridge otherwise saves it only
   * when accessories are registered, updated or removed, and on a clean
   * shutdown.
   */
  saveAccessory(accessory: PlatformAccessory<String>) {
    this.api.updatePlatformAccessories([accessory]);
  }
}
