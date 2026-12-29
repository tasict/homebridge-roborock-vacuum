"use strict";

const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const roborockAuth = require("./lib/roborockAuth");
const roborockHome = require("./lib/roborockHome");

const rrLocalConnector = require("./lib/localConnector").localConnector;
const roborock_mqtt_connector =
  require("./lib/roborock_mqtt_connector").roborock_mqtt_connector;
const rrMessage = require("./lib/message").message;
const vacuum_class = require("./lib/vacuum").vacuum;
const deviceFeatures = require("./lib/deviceFeatures").deviceFeatures;
const messageQueueHandler =
  require("./lib/messageQueueHandler").messageQueueHandler;
const { sceneRunner, DOCKED_STATES } = require("./lib/sceneRunner");
const b01Q10 = require("./lib/b01Q10");
const { forLog } = require("./lib/redact");
const mqtt = require("mqtt");

// Schema ids of the status fields in spontaneous status broadcasts
// (python-roborock RoborockDataProtocol). src/platform.ts translates the
// same ids for the accessories.
const DPS_STATUS_FIELDS = {
  120: "error_code",
  121: "state",
  122: "battery",
  123: "fan_power",
  124: "water_box_mode",
  133: "charge_status",
};

// Dock types whose station cannot wash the mop: 0 = plain charging dock,
// 1 and 5 = auto-empty only. Every other dock code (2, 3, 6-40 and future
// generations) washes the mop, so the gate is membership in this small
// exception set rather than an ever-growing wash-capable list
// (see deviceFeatures.processDockType).
const NON_MOP_WASHING_DOCK_TYPES = [0, 1, 5];

// Rated consumable life in hours, as the Roborock app uses it. Remaining life
// is computed from get_consumable work times; a consumable without a rated
// life here keeps the HomeData snapshot. A model with other values gets its
// own entry.
const CONSUMABLE_LIFE_HOURS = {
  default: { main_brush: 300, side_brush: 200, filter: 150 },
};

// get_status interval while a robot is cleaning, returning or docking, or
// while the cloud push channel is down.
const ACTIVE_STATUS_INTERVAL = 15 * 1000;

// A robot that is still busy with a stop refuses to go to its dock for a
// moment. Waits before asking again; the total stays well under the 9 seconds
// after which HomeKit gives up on a write.
const DOCK_RETRY_DELAYS = [1500, 2500];
// Longest wait for the status in between; without it the command is repeated.
const DOCK_STATUS_WAIT = 1000;

// Returning, docking, charging, charged: a refused dock command needs no
// repeat.
const DOCKED_OR_DOCKING_STATES = [6, 8, 15, 100];
// Emptying the bin, washing the mop or going to: the same, unless the robot
// goes on with an unfinished clean afterwards.
const DOCK_WORK_STATES = [22, 23, 25, 26];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Bundled i18n catalogs, loaded statically so translation lookup never
// hands a computed path to the module loader.
const TRANSLATIONS = {
  de: require("./i18n/de/translations.json"),
  en: require("./i18n/en/translations.json"),
  es: require("./i18n/es/translations.json"),
  fr: require("./i18n/fr/translations.json"),
  it: require("./i18n/it/translations.json"),
  nl: require("./i18n/nl/translations.json"),
  pl: require("./i18n/pl/translations.json"),
  pt: require("./i18n/pt/translations.json"),
  ru: require("./i18n/ru/translations.json"),
  uk: require("./i18n/uk/translations.json"),
  "zh-cn": require("./i18n/zh-cn/translations.json"),
  "zh-tw": require("./i18n/zh-tw/translations.json"),
};

// Only languages with a bundled i18n catalog are accepted; anything else
// falls back to English.
function sanitizeLanguage(language) {
  if (
    typeof language === "string" &&
    Object.prototype.hasOwnProperty.call(TRANSLATIONS, language)
  ) {
    return language;
  }
  return "en";
}

class Roborock {
  constructor(options) {
    this.bInited = false;

    this.config = options;

    this.updateInterval = options.updateInterval || 180;
    this.log = options.log || console;
    this.language = sanitizeLanguage(options.language);

    this.localKeys = null;
    this.localL01Nonces = new Map();
    // Local protocol version found by probing the device (duid -> version).
    // Some firmwares (e.g. S8 MaxV Ultra / a97 02.39.x) report pv "1.0" in
    // HomeData but only answer L01 on the local TCP port.
    this.localVersions = new Map();
    this.roomIDs = {};
    // current-room -> MQTT (opt-in telemetry): per-duid segment_id -> room name
    // cache, a lazily-opened local publisher client, and the last-published
    // dedupe key per duid. All inert unless config.currentRoomMqtt.enabled.
    this.segmentRoomNames = {};
    // Multi-floor maps: per-duid { maps: [{ mapFlag, name }], rooms:
    // { [mapFlag]: { [segmentId]: name } } }, persisted so the map-cycling
    // discovery (see discoverMultiMapRooms) runs once, not on every boot.
    this.multiMapData = {};
    this._mapDiscoveryRunning = new Set();
    this.localMqttClient = null;
    this._lastRoomPublishKey = {};
    this.vacuums = {};
    this.initializedVacuumDuids = new Set();
    this.socket = null;

    this.states = {};

    // Parsed-once cache of the HomeData JSON string. Every hot path
    // (getRobotVersion, onlineChecker, device lookups) reads this instead of
    // re-JSON.parsing the whole document per call. Invalidated on write.
    this.homedataCache = null;

    this.idCounter = 0;
    this.nonce = crypto.randomBytes(16);

    this.localConnector = new rrLocalConnector(this);
    this.rr_mqtt_connector = new roborock_mqtt_connector(this);
    this.message = new rrMessage(this);

    this.messageQueueHandler = new messageQueueHandler(this);
    this.sceneRunner = new sceneRunner(this);

    this.pendingRequests = new Map();

    // Throttle repeated transient errors (timeouts/retries) so the log
    // is not flooded when a device keeps failing the same request.
    this.transientErrorLog = new Map();
    this.transientErrorLogInterval = 10 * 60 * 1000; // 10 min

    // Response-driven polling: a device that never answers a given method is
    // treated as not supporting it, so optional polls back off instead of
    // timing out every cycle. Keyed by `${duid}:${method}`.
    this.methodTimeoutStreak = new Map();
    this.methodPollBackoff = new Map();
    this.methodBackoffThreshold = 3; // consecutive timeouts before backing off
    this.methodBackoffInterval = 30 * 60 * 1000; // 30 min before a retry

    // Some newer models (e.g. the Qrevo / roborock.vacuum.a185) keep the local TCP
    // connection open but never answer, so every local request times out. Track
    // consecutive local timeouts per device and, once over the threshold, prefer the
    // cloud path for a cooldown window (retrying local afterwards). Keyed by duid.
    this.localTimeoutStreak = new Map();
    this.localCloudPreference = new Map();
    this.localFailoverThreshold = 3; // consecutive local timeouts before preferring cloud
    this.localFailoverInterval = 5 * 60 * 1000; // 5 min preferring cloud before retrying local

    // The cloud MQTT session can stay connected while delivering nothing
    // (python-roborock's HealthManager restarts it for the same reason).
    // Consecutive cloud request timeouts with no MQTT traffic at all in
    // between restart the session; see recordCloudTimeout for what does not
    // count. Restarts back off exponentially until traffic resumes.
    this.cloudTimeoutStreak = 0;
    this.cloudRestartThreshold = 3; // silent cloud timeouts before a restart
    this.cloudRestartBaseCooldown = 30 * 60 * 1000; // 30 min after the first restart
    this.cloudRestartMaxCooldown = 6 * 60 * 60 * 1000; // backoff cap
    this.cloudRestartCount = 0; // restarts since MQTT traffic was last seen
    this.lastCloudRestart = null;

    // Live status reported by the device itself (get_status polls and status
    // broadcasts), keyed by duid, then by get_status field name:
    // { value, at }. getVacuumDeviceStatus prefers it over the HomeData
    // deviceStatus snapshot while fresh — see getLiveStatus.
    this.liveStatus = new Map();

    // Q10 robots (see lib/b01Q10.js): the data points each one has pushed,
    // accumulated, since a push often carries only one or two of them; when
    // each one last sent anything; and the log notices already given once.
    this.q10Dps = new Map();
    this.q10LastMessageAt = new Map();
    this.q10Notices = new Set();
    // The latest map and cleaning-path packets each Q10 pushed, for the
    // settings page's map view: { map, calibratedMap, trace, mapAt, traceAt }.
    // calibratedMap is the latest map packet whose header placed the map
    // (keepalive packets do not), so a path can still be drawn after one.
    this.q10MapPackets = new Map();

    this.localDevices = {};
    this.remoteDevices = new Set();

    this.scenesData = null; // Store scenes data locally

    // Resolved Roborock home id. May start null on a cloud-failed (local-only)
    // startup; updateHomeData learns it once the cloud is reachable.
    this.homeId = null;

    // duid -> count of commands that decide what the robot does next; a dock
    // command that is being repeated gives way to a newer one.
    this.commandTurns = new Map();

    this.name = "roborock";
    this.deviceNotify = null;
    this.baseURL = options.baseURL || "usiot.roborock.com";
    // Region discovered from the account email when no baseURL is
    // configured; carries the account's real country/countryCode for 2FA.
    this.accountRegion = null;

    this.userData = options.userData || null;
    this.authState = {
      twoFactorRequired: false,
      statusMessage: "",
    };
    this.pendingAuth = null;
    this.persistBasePath = null;
  }

  isInited() {
    return this.bInited;
  }

  setInterval(callback, interval, ...args) {
    return setInterval(() => callback(...args), interval);
  }

  clearInterval(interval) {
    clearInterval(interval);
  }

  setTimeout(callback, timeout, ...args) {
    return setTimeout(() => callback(...args), timeout);
  }

  clearTimeout(timeout) {
    clearTimeout(timeout);
  }

  // State ids that are mirrored to disk so they survive a restart: the cloud
  // session/client id, and the home data (device list + local keys), its
  // home id, the devices' last LAN addresses and the scene list, which let
  // the plugin start over the LAN when the cloud is down.
  isPersistedStateId(id) {
    return (
      id == "UserData" ||
      id == "clientID" ||
      id == "HomeData" ||
      id == "HomeId" ||
      id == "LocalDevices" ||
      id == "Scenes"
    );
  }

  getStateAsync(id) {
    try {
      if (this.isPersistedStateId(id)) {
        const persistPath = this.getPersistPath(id);
        if (fs.existsSync(persistPath)) {
          return JSON.parse(fs.readFileSync(persistPath, "utf8"));
        }

        const legacyPath = this.getLegacyPersistPath(id);
        if (legacyPath && fs.existsSync(legacyPath)) {
          const legacyState = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
          this.tryMigrateLegacyStateFile(
            id,
            legacyState,
            legacyPath,
            persistPath
          );
          return legacyState;
        }

        // Fall back to the in-memory copy when nothing is on disk yet.
        return this.states[id] !== undefined ? this.states[id] : null;
      }

      return this.states[id];
    } catch (error) {
      if (error && error.code == "ENOENT") {
        return null;
      }
      this.log.error(`getStateAsync: ${error}`);
    }

    return null;
  }

  async setStateAsync(id, state) {
    try {
      if (this.isPersistedStateId(id)) {
        const persistPath = this.getPersistPath(id);
        fs.mkdirSync(path.dirname(persistPath), { recursive: true });
        // 0600: UserData holds the cloud token/rriot secrets and HomeData
        // holds per-device localKey secrets.
        fs.writeFileSync(persistPath, JSON.stringify(state, null, 2), {
          encoding: "utf8",
          mode: 0o600,
        });
      }

      this.states[id] = state;

      if (id == "HomeData") {
        this.homedataCache = null; // re-parsed lazily on next read
      }

      // Transport messages (CloudMessage/LocalMessage) notify directly from
      // the connectors so the device id can be passed along; only the
      // account-wide HomeData refresh notifies from here.
      if (this.deviceNotify && id == "HomeData") {
        this.deviceNotify(id, state);
      }
    } catch (error) {
      if (this.isPersistedStateId(id) && error && error.code == "EACCES") {
        try {
          const fallbackPath = path.join(
            this.forceTemporaryPersistPath(),
            `roborock.${id}`
          );
          fs.writeFileSync(fallbackPath, JSON.stringify(state, null, 2), {
            encoding: "utf8",
            mode: 0o600,
          });
          this.states[id] = state;
          this.log.warn(
            `Write access denied for persistent state. Saved '${id}' in temporary path '${fallbackPath}'.`
          );
          return;
        } catch (fallbackError) {
          this.log.error(`setStateAsync fallback failed: ${fallbackError}`);
        }
      }
      this.log.error(`setStateAsync: ${error}`);
    }
  }

  async deleteStateAsync(id) {
    try {
      // Only the session files are removed from disk. HomeData, HomeId and
      // LocalDevices are the offline cache and deliberately survive a failed
      // login; loadCachedHomeData rejects a cache from another account.
      if (id == "UserData" || id == "clientID") {
        const persistPath = this.getPersistPath(id);
        if (fs.existsSync(persistPath)) {
          fs.unlinkSync(persistPath);
        }

        const legacyPath = this.getLegacyPersistPath(id);
        if (
          legacyPath &&
          legacyPath !== persistPath &&
          fs.existsSync(legacyPath)
        ) {
          fs.unlinkSync(legacyPath);
        }
      }

      delete this.states[id];
    } catch (error) {
      this.log.error(`deleteStateAsync: ${error}`);
    }
  }

  // Parsed HomeData object (or null). Parses the stored JSON string at most
  // once per update instead of on every access.
  getParsedHomeData() {
    if (this.homedataCache) {
      return this.homedataCache;
    }

    const homedata = this.states["HomeData"];
    if (homedata && typeof homedata.val == "string") {
      try {
        this.homedataCache = JSON.parse(homedata.val);
      } catch (error) {
        this.log.error(`Failed to parse HomeData: ${error.message}`);
        this.homedataCache = null;
      }
    }

    return this.homedataCache;
  }

  // All devices from HomeData (owned + received/shared), never null.
  getAllHomeDevices() {
    const homedata = this.getParsedHomeData();
    if (!homedata) {
      return [];
    }

    return (homedata.devices || []).concat(homedata.receivedDevices || []);
  }

  getPersistPath(id) {
    const basePath = this.resolvePersistBasePath();
    return path.join(basePath, `roborock.${id}`);
  }

  resolvePersistBasePath() {
    if (this.persistBasePath) {
      return this.persistBasePath;
    }

    const candidates = [];
    if (this.config.storagePath) {
      candidates.push(this.config.storagePath);
    }
    candidates.push(path.resolve(__dirname, "./data"));
    candidates.push(path.join(os.tmpdir(), "homebridge-roborock-vacuum"));

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }

      try {
        const resolved = path.resolve(candidate);
        fs.mkdirSync(resolved, { recursive: true });
        fs.accessSync(resolved, fs.constants.W_OK);
        this.persistBasePath = resolved;
        return this.persistBasePath;
      } catch (error) {
        this.log.debug(
          `Persist path candidate '${candidate}' is not writable: ${error.message}`
        );
      }
    }

    return this.forceTemporaryPersistPath();
  }

  forceTemporaryPersistPath() {
    const emergencyPath = path.join(os.tmpdir(), "homebridge-roborock-vacuum");
    fs.mkdirSync(emergencyPath, { recursive: true });
    this.persistBasePath = emergencyPath;
    this.log.warn(`Using emergency temporary persist path '${emergencyPath}'.`);
    return this.persistBasePath;
  }

  getLegacyPersistPath(id) {
    if (this.config.storagePath) {
      return path.join(this.config.storagePath, `roborock.${id}`);
    }

    return path.resolve(__dirname, `./data/${id}`);
  }

  tryMigrateLegacyStateFile(id, state, legacyPath, persistPath) {
    if (!state || !legacyPath || !persistPath || legacyPath === persistPath) {
      return;
    }

    try {
      fs.mkdirSync(path.dirname(persistPath), { recursive: true });
      fs.writeFileSync(persistPath, JSON.stringify(state, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      this.log.info(
        `Migrated legacy '${id}' state file from '${legacyPath}' to '${persistPath}'.`
      );
    } catch (error) {
      this.log.debug(
        `Failed to migrate legacy '${id}' state file: ${error.message}`
      );
    }
  }

  parseSkipDevices(value) {
    if (!value) {
      return [];
    }
    if (Array.isArray(value)) {
      return value.map((entry) => `${entry}`.trim()).filter((entry) => entry);
    }
    if (typeof value === "string") {
      return value
        .split(/[\n,]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry);
    }
    return [];
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async startService(callback) {
    this.log.info(
      `Starting adapter. This might take a few minutes depending on your setup. Please wait.`
    );
    this.translations = TRANSLATIONS[this.language] || TRANSLATIONS.en;

    // create new clientID if it doesn't exist yet
    let clientID = "";
    try {
      const storedClientID = await this.getStateAsync("clientID");
      if (storedClientID) {
        clientID = storedClientID.val?.toString() ?? "";
      } else {
        clientID = crypto.randomUUID();
        await this.setStateAsync("clientID", { val: clientID, ack: true });
      }
    } catch (error) {
      this.log.error(
        `Error while retrieving or setting clientID: ${error.message}`
      );
    }

    if (!this.config.username) {
      this.log.error("Email is missing!");
      return;
    }
    if (!this.config.password && !this.isValidUserData(this.userData)) {
      this.log.error("Password or valid token is missing!");
      return;
    }

    this.instance = clientID;

    // Region auto-detection: without a configured baseURL, ask the cloud
    // which regional endpoint serves this account. An explicit baseURL in
    // the config always wins; on failure the previous default (US) is kept
    // so behavior never regresses.
    if (!this.config.baseURL) {
      const discovered = await roborockAuth.discoverAccountRegion(
        this.config.username,
        this.log
      );
      if (discovered) {
        this.accountRegion = discovered;
        this.baseURL = discovered.baseURL;
        this.log.info(`Roborock region auto-detected: ${discovered.baseURL}`);
      } else {
        this.log.warn(
          `Could not auto-detect the Roborock region for this account; using ${this.baseURL}. ` +
            `Set baseURL in the plugin config to pin a region.`
        );
      }
    }

    // Initialize the login API (which is needed to get access to the real API).
    this.loginApi = roborockAuth.createLoginApi({
      baseURL: this.baseURL,
      username: this.config.username,
      clientID,
      language: this.language,
    });
    await this.setStateAsync("info.connection", { val: true, ack: true });
    // api/v1/getUrlByEmail(email = ...)

    const userdata = await this.getUserData(this.loginApi);
    if (userdata) {
      this.setupCloudApi(userdata);
    } else {
      // No session (cloud unreachable, or 2FA pending): local control only
      // needs the cached local keys and IPs, so try the local-only start.
      // updateHomeData logs in again once the cloud answers.
      this.log.error(
        "Login failed or requires 2FA. Please complete authentication in the " +
          "Config UI. Trying to start in local-only mode from the cached " +
          "device list."
      );
      await this.setStateAsync("info.connection", { val: false, ack: true });
    }

    // Fetch home data (device list + local keys). The cloud is tried first; on
    // failure we fall back to the last cached copy so the plugin can still
    // control the vacuums over the LAN while the cloud is unreachable.
    let homeId = null;
    let homedataResult = null;
    let fromCache = false;

    if (userdata) {
      try {
        const fetched = await this.fetchHomeDataFromCloud();
        homeId = fetched.homeId;
        homedataResult = fetched.homedataResult;

        await this.setStateAsync(
          "HomeData",
          this.homeDataState(homedataResult)
        );
        if (homeId != null) {
          await this.setStateAsync("HomeId", { val: homeId, ack: true });
        }
      } catch (error) {
        this.log.error(
          "Failed to fetch home data from the Roborock cloud: " +
            (error && error.message ? error.message : error)
        );
      }
    }

    if (!homedataResult) {
      const cached = this.loadCachedHomeData();
      if (!cached) {
        this.log.error(
          "No cached device data is available, so the plugin cannot start " +
            "offline. It needs at least one successful online startup to cache " +
            "the device list and local keys. Staying idle until the Roborock " +
            "cloud is reachable."
        );
        await this.setStateAsync("info.connection", { val: false, ack: true });
        if (callback) {
          callback();
        }
        return;
      }

      homedataResult = cached.homedataResult;
      homeId = cached.homeId;
      fromCache = true;
      // The startup error above already said why; keep the periodic refresh
      // quiet until the cloud answers again.
      this.cloudUnreachable = true;

      // Publish the cached copy as the live home data. Everything
      // downstream - the device list, the protocol version used to frame
      // local messages, and every status read - goes through
      // getParsedHomeData, which reads this.states. Without this the plugin
      // would look like it owns no devices and would unregister every
      // cached accessory.
      await this.setStateAsync("HomeData", this.homeDataState(homedataResult));

      this.log.warn(
        "Roborock cloud is unreachable - starting in LOCAL-ONLY mode using " +
          "the last cached device and scene lists. Commands and scenes run " +
          "over the LAN; cloud features (push updates, scene list changes) " +
          "resume automatically once the cloud is reachable again."
      );
    }

    try {
      await this.initializeFromHomeData(
        userdata,
        homedataResult,
        homeId,
        fromCache
      );
    } catch (error) {
      this.log.error(
        "Failed to initialize devices from home data: " +
          (error && error.stack ? error.stack : error)
      );
    }

    if (callback) {
      callback();
    }
  }

  // Authorize the login API with the session token and build the Hawk-signed
  // device API. Runs at startup and again from updateHomeData when a
  // session-less (local-only) start logs in once the cloud is back.
  setupCloudApi(userdata) {
    this.userData = userdata;
    this.loginApi.defaults.headers.common["Authorization"] = userdata.token;

    this.api = roborockHome.createSignedApi(userdata.rriot);
  }

  // Start (or restart) the cloud MQTT client for a session. Any previous
  // client is closed first so a re-login never leaves a second one
  // reconnecting in the background.
  async initCloudMqtt(userdata) {
    this.rr_mqtt_connector.disconnectClient();
    await this.rr_mqtt_connector.initUser(userdata);
    await this.rr_mqtt_connector.initMQTT_Subscribe();
    await this.rr_mqtt_connector.initMQTT_Message();
  }

  // Log in again after a session-less (local-only) start. Only network-level
  // login failures are retried; a rejected login or a pending 2FA is left for
  // the user. Returns true once the signed API and MQTT client are up.
  async reconnectCloud() {
    if (this.loginRetryable === false || !this.config.password) {
      return false;
    }

    try {
      const userdata = await this.getUserData(this.loginApi);
      if (!userdata) {
        return false;
      }

      this.setupCloudApi(userdata);
      await this.initCloudMqtt(userdata);
      this.log.info("Logged in to the Roborock cloud again.");
      return true;
    } catch (error) {
      this.log.debug(`Cloud re-login failed: ${error && error.message}`);
      return false;
    }
  }

  // Cloud failures repeat every refresh interval during an outage: log the
  // first at error level, the rest at debug, and announce the recovery once.
  logCloudFailure(message) {
    if (this.cloudUnreachable) {
      this.log.debug(message);
      return;
    }

    this.cloudUnreachable = true;
    this.log.error(
      `${message} Further failures are logged at debug level until the cloud answers again.`
    );
  }

  noteCloudReachable() {
    if (this.cloudUnreachable) {
      this.cloudUnreachable = false;
      this.log.info(
        "Roborock cloud is reachable again; resuming cloud features."
      );
    }
  }

  // True when the login API explicitly rejected the session. A degraded cloud
  // can answer 200 with an empty or non-JSON body; that is not a rejection,
  // and wiping the session on it would force a password login (possibly with
  // 2FA) on the next start.
  isSessionRejection(body) {
    return !!(body && typeof body.code === "number" && body.code !== 200);
  }

  // Ask the login API whether the current session is still accepted. Returns
  // true only on an explicit rejection; an unreachable cloud cannot tell.
  async isSessionRejected() {
    try {
      const homeDetail = await this.loginApi.get("api/v1/getHomeDetail");
      return this.isSessionRejection(homeDetail && homeDetail.data);
    } catch (error) {
      return false;
    }
  }

  // Fetch the account's home data from the cloud. Throws on any failure
  // (network, timeout, or an unusable response) so the caller can fall back to
  // the cached copy. Only an explicit rejection clears the cached session so
  // the next startup re-logs in.
  async fetchHomeDataFromCloud() {
    const homeDetail = await this.loginApi.get("api/v1/getHomeDetail");
    const body = homeDetail && homeDetail.data;
    if (!(body && body.data)) {
      if (this.isSessionRejection(body)) {
        this.log.warn(
          `The stored Roborock session was rejected (code ${body.code}: ${body.msg || "no message"}). ` +
            "Clearing it so the next startup re-authenticates."
        );
        this.userData = null;
        await this.deleteStateAsync("UserData");
        throw new Error(
          `getHomeDetail rejected the session (code ${body.code})`
        );
      }
      throw new Error("getHomeDetail returned no usable data");
    }

    const homeId = body.data.rrHomeId;

    if (!this.api) {
      throw new Error("Signed cloud API is not initialized");
    }

    const homedata = await this.api.get(`v2/user/homes/${homeId}`);
    const homedataResult = homedata && homedata.data && homedata.data.result;
    if (!homedataResult) {
      throw new Error("home data response was empty");
    }

    return { homeId, homedataResult };
  }

  // HomeData state as stored: tagged with the account it belongs to, so a
  // cache left behind by a previous account is never used for a local-only
  // start.
  homeDataState(homedataResult) {
    return {
      val: JSON.stringify(homedataResult),
      ack: true,
      account: this.config.username,
    };
  }

  // Load the last home data cached on disk (written on every successful cloud
  // fetch). Returns { homeId, homedataResult } or null when nothing is cached.
  loadCachedHomeData() {
    try {
      const cached = this.getStateAsync("HomeData");
      const raw = cached && typeof cached.val === "string" ? cached.val : null;
      if (!raw) {
        return null;
      }

      if (cached.account && cached.account !== this.config.username) {
        this.log.warn(
          `Ignoring cached device data: it belongs to ${cached.account}, not ${this.config.username}.`
        );
        return null;
      }

      const homedataResult = JSON.parse(raw);
      if (!homedataResult) {
        return null;
      }

      const cachedHomeId = this.getStateAsync("HomeId");
      const homeId =
        cachedHomeId && cachedHomeId.val != null ? cachedHomeId.val : null;

      return { homeId, homedataResult };
    } catch (error) {
      this.log.debug(
        `Failed to read cached home data: ${error && error.message}`
      );
      return null;
    }
  }

  // Last known LAN address per device, so a local-only start can dial the
  // vacuums even when UDP discovery finds nothing (other VLAN, port 58866
  // taken by another integration) and get_network_info needs the cloud.
  loadCachedLocalDevices() {
    const cached = this.getStateAsync("LocalDevices");
    return cached && cached.val && typeof cached.val === "object"
      ? cached.val
      : {};
  }

  // The scene list cached by getScenes, or null when none is cached for this
  // account.
  loadCachedScenes() {
    const cached = this.getStateAsync("Scenes");
    if (!cached || cached.account !== this.config.username) {
      return null;
    }
    return cached.val && Array.isArray(cached.val.result) ? cached.val : null;
  }

  persistLocalDevices() {
    if (Object.keys(this.localDevices).length === 0) {
      return; // never replace a useful cache with nothing
    }

    return this.setStateAsync("LocalDevices", {
      val: this.localDevices,
      ack: true,
    });
  }

  // Build the device list, local keys, MQTT/local connections and polling from
  // home data - shared by the online path (fresh cloud data) and the
  // local-only path (cached data). The cloud MQTT client and the home-data
  // refresh interval are set up in both cases so cloud features recover on
  // their own once the cloud is reachable again.
  async initializeFromHomeData(userdata, homedataResult, homeId, fromCache) {
    if (homeId != null) {
      this.homeId = homeId;
    }

    // skip devices whose serial number or device ID is in ignoredDevices or skipDevices
    const ignoredDevices = this.config.ignoredDevices || [];
    const skipDevices = this.parseSkipDevices(this.config.skipDevices);
    const ignoredSet = new Set([...ignoredDevices, ...skipDevices]);
    // create devices and set states
    this.products = homedataResult.products;
    this.devices = homedataResult.devices || [];
    this.devices = this.devices.filter(
      (device) => !ignoredSet.has(device.sn) && !ignoredSet.has(device.duid)
    );
    this.receivedDevices = (homedataResult.receivedDevices || []).filter(
      (device) => !ignoredSet.has(device.sn) && !ignoredSet.has(device.duid)
    );

    const allManagedDevices = (homedataResult.devices || []).concat(
      homedataResult.receivedDevices || []
    );
    const localKeyDevices = [];
    for (const device of allManagedDevices) {
      if (!device || !device.duid) {
        continue;
      }

      if (
        (device.sn && ignoredSet.has(device.sn)) ||
        (device.duid && ignoredSet.has(device.duid))
      ) {
        continue;
      }

      if (!device.localKey) {
        this.log.warn(
          `Device ${device.duid} (product ${device.productId || "unknown"}) has no localKey in home data and cannot be controlled. Fields returned by the API: ${Object.keys(device).join(", ")}`
        );
        continue;
      }

      localKeyDevices.push(device);
    }

    this.localKeys = new Map(
      localKeyDevices.map((device) => [device.duid, device.localKey])
    );

    // The cloud MQTT client is initialised from the (cached) session even in
    // local-only mode: it keeps retrying in the background, so the cloud path
    // and push updates recover on their own once the broker is reachable.
    // Without a session, reconnectCloud brings it up after the re-login.
    if (userdata) {
      await this.initCloudMqtt(userdata);
    }

    // store name of each room via ID
    const rooms = homedataResult.rooms;
    for (const room in rooms) {
      const roomID = rooms[room].id;
      const roomName = rooms[room].name;

      this.roomIDs[roomID] = roomName;
    }

    await this.loadSharedDeviceRooms();
    this.log.debug(`RoomIDs debug: ${JSON.stringify(this.roomIDs)}`);

    // reconnect every 3 hours (10800 seconds)
    this.reconnectIntervall = this.setInterval(async () => {
      this.log.debug(`Reconnecting after 3 hours!`);

      await this.rr_mqtt_connector.reconnectClient();
    }, 10800 * 1000);

    // Periodic home-data refresh. It also drives cloud recovery: on a
    // local-only start (no homeId yet) updateHomeData learns it via
    // getHomeDetail before refreshing.
    this.homedataInterval = this.setInterval(
      () => this.updateHomeData(this.homeId),
      this.updateInterval * 1000
    );
    // The cached scene list serves a local-only start and a failed scene
    // fetch; a fresh online start replaces it right below.
    this.scenesData = this.loadCachedScenes();

    // A fresh online start pulls once more to load scenes and reconcile
    // intervals. In local-only mode the cloud is down, so defer to the interval
    // instead of blocking startup on a call that will fail.
    if (!fromCache) {
      await this.updateHomeData(this.homeId);
    }

    const discoveredDevices = await this.localConnector.getLocalDevices();

    await this.createDevices();
    await this.getNetworkInfo();

    // merge udp discovered devices with local devices found via mqtt
    Object.entries(discoveredDevices).forEach(([duid, ip]) => {
      if (!Object.prototype.hasOwnProperty.call(this.localDevices, duid)) {
        this.localDevices[duid] = ip;
      }
    });

    // Devices that answered neither the UDP broadcast nor (cloud down) the
    // get_network_info request: dial the address they had last time. A stale
    // one just fails to connect and goes through the usual reconnect loop.
    for (const [duid, ip] of Object.entries(this.loadCachedLocalDevices())) {
      if (!this.localDevices[duid] && this.localKeys.has(duid)) {
        this.localDevices[duid] = ip;
      }
    }
    await this.persistLocalDevices();
    this.log.debug(`localDevices: ${JSON.stringify(this.localDevices)}`);

    for (const device in this.localDevices) {
      const duid = device;
      const ip = this.localDevices[device];

      // Q10 robots have no local protocol; they are reached over the cloud.
      if (this.isQ10Device(duid)) {
        this.log.debug(`Not connecting locally to Q10 robot ${duid}.`);
        continue;
      }

      await this.localConnector.createClient(duid, ip);
    }

    await this.initializeDeviceUpdates();
    this.bInited = true;
    this.log.info(
      fromCache
        ? "Starting adapter finished in local-only mode (cloud unreachable)."
        : "Starting adapter finished. Lets go!!!!!!!"
    );
  }

  async stopService() {
    try {
      await this.clearTimersAndIntervals();
      this.bInited = false;
    } catch (e) {
      this.catchError(e.stack);
    }
  }

  async getUserData(loginApi) {
    try {
      if (this.isValidUserData(this.userData)) {
        this.log.info("Using session from config.");
        return this.userData;
      }

      const cachedState = await this.getStateAsync("UserData");
      if (cachedState && cachedState.val) {
        try {
          const cached = JSON.parse(cachedState.val);
          if (this.isValidUserData(cached)) {
            this.userData = cached;
            this.log.info("Using cached session from disk.");
            return cached;
          }
        } catch (error) {
          this.log.warn("Cached session is invalid and will be ignored.");
        }
      }

      if (!this.config.password) {
        this.log.error("Password is missing and no valid token is available.");
        this.loginRetryable = false;
        return null;
      }

      const signData = await this.ensureAuthSignature();
      if (!signData) {
        throw new Error("Failed to obtain login signature.");
      }

      const loginResult = await roborockAuth.loginByPassword(loginApi, {
        email: this.config.username,
        password: this.config.password,
        country: this.getLoginRegion().country,
        k: signData.k,
        s: signData.s,
      });

      if (loginResult && loginResult.code === 200 && loginResult.data) {
        this.userData = loginResult.data;
        this.pendingAuth = null;
        await this.setStateAsync("UserData", {
          val: JSON.stringify(this.userData),
          ack: true,
        });
        this.authState.twoFactorRequired = false;
        this.authState.statusMessage = "";
        return this.userData;
      }

      if (loginResult && loginResult.code === 2031) {
        this.authState.twoFactorRequired = true;
        this.authState.statusMessage = "Two-factor authentication required.";
        this.loginRetryable = false;
        this.log.error(
          "Two-factor authentication required. Use the Config UI to continue."
        );
        return null;
      }

      throw new Error(`Login failed: ${JSON.stringify(loginResult)}`);
    } catch (error) {
      // Failed logins (bad credentials, unreachable cloud) are expected
      // runtime conditions — report "no user data" so startService aborts
      // gracefully instead of crashing Homebridge with an unhandled
      // rejection. Only a network-level failure (no HTTP answer, or a server
      // error) may be retried automatically by reconnectCloud; a rejected
      // login must never be repeated every interval.
      this.loginRetryable = !!(
        error &&
        error.isRequestError &&
        (!error.response || error.response.status >= 500)
      );
      if (this.loginRetryable) {
        // Repeats every refresh interval while the cloud is down.
        this.logCloudFailure(`Error in getUserData: ${error.message}.`);
      } else {
        this.log.error(`Error in getUserData: ${error.message}`);
      }
      await this.deleteStateAsync("HomeData");
      await this.deleteStateAsync("UserData");
      return null;
    }
  }

  isValidUserData(userdata) {
    return userdata && userdata.token && userdata.rriot;
  }

  async ensureAuthSignature() {
    if (this.pendingAuth && this.pendingAuth.k && this.pendingAuth.s) {
      return this.pendingAuth;
    }

    if (!this.loginApi) {
      throw new Error("Login API is not initialized.");
    }

    const s = crypto
      .randomBytes(12)
      .toString("base64")
      .substring(0, 16)
      .replace(/\+/g, "X")
      .replace(/\//g, "Y");
    const signData = await roborockAuth.signRequest(this.loginApi, s);
    if (!signData || !signData.k) {
      return null;
    }

    this.pendingAuth = { k: signData.k, s };
    return this.pendingAuth;
  }

  async sendTwoFactorEmail() {
    if (!this.loginApi) {
      throw new Error("Login API is not initialized.");
    }

    try {
      await roborockAuth.requestEmailCode(this.loginApi, this.config.username);
    } catch (error) {
      this.log.error(`2FA email request failed: ${error.message}`);
      throw error;
    }
    this.authState.twoFactorRequired = true;
    this.authState.statusMessage = "Verification email sent.";
    return { ok: true };
  }

  // Country and country code sent with a login. The discovered region carries
  // the account's real ones; the host-based mapping is only a guess (e.g.
  // every euiot account maps to DE/49) and stays as the fallback.
  getLoginRegion() {
    const guess = roborockAuth.getRegionConfig(this.baseURL);
    return {
      country:
        (this.accountRegion && this.accountRegion.country) || guess.country,
      countryCode:
        (this.accountRegion && this.accountRegion.countryCode) ||
        guess.countryCode,
    };
  }

  async verifyTwoFactorCode(code) {
    if (!this.loginApi) {
      throw new Error("Login API is not initialized.");
    }

    const signData = await this.ensureAuthSignature();
    if (!signData) {
      throw new Error("Missing login signature.");
    }

    const region = this.getLoginRegion();
    const loginResult = await roborockAuth.loginWithCode(this.loginApi, {
      email: this.config.username,
      code,
      country: region.country,
      countryCode: region.countryCode,
      k: signData.k,
      s: signData.s,
    });

    if (loginResult && loginResult.code === 200 && loginResult.data) {
      this.userData = loginResult.data;
      this.pendingAuth = null;
      await this.setStateAsync("UserData", {
        val: JSON.stringify(this.userData),
        ack: true,
      });
      this.authState.twoFactorRequired = false;
      this.authState.statusMessage = "Two-factor authentication completed.";
      return this.userData;
    }

    this.log.error(`2FA verification failed: ${forLog(loginResult)}`);
    throw new Error(
      `2FA verification failed: ${loginResult?.msg || "Unknown error"}`
    );
  }

  async getNetworkInfo() {
    for (const device of this.devices) {
      const duid = device.duid;
      if (!this.hasInitializedVacuum(duid) || this.isQ10Device(duid)) {
        continue;
      }

      await this.vacuums[duid].getParameter(duid, "get_network_info");
    }
  }

  async createDevices() {
    const devices = this.devices;
    this.initializedVacuumDuids.clear();

    for (const device of devices) {
      const duid = device.duid;
      const name = device.name;

      this.log.debug(`Creating device: ${name} with duid: ${duid}`);

      const robotModel = this.getProductAttribute(duid, "model");

      // model must start with "roborock.vacuum."
      if (!this.isSupportedVacuumModel(robotModel)) {
        this.log.warn(
          `Unsupported vacuum model '${robotModel || "unknown"}' for device ${duid}; skipping initialization.`
        );
        continue;
      }

      this.vacuums[duid] = new vacuum_class(this, robotModel);
      this.initializedVacuumDuids.add(duid);
      this.vacuums[duid].name = name;
      this.vacuums[duid].features = new deviceFeatures(
        this,
        device.featureSet,
        device.newFeatureSet,
        duid
      );

      await this.vacuums[duid].features.processSupportedFeatures();
    }
  }

  async initializeDeviceUpdates() {
    this.log.debug(`initializeDeviceUpdates`);

    const devices = this.devices;

    for (const device of devices) {
      const duid = device.duid;
      if (!this.hasInitializedVacuum(duid)) {
        continue;
      }

      const robotModel = this.getProductAttribute(duid, "model");

      // onlineChecker also reports a locally connected device as reachable, so
      // polling still runs for LAN-reachable devices during a cloud outage.
      if (await this.onlineChecker(duid)) {
        this.log.debug(`${duid} reachable. Starting update intervals.`);
        this.startDeviceIntervals(duid);
      }

      await this.updateDataExtraData(duid, this.vacuums[duid]);
      await this.updateDataMinimumData(duid, this.vacuums[duid], robotModel);
    }
  }

  // Start the per-device polling intervals, keeping the real timer handles so
  // they can actually be cleared again. Idempotent: an already-running
  // interval is never duplicated (the previous implementation stored factory
  // functions instead of handles, so intervals could neither be stopped nor
  // deduplicated and stacked up on every online transition).
  startDeviceIntervals(duid) {
    if (!this.hasInitializedVacuum(duid)) {
      return;
    }

    const vacuum = this.vacuums[duid];
    const robotModel = this.getProductAttribute(duid, "model");

    if (!vacuum.mainUpdateIntervalHandle) {
      vacuum.mainUpdateIntervalHandle = this.setInterval(
        this.updateDataMinimumData.bind(this),
        this.updateInterval * 1000,
        duid,
        vacuum,
        robotModel
      );
    }

    if (!vacuum.activeStatusIntervalHandle) {
      vacuum.activeStatusIntervalHandle = this.setInterval(
        this.pollActiveStatus.bind(this),
        ACTIVE_STATUS_INTERVAL,
        duid
      );
    }

    // The 1 Hz status tick only serves the opt-in current-room MQTT
    // telemetry (its own seconds-based gating lives in vacuum.getParameter).
    // Without that feature the interval would fire 86400 no-ops per device
    // per day, so it is not created at all.
    // A Q10 has no get_status to tick.
    const roomMqttEnabled = !!(
      this.config.currentRoomMqtt &&
      this.config.currentRoomMqtt.enabled &&
      !this.isQ10Device(duid)
    );
    if (roomMqttEnabled && !vacuum.getStatusIntervalHandle) {
      vacuum.getStatusIntervalHandle = this.setInterval(
        this.getStatus.bind(this),
        1000,
        duid
      );
    }
  }

  stopDeviceIntervals(duid) {
    const vacuum = this.vacuums[duid];
    if (!vacuum) {
      return;
    }

    if (vacuum.mainUpdateIntervalHandle) {
      this.clearInterval(vacuum.mainUpdateIntervalHandle);
      vacuum.mainUpdateIntervalHandle = null;
    }

    if (vacuum.getStatusIntervalHandle) {
      this.clearInterval(vacuum.getStatusIntervalHandle);
      vacuum.getStatusIntervalHandle = null;
    }

    if (vacuum.activeStatusIntervalHandle) {
      this.clearInterval(vacuum.activeStatusIntervalHandle);
      vacuum.activeStatusIntervalHandle = null;
    }
  }

  // Short-interval get_status over the local connection while the robot is
  // cleaning, returning or docking, or while cloud pushes are unavailable.
  // Idle robots with a working push channel wait for the regular poll.
  async pollActiveStatus(duid) {
    const vacuum = this.vacuums[duid];
    if (!vacuum || vacuum.activeStatusPollInFlight) {
      return;
    }
    if (
      !this.isLocallyConnected(duid) ||
      (this.rr_mqtt_connector.isConnected() &&
        !this.isCleaning(this.getVacuumDeviceStatus(duid, "state")))
    ) {
      return;
    }

    vacuum.activeStatusPollInFlight = true;
    try {
      await this.pollStatus(duid);
    } finally {
      vacuum.activeStatusPollInFlight = false;
    }
  }

  // Run a scene over the local connection when every item can run there,
  // otherwise (or when its first item does not start) in the cloud. A new
  // scene drops the remaining items of a local run on the same robots.
  async executeScene(sceneID) {
    const scene = ((this.scenesData && this.scenesData.result) || []).find(
      (scene) => `${scene.id}` === `${sceneID.val}`
    );
    if (scene) {
      const targets = this.sceneRunner.targets(scene);
      const switching = targets.find((duid) =>
        this.isMapDiscoveryRunning(duid)
      );
      if (switching) {
        this.log.warn(
          `Scene "${scene.name}" not started: ${switching} is switching floor maps. Try again in a minute.`
        );
        return;
      }
      for (const duid of targets) {
        this.sceneRunner.cancel(duid);
        this.takeTurn(duid);
      }
      const items = this.sceneRunner.localItems(scene);
      if (items && (await this.sceneRunner.start(scene, items))) {
        return;
      }
    }

    await this.executeSceneInCloud(sceneID.val, scene && scene.name);
  }

  async executeSceneInCloud(sceneId, name) {
    const label = name ? `Scene "${name}"` : `Scene ${sceneId}`;
    if (!this.api) {
      this.log.warn(
        `${label} cannot run: it needs the Roborock cloud, which is not connected.`
      );
      return;
    }

    try {
      const response = await this.api.post(`user/scene/${sceneId}/execute`);
      // The API can refuse a scene in a successful HTTP answer, with success
      // false and a code and message in the body; that refusal used to pass
      // without a trace.
      const body = response && response.data;
      if (body && body.success === false) {
        this.log.warn(
          `${label} did not run: the Roborock cloud answered code ${body.code}: ${body.msg || "no message"}.`
        );
      }
    } catch (error) {
      if (!(await this.handleApiUnauthorized(error, "executeScene"))) {
        this.catchError(error.stack, "executeScene");
      }
    }
  }

  /**
   * Get the home ID from the login API
   * @returns {Promise<string>} The home ID
   */
  async getHomeID() {
    if (!this.loginApi) {
      throw new Error("loginApi is not initialized. Call init() first.");
    }

    if (this.homeId != null) {
      return this.homeId; // resolved at startup; no cloud round trip needed
    }

    try {
      const homeDetail = await this.loginApi.get("api/v1/getHomeDetail");
      if (homeDetail && homeDetail.data && homeDetail.data.data) {
        return homeDetail.data.data.rrHomeId;
      }
      throw new Error("Failed to get home ID from homeDetail response");
    } catch (error) {
      this.log.error(`Failed to get home ID: ${error.message}`);
      throw error;
    }
  }

  /**
   * Get scenes from the Roborock API
   * @returns {Promise<Object>} The scenes data
   */
  async getScenes() {
    if (!this.loginApi) {
      throw new Error("loginApi is not initialized. Call init() first.");
    }
    if (!this.api) {
      throw new Error("api is not initialized. Call initializeRealApi() first");
    }

    try {
      const homeId = await this.getHomeID();
      const response = await this.api.get(`user/scene/home/${homeId}`);

      // Store scenes data locally, and on disk for a local-only start.
      this.scenesData = response.data;
      if (response.data && Array.isArray(response.data.result)) {
        await this.setStateAsync("Scenes", {
          val: response.data,
          ack: true,
          account: this.config.username,
        });
      }

      return response.data;
    } catch (error) {
      if (!(await this.handleApiUnauthorized(error, "getScenes"))) {
        this.log.error(`Failed to get scenes: ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * Get scenes for a specific device by duid
   * @param {string} duid - The device unique identifier
   * @returns {Array} Array of scenes for the specified device
   */
  getScenesForDevice(duid) {
    // If duid provided, filter scenes for that device
    if (!this.scenesData || !this.scenesData.result) {
      this.log.warn(`No scenes data available. Call getScenes() first.`);
      return [];
    }

    try {
      const deviceScenes = [];

      for (const scene of this.scenesData.result) {
        if (scene.param) {
          try {
            const param = JSON.parse(scene.param);
            if (param.action && param.action.items) {
              // Check if any item in the scene has the matching entityId (duid)
              const hasMatchingDevice = param.action.items.some(
                (item) => item.entityId === duid
              );

              if (hasMatchingDevice) {
                deviceScenes.push({
                  id: scene.id,
                  name: scene.name,
                  enabled: scene.enabled,
                  type: scene.type,
                  param: scene.param,
                });
              }
            }
          } catch (parseError) {
            this.log.warn(
              `Failed to parse scene param for scene ${scene.id}: ${parseError.message}`
            );
          }
        }
      }

      this.log.debug(`Found ${deviceScenes.length} scenes for device ${duid}`);
      return deviceScenes;
    } catch (error) {
      this.log.error(
        `Failed to filter scenes for device ${duid}: ${error.message}`
      );
      return [];
    }
  }

  getProductAttribute(duid, attribute) {
    // Owned devices live in this.devices; shared devices in this.receivedDevices.
    // Fall back to the HomeData cache when startService has not populated the
    // device lists yet, so early accessory reads cannot throw.
    const device =
      (this.devices || []).find((device) => device.duid == duid) ||
      (this.receivedDevices || []).find((device) => device.duid == duid) ||
      this.getVacuumDeviceData(duid);

    if (!device) {
      this.log.warn(
        `getProductAttribute: no device found for duid ${duid}, returning null for "${attribute}".`
      );
      return null;
    }

    const products = this.products || this.getParsedHomeData()?.products || [];
    const product = products.find((product) => product.id == device.productId);

    return product ? product[attribute] : null;
  }

  // Whether the per-device local TCP client is currently connected.
  isLocallyConnected(duid) {
    try {
      return !!(
        this.localConnector &&
        typeof this.localConnector.isConnected === "function" &&
        this.localConnector.isConnected(duid)
      );
    } catch (error) {
      return false;
    }
  }

  async onlineChecker(duid) {
    // A device we hold a live local connection to is reachable regardless of
    // the cached cloud online flag, which is stale (and may be false) while the
    // cloud is unreachable. Trusting the live socket is what keeps local
    // commands from being rejected during a cloud outage.
    if (this.isLocallyConnected(duid)) {
      return true;
    }

    const homedata = this.getParsedHomeData();
    if (!homedata) {
      return false;
    }

    const device = (homedata.devices || []).find(
      (device) => device.duid == duid
    );
    const receivedDevice = (homedata.receivedDevices || []).find(
      (device) => device.duid == duid
    );

    // If the device is not found, return false.
    if (!device && !receivedDevice) {
      return false;
    }

    return device?.online || receivedDevice?.online;
  }

  async isRemoteDevice(duid) {
    const homedata = this.getParsedHomeData();
    if (!homedata) {
      return false;
    }

    const receivedDevice = (homedata.receivedDevices || []).find(
      (device) => device.duid == duid
    );

    return !!receivedDevice || this.remoteDevices.has(duid);
  }

  // Rooms of a device shared from another account are not part of this
  // account's home data, so their segment ids would never resolve to names.
  // Query them per shared device and merge into roomIDs. Room entries carry
  // their id as either `id` or `roomId` depending on the backend.
  async loadSharedDeviceRooms() {
    if (!this.api) {
      return; // session-less local-only start: shared devices are cloud-only
    }

    for (const device of this.receivedDevices || []) {
      try {
        const response = await this.api.get(
          `user/deviceshare/query/${device.duid}/rooms`
        );
        const rooms = response?.data?.result;
        if (!Array.isArray(rooms)) {
          continue;
        }

        for (const room of rooms) {
          const roomID = room.id !== undefined ? room.id : room.roomId;
          if (roomID !== undefined && room.name) {
            this.roomIDs[roomID] = room.name;
          }
        }
      } catch (error) {
        this.log.warn(
          `Failed to load rooms for shared device ${device.duid}: ${error && error.message}`
        );
      }
    }
  }

  // A device shared from another account (receivedDevices) can never use the
  // local connection. Unlike isRemoteDevice, this excludes remoteDevices
  // membership, which is only a temporary TCP-failure fallback.
  isSharedDevice(duid) {
    const homedata = this.getParsedHomeData();
    const received = this.receivedDevices || homedata?.receivedDevices || [];

    return received.some((device) => device.duid == duid);
  }

  async manageDeviceIntervals(duid) {
    if (!this.hasInitializedVacuum(duid)) {
      return false;
    }

    return this.onlineChecker(duid)
      .then((onlineState) => {
        if (!onlineState) {
          this.stopDeviceIntervals(duid);
        } else {
          this.startDeviceIntervals(duid); // idempotent, never stacks
        }
        return onlineState;
      })
      .catch((error) => {
        this.log.error("startStopIntervals " + error);

        return false; // Make device appear as offline on error. Just in case.
      });
  }

  isSupportedVacuumModel(model) {
    return typeof model === "string" && model.startsWith("roborock.vacuum.");
  }

  hasInitializedVacuum(duid) {
    return this.initializedVacuumDuids.has(duid) && !!this.vacuums[duid];
  }

  async updateDataMinimumData(duid, vacuum, robotModel) {
    this.log.debug(`Latest data requested`);

    // A Q10 answers none of the V1 reads below; it is asked to push its
    // status (and its map) instead.
    if (this.isQ10Device(duid)) {
      await this.requestQ10Status(duid);
      return;
    }

    if (this.isSupportedVacuumModel(robotModel)) {
      await this.pollStatus(duid);

      await vacuum.getParameter(duid, "get_room_mapping");

      await this.refreshMultiMaps(duid);

      await vacuum.getParameter(duid, "get_consumable");

      switch (robotModel) {
        case "roborock.vacuum.s4":
        case "roborock.vacuum.s5":
        case "roborock.vacuum.s5e":
        case "roborock.vacuum.a08":
        case "roborock.vacuum.a10":
        case "roborock.vacuum.a40":
        case "roborock.vacuum.a140":
        case "roborock.vacuum.a95":
        case "roborock.vacuum.a159":
          //do nothing
          break;
        case "roborock.vacuum.s6":
          await this.pollOptional(duid, vacuum, "get_carpet_mode");
          break;
        case "roborock.vacuum.a27":
          await this.pollOptional(
            duid,
            vacuum,
            "get_dust_collection_switch_status"
          );
          await this.pollOptional(duid, vacuum, "get_wash_towel_mode");
          await this.pollOptional(duid, vacuum, "get_smart_wash_params");
          await this.pollOptional(duid, vacuum, "app_get_dryer_setting");
          break;
        default:
          await this.pollOptional(duid, vacuum, "get_carpet_mode");
          await this.pollOptional(duid, vacuum, "get_carpet_clean_mode");
          await this.pollOptional(duid, vacuum, "get_water_box_custom_mode");
      }
    } else {
      this.log.warn(
        `Unsupported model '${robotModel || "unknown"}'. Skipping minimum data update for ${duid}.`
      );
    }
  }

  async updateDataExtraData(duid, vacuum) {
    if (this.isQ10Device(duid)) {
      return;
    }

    try {
      await this.pollOptional(duid, vacuum, "get_fw_features");
    } catch (error) {
      this.log.error(
        `Failed to get extra data for ${vacuum}: ${error.message}`
      );
    }
  }

  clearTimersAndIntervals() {
    if (this.reconnectIntervall) {
      this.clearInterval(this.reconnectIntervall);
    }
    if (this.homedataInterval) {
      this.clearInterval(this.homedataInterval);
    }

    this.sceneRunner.cancelAll();
    this.localConnector.shutdown();
    this.rr_mqtt_connector.disconnectClient();

    for (const duid in this.vacuums) {
      this.stopDeviceIntervals(duid);
    }

    // current-room -> MQTT: tear down the local publisher client.
    if (this.localMqttClient) {
      try {
        this.localMqttClient.end(true);
      } catch (e) {
        /* ignore */
      }
      this.localMqttClient = null;
    }

    // In-flight request timeouts (10 s each) must not outlive the service.
    for (const { timeout } of this.pendingRequests.values()) {
      this.clearTimeout(timeout);
    }
    this.pendingRequests.clear();
  }

  async updateHomeData(homeId) {
    // Cloud recovery for a session-less (local-only) start: nothing
    // cloud-side works until a login succeeds, so retry that first.
    if (!this.api && !(await this.reconnectCloud())) {
      return;
    }

    if (homeId == null) {
      homeId = this.homeId;
    }

    // Cloud recovery: a local-only start may have no home id yet. Learn it
    // from getHomeDetail before refreshing, so cloud features resume without
    // a Homebridge restart. While the cloud is still down this just retries
    // on the next tick.
    if (homeId == null) {
      try {
        const homeDetail = await this.loginApi.get("api/v1/getHomeDetail");
        homeId =
          homeDetail && homeDetail.data && homeDetail.data.data
            ? homeDetail.data.data.rrHomeId
            : null;
      } catch (error) {
        this.log.debug(
          `Home id still unavailable (cloud likely still down): ${error && error.message}`
        );
        return;
      }

      if (homeId == null) {
        return;
      }

      this.homeId = homeId;
      await this.setStateAsync("HomeId", { val: homeId, ack: true });
    }

    this.log.debug(`Updating HomeData with homeId: ${homeId}`);
    try {
      const home = await this.api.get(`user/homes/${homeId}`);
      const homedata = home.data.result;

      if (homedata) {
        await this.setStateAsync("HomeData", this.homeDataState(homedata));
        this.log.debug(`homedata successfully updated`);
        this.noteCloudReachable();

        await this.getScenes();

        // Fresh online flags just arrived: stop polling devices that went
        // offline and resume devices that came back (both idempotent).
        for (const duid of this.initializedVacuumDuids) {
          await this.manageDeviceIntervals(duid);
        }
      } else {
        this.log.warn("homedata failed to download");
      }
    } catch (error) {
      if (!(await this.handleApiUnauthorized(error, "updateHomeData"))) {
        this.logCloudFailure(
          `Failed to update updateHomeData with error: ${error}.`
        );
      }
    }
  }

  /**
   * Shared 401 handling for the Hawk-signed cloud API. Two distinct causes:
   * - Host clock skew: the Hawk signature embeds a local timestamp, so NTP
   *   drift (common on NAS hosts) invalidates every request. Detected via the
   *   server Date header; self-heals once the clock is fixed, so polling
   *   continues and only a clear hint is logged.
   * - Invalidated session (password change, session revoked): retrying forever
   *   just loops the same error, so the cached session is cleared and the
   *   HomeData polling stops until the user re-authenticates.
   * Returns true when the error was a 401 and has been handled here.
   */
  async handleApiUnauthorized(error, context) {
    if (!error || !error.response || error.response.status !== 401) {
      return false;
    }

    const serverDate = error.response.headers?.date;
    if (serverDate) {
      const skewSeconds = Math.round(
        (new Date(serverDate).getTime() - Date.now()) / 1000
      );
      if (Number.isFinite(skewSeconds) && Math.abs(skewSeconds) > 60) {
        // Skew 401s hit every signed request; log the hint at most every 10 min.
        const now = Date.now();
        if (
          !this.lastClockSkewWarning ||
          now - this.lastClockSkewWarning > 10 * 60 * 1000
        ) {
          this.lastClockSkewWarning = now;
          this.log.error(
            `Roborock API rejected the request (401) in ${context}, and this host's clock is off by ${skewSeconds} seconds from the server. ` +
              `Fix the system time (enable NTP) — the API request signature embeds a timestamp, so large clock skew invalidates every request.`
          );
        }
        return true;
      }
    }

    if (this.sessionInvalidated) {
      return true;
    }

    // A 401 from the signed API normally means a revoked session, but a
    // degraded cloud can produce one too. Ask the login API before throwing
    // the session away; while it still accepts the token (or cannot be
    // reached) the request simply retries on the next interval.
    if (!(await this.isSessionRejected())) {
      this.logCloudFailure(
        `Roborock API rejected the request (401) in ${context}, but the login API still accepts the session. Keeping it and retrying later.`
      );
      return true;
    }
    this.sessionInvalidated = true;

    this.log.warn(
      `Roborock API rejected the session (401) in ${context}. ` +
        `Clearing the cached session — please re-authenticate in the plugin settings and restart Homebridge.`
    );

    this.userData = null;
    this.deleteStateAsync("UserData");

    if (this.homedataInterval) {
      this.clearInterval(this.homedataInterval);
      this.homedataInterval = undefined;
    }

    return true;
  }

  // A new start, stop, pause or scene takes over the robot.
  takeTurn(duid) {
    this.commandTurns.set(duid, (this.commandTurns.get(duid) || 0) + 1);
  }

  async startCommand(duid, command, parameters) {
    if (!this.isInited()) {
      this.log.warn("Adapter not inited. Command not executed.");
      return;
    }

    // Shared (received) devices get an accessory but no vacuum instance, so
    // an unguarded lookup would throw on the first command sent to them.
    if (!this.vacuums[duid]) {
      this.log.warn(`${command}: unknown device ${duid}.`);
      return;
    }

    if (["app_start", "app_zoned_clean", "app_goto_target"].includes(command)) {
      this.assertNoMapSwitch(duid, command);
    }
    this.takeTurn(duid);

    switch (command) {
      case "app_zoned_clean":
      case "app_goto_target":
      case "app_start":
      case "app_stop":
      case "stop_zoned_clean":
      case "app_pause":
      case "app_charge":
        this.vacuums[duid].command(duid, command, parameters);
        break;

      default:
        this.log.warn(`Command ${command} not found.`);
    }
  }

  // Single source of truth for "the cleaning session is running" — the HAP
  // and Matter accessories must not keep their own diverging copies of this
  // table, or push and poll updates flap the same characteristic.
  // State names follow python-roborock's RoborockStateCode, the maintained
  // reference for codes newer models report (25, 33/34, and the 63xx
  // mopping family used by B01/Q10-generation devices).
  isCleaning(state) {
    switch (state) {
      case 4: // Remote Control
      case 5: // Cleaning
      case 6: // Returning Dock
      case 7: // Manual Mode
      case 11: // Spot Cleaning
      case 15: // Docking
      case 16: // Go To
      case 17: // Zone Clean
      case 18: // Room Clean
      case 23: // Washing the mop (mid-run dock stop; the session continues)
      case 25: // Washing the mop (alias reported by the Q7 Max family)
      case 26: // Going to wash the mop
      case 33: // Attaching the mop (mid-run, e.g. G20S Ultra)
      case 34: // Detaching the mop (mid-run, e.g. G20S Ultra)
      case 38: // Sorting items with the arm (mid-run, e.g. G30 Space)
      case 39: // Picking up by remote control (like Remote Control)
      case 41: // Retracting the arm (mid-run, e.g. G30 Space)
      case 6301: // Mopping
      case 6302: // Clean+mop, vacuum phase
      case 6303: // Clean+mop, mop phase
      case 6304: // Segment mopping
      case 6305: // Segment clean+mop, vacuum phase
      case 6306: // Segment clean+mop, mop phase
      case 6307: // Zoned mopping
      case 6308: // Zoned clean+mop, vacuum phase
      case 6309: // Zoned clean+mop, mop phase
      case 6310: // Back at dock washing the duster (session continues)
        return true;
      default:
        return false;
    }
  }

  // current-room -> MQTT: lazily open a LOCAL mqtt publisher (separate from the
  // Roborock cloud connection). Telemetry only — it never subscribes. Never
  // throws; a down broker only logs at debug and retries via reconnectPeriod.
  ensureLocalMqtt() {
    const cfg = this.config && this.config.currentRoomMqtt;
    if (!cfg || !cfg.enabled) return null;
    if (this.localMqttClient) return this.localMqttClient;

    try {
      const url = cfg.brokerUrl || "mqtt://127.0.0.1:1883";
      const client = mqtt.connect(url, {
        reconnectPeriod: 5000,
        connectTimeout: 10000,
      });
      client.on("error", (e) =>
        this.log.debug(`current_room MQTT error: ${e && e.message}`)
      );
      client.on("connect", () =>
        this.log.debug(`current_room MQTT connected to ${url}`)
      );
      // After a reconnect, drop the dedupe cache so the (retained) current room
      // is re-published — a broker bounce may have lost the retained message.
      client.on("reconnect", () => {
        this._lastRoomPublishKey = {};
      });
      this.localMqttClient = client;
    } catch (e) {
      this.log.debug(`current_room MQTT connect failed: ${e && e.message}`);
      this.localMqttClient = null;
    }
    return this.localMqttClient;
  }

  // current-room -> MQTT: resolve the publish topic for a device. The configured
  // topic is a template: {duid} and {name} tokens are substituted; if it contains
  // no token, /{duid} is appended so multiple vacuums never collide on one topic.
  resolveRoomTopic(duid) {
    const cfg = this.config && this.config.currentRoomMqtt;
    let topic = (cfg && cfg.topic) || "homebridge/roborock/{duid}/current_room";
    const hasToken = topic.includes("{duid}") || topic.includes("{name}");
    if (!hasToken) {
      topic = `${topic.replace(/\/+$/, "")}/${duid}`;
    }
    const rawName = (this.vacuums[duid] && this.vacuums[duid].name) || duid;
    const slug = String(rawName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    // Fall back to duid if the name slugifies to empty (e.g. a symbol-only name),
    // so a {name}-only template can never collide or produce a malformed topic.
    const name = slug || duid;
    return topic.replace(/\{duid\}/g, duid).replace(/\{name\}/g, name);
  }

  // current-room -> MQTT: publish the room a vacuum is currently cleaning.
  // segment_id comes from get_status.cleaning_info; the name is resolved from the
  // segmentRoomNames cache (populated by the get_room_mapping handler). -1 means
  // docked/idle or, when state indicates motion, relocalizing. target_* expose the
  // next room (cleaning_info.target_segment_id populates during transitions) so a
  // consumer can pre-light it; in_cleaning is the device flag (0 once a clean
  // concludes, even while it returns/empties). Fire-and-forget; never rejects.
  publishCurrentRoom(duid, raw) {
    try {
      const cfg = this.config && this.config.currentRoomMqtt;
      if (!cfg || !cfg.enabled) return;
      const client = this.ensureLocalMqtt();
      if (!client || !client.connected) return;

      const ci = raw && raw.cleaningInfo;
      const segId =
        ci && typeof ci.segment_id === "number" ? ci.segment_id : -1;
      const room =
        segId >= 0 ? (this.segmentRoomNames?.[duid]?.[segId] ?? null) : null;
      const tSegId =
        ci && typeof ci.target_segment_id === "number"
          ? ci.target_segment_id
          : -1;
      const targetRoom =
        tSegId >= 0 ? (this.segmentRoomNames?.[duid]?.[tSegId] ?? null) : null;
      const state = typeof raw.state === "number" ? raw.state : null;
      const inCleaning =
        typeof raw.inCleaning === "number" ? raw.inCleaning : null;

      // target_segment_id and in_cleaning MUST be in the dedupe key: they change
      // while segment_id/state may not, so without them those transitions (e.g. a
      // target flip -1 -> N -> -1) would be deduped away.
      const key = `${segId}|${room}|${state}|${tSegId}|${targetRoom}|${inCleaning}`;
      if (key === this._lastRoomPublishKey[duid]) return; // dedupe (ts excluded)
      this._lastRoomPublishKey[duid] = key;

      const topic = this.resolveRoomTopic(duid);
      const payload = JSON.stringify({
        segment_id: segId,
        room,
        state,
        target_segment_id: tSegId,
        target_room: targetRoom,
        in_cleaning: inCleaning,
        ts: Date.now(),
      });
      client.publish(topic, payload, { retain: true, qos: 0 }, (err) => {
        if (err) {
          this.log.debug(`current_room MQTT publish failed: ${err.message}`);
          this._lastRoomPublishKey[duid] = undefined; // allow retry on next change
        }
      });
    } catch (e) {
      this.log.debug(`publishCurrentRoom error: ${e && e.message}`);
    }
  }

  // HomeData's protocol version, or with transport "local" the version the
  // device was found to speak on the LAN, if that differs.
  async getRobotVersion(duid, transport) {
    if (transport == "local" && this.localVersions.has(duid)) {
      return this.localVersions.get(duid);
    }

    const device = this.getAllHomeDevices().find(
      (device) => device.duid == duid
    );
    if (device) {
      return device.pv;
    }

    return "Error in getRobotVersion. Version not found.";
  }

  getRequestId() {
    if (this.idCounter >= 9999) {
      this.idCounter = 0;
      return this.idCounter;
    }
    return this.idCounter++;
  }

  async catchError(error, attribute, duid, model) {
    if (!error) {
      return;
    }

    // A command the Q10 has no equivalent for was not sent; say so plainly.
    if (error.code === "ERR_Q10_UNSUPPORTED") {
      this.log.info(error.message);
      return;
    }
    if (error.code === "ERR_Q10_NOT_SENT") {
      this.log.warn(`${attribute} for ${duid}: ${error.message}`);
      return;
    }

    const errorText = error.toString();
    const isTransient =
      errorText.includes("retry") ||
      errorText.includes("locating") ||
      errorText.includes("timed out after 10 seconds");

    if (isTransient) {
      this.logTransientError(error, attribute, duid, model);
    } else {
      this.log.error(
        `Failed to execute ${attribute} on robot ${duid} (${model || "unknown model"}): ${error.stack || error}`
      );
    }
  }

  logTransientError(error, attribute, duid, model) {
    const key = `${duid}:${attribute}`;
    const now = Date.now();
    const entry = this.transientErrorLog.get(key);

    if (entry && now - entry.lastLogged < this.transientErrorLogInterval) {
      entry.suppressedCount++;
      return;
    }

    const suppressedNote =
      entry && entry.suppressedCount > 0
        ? ` (suppressed ${entry.suppressedCount} identical message(s) in the last ${Math.round(this.transientErrorLogInterval / 60000)} min)`
        : "";

    this.log.warn(
      `Failed to execute ${attribute} on robot ${duid} (${model || "unknown model"}): ${error}${suppressedNote}`
    );

    this.transientErrorLog.set(key, { lastLogged: now, suppressedCount: 0 });
  }

  // Called by the message queue when a request times out. After a few
  // consecutive timeouts for the same method we assume the device does not
  // support it and pause polling that method for a cooldown window.
  recordMethodTimeout(duid, method) {
    if (!duid || !method) {
      return;
    }

    const key = `${duid}:${method}`;
    const streak = (this.methodTimeoutStreak.get(key) || 0) + 1;

    if (streak >= this.methodBackoffThreshold) {
      this.methodPollBackoff.set(key, Date.now() + this.methodBackoffInterval);
      this.methodTimeoutStreak.set(key, 0);
      this.log.info(
        `Pausing polling of ${method} for ${duid} after ${streak} consecutive timeouts; will retry in ${Math.round(this.methodBackoffInterval / 60000)} min.`
      );
    } else {
      this.methodTimeoutStreak.set(key, streak);
    }
  }

  // Called by the message queue when a request succeeds. Clears any timeout
  // streak/backoff so a method that starts responding is polled normally again.
  recordMethodSuccess(duid, method) {
    if (!duid || !method) {
      return;
    }

    const key = `${duid}:${method}`;
    this.methodTimeoutStreak.delete(key);
    this.methodPollBackoff.delete(key);
  }

  // Whether an optional method should be polled now (false while backing off).
  shouldPollMethod(duid, method) {
    const until = this.methodPollBackoff.get(`${duid}:${method}`);
    return !until || Date.now() >= until;
  }

  // Called by the message queue when a LOCAL request times out. After a few
  // consecutive local timeouts we treat the device's local connection as
  // unresponsive (connected but mute) and prefer the cloud path for a cooldown.
  recordLocalTimeout(duid) {
    if (!duid) {
      return;
    }

    const streak = (this.localTimeoutStreak.get(duid) || 0) + 1;

    if (streak >= this.localFailoverThreshold) {
      this.localCloudPreference.set(
        duid,
        Date.now() + this.localFailoverInterval
      );
      this.localTimeoutStreak.set(duid, 0);
      this.log.info(
        `Local connection for ${duid} is unresponsive after ${streak} consecutive timeouts; preferring cloud for ${Math.round(this.localFailoverInterval / 60000)} min.`
      );
    } else {
      this.localTimeoutStreak.set(duid, streak);
    }
  }

  // Called by the message queue when a CLOUD request times out. Only a
  // session that claims to be connected yet delivers nothing is restarted:
  // - while MQTT reports itself disconnected (network down, broker gone) the
  //   mqtt client's own reconnect loop is already at work;
  // - while the Roborock cloud API is unreachable the outage is server-side
  //   and a new session would not help;
  // - any MQTT message (see noteCloudMessage) resets the streak, so requests
  //   one device leaves unanswered never restart a session that works.
  recordCloudTimeout() {
    if (!this.rr_mqtt_connector.isConnected() || this.cloudUnreachable) {
      return;
    }

    this.cloudTimeoutStreak++;
    if (this.cloudTimeoutStreak < this.cloudRestartThreshold) {
      return;
    }

    const now = Date.now();
    if (
      this.lastCloudRestart !== null &&
      now - this.lastCloudRestart < this.cloudRestartCooldown()
    ) {
      return;
    }

    this.log.info(
      `Cloud MQTT session delivered nothing for ${this.cloudTimeoutStreak} consecutive requests; restarting it.`
    );
    this.lastCloudRestart = now;
    this.cloudRestartCount++;
    this.cloudTimeoutStreak = 0;
    this.rr_mqtt_connector.reconnectClient();
  }

  // Minimum time since the last restart before the next one: 30 min, doubled
  // for every further restart that did not bring traffic back, up to 6 h.
  cloudRestartCooldown() {
    const exponent = Math.max(0, this.cloudRestartCount - 1);
    return Math.min(
      this.cloudRestartBaseCooldown * 2 ** exponent,
      this.cloudRestartMaxCooldown
    );
  }

  // Called for every MQTT message received: the session is delivering.
  noteCloudMessage() {
    this.cloudTimeoutStreak = 0;
    this.cloudRestartCount = 0;
  }

  // Called by the message queue when a CLOUD request succeeds.
  recordCloudSuccess() {
    this.noteCloudMessage();
  }

  // Called by the message queue when a LOCAL request succeeds. Clears any local
  // failover state so a recovered local connection is used again.
  recordLocalSuccess(duid) {
    if (!duid) {
      return;
    }

    this.localTimeoutStreak.delete(duid);
    this.localCloudPreference.delete(duid);
  }

  // Whether requests for a device should prefer the cloud path because its local
  // connection is connected but unresponsive (true during the failover cooldown).
  shouldPreferCloudLocally(duid) {
    const until = this.localCloudPreference.get(duid);
    return !!until && Date.now() < until;
  }

  // Poll a method that a device may not support. A device that never answers
  // (e.g. a newer-protocol model lacking the V1 method) backs off instead of
  // timing out every cycle. See recordMethodTimeout/backoff.
  async pollOptional(duid, vacuum, method) {
    if (this.shouldPollMethod(duid, method)) {
      await vacuum.getParameter(duid, method);
    } else {
      this.log.debug(
        `Skipping ${method} for ${duid}; backing off after repeated timeouts.`
      );
    }
  }

  async app_start(duid) {
    await this.startCommand(duid, "app_start", null);
  }

  /**
   * Play the locate sound on the vacuum ("find me"). Used by the Matter
   * Identify command.
   */
  async findMe(duid) {
    if (!this.isInited()) {
      this.log.warn("Adapter not inited. Command not executed.");
      return;
    }

    const vacuum = this.vacuums[duid];
    if (!vacuum) {
      this.log.warn(`findMe: unknown device ${duid}.`);
      return;
    }

    await vacuum.command(duid, "find_me", null);
  }

  /**
   * Start washing the mop at the dock. Used by the HAP/Matter dock-wash
   * switch; only meaningful on washing-capable docks (isDockWashSupported).
   */
  async app_start_wash(duid) {
    await this.dockWashCommand(duid, "app_start_wash");
  }

  /** Stop an in-progress mop wash at the dock. */
  async app_stop_wash(duid) {
    await this.dockWashCommand(duid, "app_stop_wash");
  }

  async dockWashCommand(duid, command) {
    if (!this.isInited()) {
      this.log.warn("Adapter not inited. Command not executed.");
      return;
    }

    const vacuum = this.vacuums[duid];
    if (!vacuum) {
      this.log.warn(`${command}: unknown device ${duid}.`);
      return;
    }

    await vacuum.command(duid, command, null);
  }

  /**
   * Whether the device's dock can wash the mop. The featureSet bit from the
   * cloud home data is authoritative and available at discovery; the polled
   * dock_type (see deviceFeatures.processDockType) is the fallback for
   * devices whose featureSet does not carry the bit.
   */
  isDockWashSupported(duid) {
    try {
      const features = this.vacuums[duid]?.features?.getFeatureList?.();
      if (features && features.isWashThenChargeCmdSupported) {
        return true;
      }
    } catch (error) {
      this.log.debug(`isDockWashSupported: ${error}`);
    }

    const dockType = Number(
      this.getStateAsync(`Devices.${duid}.deviceStatus.dock_type`)?.val
    );
    return (
      Number.isFinite(dockType) &&
      !NON_MOP_WASHING_DOCK_TYPES.includes(dockType)
    );
  }

  /**
   * Localized label from the bundled i18n catalog selected by the `language`
   * option (loaded in startService). Falls back to the key itself so callers
   * always get a usable string.
   */
  getTranslation(key) {
    return (this.translations && this.translations[key]) || key;
  }

  /**
   * Set the cleaning motor parameters used by the Matter clean-mode mapping.
   * parameters: { fan_power?: number, water_box_mode?: number }
   * fan_power uses set_custom_mode (105 = suction off / mop only) and
   * water_box_mode uses set_water_box_custom_mode (200 = water off / vacuum only).
   */
  async setCleanModeParameters(duid, parameters) {
    if (!this.isInited()) {
      this.log.warn("Adapter not inited. Command not executed.");
      return;
    }

    const vacuum = this.vacuums[duid];
    if (!vacuum) {
      this.log.warn(`setCleanModeParameters: unknown device ${duid}.`);
      return;
    }

    // A Q10 has its own clean-mode data point next to suction and water.
    if (this.isQ10Device(duid)) {
      const write = b01Q10.encodeCleanMode(
        parameters && parameters.fan_power,
        parameters && parameters.water_box_mode
      );
      if (write) {
        await this.messageQueueHandler.sendQ10Write(
          duid,
          write.dp,
          write.value
        );
      }
      return;
    }

    if (parameters && parameters.fan_power !== undefined) {
      await vacuum.command(duid, "set_custom_mode", parameters.fan_power);
    }
    if (parameters && parameters.water_box_mode !== undefined) {
      await vacuum.command(
        duid,
        "set_water_box_custom_mode",
        parameters.water_box_mode
      );
    }
  }

  // A stop or dock from Apple Home takes over the robot: drop the remaining
  // items of a local scene run on it.
  async app_stop(duid) {
    this.sceneRunner.cancel(duid);
    await this.startCommand(duid, "app_stop", null);
  }

  async app_pause(duid) {
    await this.startCommand(duid, "app_pause", null);
  }

  isDockedOrDocking(duid) {
    const state = Number(this.getVacuumDeviceStatus(duid, "state"));
    return (
      DOCKED_OR_DOCKING_STATES.includes(state) ||
      (DOCK_WORK_STATES.includes(state) &&
        !(Number(this.getVacuumDeviceStatus(duid, "in_cleaning")) > 0))
    );
  }

  async app_charge(duid) {
    this.sceneRunner.cancel(duid);
    if (!this.isInited()) {
      throw new Error(
        "Cannot return to dock: the Roborock adapter is not initialized."
      );
    }
    if (!this.vacuums[duid]) {
      throw new Error(`Cannot return to dock: unknown device ${duid}.`);
    }
    // The generic command wrapper logs and swallows transport errors. Dock
    // actions need the actual result so a controller is not told they worked
    // while the command is still pending or has failed. Keep the existing
    // local/cloud fallback (and Q10 encoding) in the shared request queue.
    const turn = this.commandTurns.get(duid);
    for (let attempt = 0; ; attempt++) {
      const result = await this.messageQueueHandler.sendRequest(
        duid,
        "app_charge",
        []
      );
      if (
        result === "ok" ||
        (Array.isArray(result) && result.length === 1 && result[0] === "ok")
      ) {
        return;
      }

      // Some transports map a device error to an absent result. Do not
      // interpret that (or any unknown reply) as a successful dock command.
      // The robot answers like this while it is still stopping, so ask again
      // unless it is on its dock or on the way there. A request without any
      // answer has thrown above and is not repeated.
      const statusRead = await Promise.race([
        this.pollStatus(duid),
        sleep(DOCK_STATUS_WAIT),
      ]);
      if (statusRead && this.isDockedOrDocking(duid)) {
        return;
      }
      if (attempt >= DOCK_RETRY_DELAYS.length) {
        throw new Error("Return-to-dock command was not acknowledged.");
      }
      this.log.debug(
        `${duid} did not accept app_charge; asking again in ${DOCK_RETRY_DELAYS[attempt]} ms.`
      );
      await sleep(DOCK_RETRY_DELAYS[attempt]);
      if (!this.isInited() || this.commandTurns.get(duid) !== turn) {
        throw new Error(
          "Return-to-dock command was dropped: another command took over."
        );
      }
    }
  }

  /**
   * Named rooms for a device, from the segmentRoomNames cache populated by the
   * periodic get_room_mapping poll. Used by the Matter ServiceArea cluster.
   * Returns [{ segmentId, name }] sorted by segmentId; empty until the first
   * successful room-mapping poll (rooms must be named in the Roborock app).
   */
  getSegmentRooms(duid) {
    const rooms = (this.segmentRoomNames && this.segmentRoomNames[duid]) || {};

    return Object.keys(rooms)
      .map((segmentId) => ({
        segmentId: Number(segmentId),
        name: String(rooms[segmentId]),
      }))
      .filter((room) => Number.isFinite(room.segmentId))
      .sort((a, b) => a.segmentId - b.segmentId);
  }

  /**
   * The loaded floor map's mapFlag (get_status map_status >> 2), or null when
   * unknown or no map is loaded (63). Mirrors python-roborock current_map.
   */
  getCurrentMapFlag(duid) {
    const mapStatus = this.getLiveStatus(duid, "map_status");
    if (typeof mapStatus !== "number") {
      return null;
    }
    const mapFlag = mapStatus >> 2;
    return mapFlag === 63 ? null : mapFlag;
  }

  isMapDiscoveryRunning(duid) {
    return this._mapDiscoveryRunning.has(duid);
  }

  // While discovery or switchToMap has another floor map loaded, a clean
  // would run on the wrong map.
  assertNoMapSwitch(duid, command) {
    if (this.isMapDiscoveryRunning(duid)) {
      throw new Error(
        `${command}: ${duid} is switching floor maps. Try again in a minute.`
      );
    }
  }

  getMultiMapCachePath(duid) {
    return this.getPersistPath(`multimap.${duid}.json`);
  }

  loadMultiMapCache(duid) {
    if (this.multiMapData[duid]) {
      return this.multiMapData[duid];
    }
    let data = { maps: [], rooms: {} };
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.getMultiMapCachePath(duid), "utf8")
      );
      if (raw && Array.isArray(raw.maps) && raw.rooms) {
        data = raw;
      }
    } catch (error) {
      // No cache yet.
    }
    this.multiMapData[duid] = data;
    return data;
  }

  saveMultiMapCache(duid) {
    try {
      fs.writeFileSync(
        this.getMultiMapCachePath(duid),
        JSON.stringify(this.multiMapData[duid])
      );
    } catch (error) {
      this.log.warn(`Failed to save multi-map cache: ${error.message}`);
    }
  }

  /** Called by the get_room_mapping poll with the loaded map's rooms. */
  recordCurrentMapRooms(duid, names) {
    const mapFlag = this.getCurrentMapFlag(duid);
    if (mapFlag === null) {
      return;
    }
    const data = this.loadMultiMapCache(duid);
    if (JSON.stringify(data.rooms[mapFlag] || {}) !== JSON.stringify(names)) {
      data.rooms[mapFlag] = { ...names };
      this.saveMultiMapCache(duid);
    }
  }

  async requestRoomNames(duid) {
    const mappedRooms = await this.messageQueueHandler.sendRequest(
      duid,
      "get_room_mapping",
      []
    );
    const names = {};
    for (const mappedRoom of mappedRooms || []) {
      const roomName = this.roomIDs[mappedRoom[1]];
      if (roomName) {
        names[mappedRoom[0]] = roomName;
      }
    }
    return names;
  }

  /**
   * Refresh the saved floor-map list (get_multi_maps_list) and, when another
   * map's rooms were never read, run the discovery. V1 devices only.
   */
  async refreshMultiMaps(duid) {
    if (
      this.getVacuumDeviceInfo(duid, "pv") !== "1.0" ||
      this.isMapDiscoveryRunning(duid) ||
      !this.shouldPollMethod(duid, "get_multi_maps_list")
    ) {
      return;
    }
    let list;
    try {
      const result = await this.messageQueueHandler.sendRequest(
        duid,
        "get_multi_maps_list",
        []
      );
      list = Array.isArray(result) ? result[0] : result;
    } catch (error) {
      this.log.debug(`get_multi_maps_list failed: ${error && error.message}`);
      return;
    }
    const maps = ((list && list.map_info) || [])
      .filter((info) => typeof info.mapFlag === "number")
      .map((info) => ({
        mapFlag: info.mapFlag,
        name: String(info.name || `Map ${info.mapFlag + 1}`),
      }));
    const data = this.loadMultiMapCache(duid);
    const flags = new Set(maps.map((map) => map.mapFlag));
    if (JSON.stringify(data.maps) !== JSON.stringify(maps)) {
      data.maps = maps;
      // Drop rooms of maps that were deleted in the Roborock app.
      for (const flag of Object.keys(data.rooms)) {
        if (!flags.has(Number(flag))) {
          delete data.rooms[flag];
        }
      }
      this.saveMultiMapCache(duid);
    }
    // The loaded map's rooms come from the get_room_mapping poll; only maps
    // that were never read need the discovery.
    const current = this.getCurrentMapFlag(duid);
    const due =
      maps.length > 1 &&
      maps.some((map) => map.mapFlag !== current && !data.rooms[map.mapFlag]);
    if (due) {
      await this.discoverMultiMapRooms(duid);
    }
  }

  /**
   * Learn the other floor maps' rooms. The firmware only reports rooms for the
   * loaded map, so — like python-roborock's HomeTrait.discover_home — each map
   * not read yet is loaded in turn (load_multi_map), its rooms read, and the
   * original map loaded again last. Only runs while the robot is on its dock;
   * the robot does not move, the map selection merely changes for a few
   * seconds. Each map is tried once: one without named rooms, or that did not
   * load, is published as a whole floor until its rooms are read while it is
   * loaded (the get_room_mapping poll, or switchToMap for a clean).
   */
  async discoverMultiMapRooms(duid) {
    const state = this.getVacuumDeviceStatus(duid, "state");
    if (!DOCKED_STATES.includes(state)) {
      this.log.debug(
        `Multi-map discovery postponed: vacuum not on its dock (state ${state}).`
      );
      return;
    }
    const original = this.getCurrentMapFlag(duid);
    const data = this.loadMultiMapCache(duid);
    if (original === null || !data.maps.some((m) => m.mapFlag === original)) {
      this.log.debug("Multi-map discovery postponed: loaded map unknown.");
      return;
    }
    this._mapDiscoveryRunning.add(duid);
    this.log.info(
      `Multi-map discovery: reading rooms of ${data.maps.length} floor map(s); restoring map ${original} afterwards.`
    );
    let switched = false;
    try {
      for (const map of data.maps) {
        if (map.mapFlag === original || data.rooms[map.mapFlag]) {
          continue;
        }
        // A clean started in between (a schedule on the robot): stop here.
        const now = this.getVacuumDeviceStatus(duid, "state");
        if (!DOCKED_STATES.includes(now)) {
          this.log.warn(
            `Multi-map discovery stopped: vacuum left its dock (state ${now}).`
          );
          break;
        }
        data.rooms[map.mapFlag] = {};
        switched = true;
        await this.loadMap(duid, map.mapFlag);
        let names = await this.requestRoomNames(duid);
        if (Object.keys(names).length === 0) {
          // The firmware can answer with an empty mapping right after a map
          // load; give it longer once.
          await sleep(7000);
          names = await this.requestRoomNames(duid);
        }
        this.log.info(
          `Multi-map discovery: '${map.name}' has ${Object.keys(names).length} named room(s).`
        );
        data.rooms[map.mapFlag] = names;
      }
    } catch (error) {
      this.log.error(`Multi-map discovery failed: ${error && error.message}`);
    } finally {
      try {
        if (switched) {
          await this.loadMap(duid, original);
        }
        data.rooms[original] = await this.requestRoomNames(duid);
      } catch (error) {
        this.log.error(
          `Multi-map discovery could not restore map ${original} (${error && error.message}); select the right floor in the Roborock app.`
        );
      }
      this._mapDiscoveryRunning.delete(duid);
      this.saveMultiMapCache(duid);
    }
  }

  /**
   * Load a saved floor map (load_multi_map) and wait until get_status reports
   * it loaded. Throws when it is not loaded after about 12 s.
   */
  async loadMap(duid, mapFlag) {
    await this.messageQueueHandler.sendRequest(duid, "load_multi_map", [
      mapFlag,
    ]);
    for (let attempt = 0; attempt < 4; attempt++) {
      await sleep(3000);
      await this.pollStatus(duid);
      if (this.getCurrentMapFlag(duid) === mapFlag) {
        return;
      }
    }
    throw new Error(`map ${mapFlag} did not load`);
  }

  /**
   * Make sure a saved floor map is loaded before a room clean on it, loading
   * it when another one is, like a Roborock scene that switches maps. Maps
   * are only switched while the robot is on its dock. Returns the loaded
   * map's { segmentId: name } as the vacuum reports it now, so the caller can
   * check the rooms it is about to clean; throws when the switch did not
   * take.
   */
  async switchToMap(duid, mapFlag) {
    await this.pollStatus(duid);
    if (this.isMapDiscoveryRunning(duid)) {
      throw new Error("multi-map discovery is running");
    }
    if (this.getCurrentMapFlag(duid) !== mapFlag) {
      const state = this.getVacuumDeviceStatus(duid, "state");
      if (!DOCKED_STATES.includes(state)) {
        throw new Error(
          `vacuum is not on its dock (state ${state}); not switching maps`
        );
      }
      this._mapDiscoveryRunning.add(duid);
      try {
        await this.loadMap(duid, mapFlag);
      } finally {
        this._mapDiscoveryRunning.delete(duid);
      }
    }
    const names = await this.requestRoomNames(duid);
    this.segmentRoomNames[duid] = names;
    // Rooms renamed or re-divided since they were cached are published on
    // the next update, so a refused clean works when tried again.
    this.recordCurrentMapRooms(duid, names);
    return names;
  }

  /**
   * Every floor map and its rooms for the Matter ServiceArea cluster:
   * { currentMapFlag, maps: [{ mapFlag, name }], rooms: [{ mapFlag,
   * segmentId, name }] }. The loaded map's rooms come from the live
   * get_room_mapping cache, the other maps' from the discovery cache.
   * currentMapFlag is null while the loaded map is unknown (no fresh status).
   */
  getMultiMapAreas(duid) {
    const data = this.loadMultiMapCache(duid);
    const currentMapFlag = this.getCurrentMapFlag(duid);
    if (data.maps.length < 2) {
      // Single-map robot, or map list not read yet: publish the loaded map's
      // rooms alone, as before.
      const mapFlag = currentMapFlag === null ? 0 : currentMapFlag;
      return {
        currentMapFlag: mapFlag,
        maps: [{ mapFlag, name: "Map" }],
        rooms: this.getSegmentRooms(duid).map((room) => ({ mapFlag, ...room })),
      };
    }
    const rooms = [];
    for (const map of data.maps) {
      const names =
        map.mapFlag === currentMapFlag
          ? (this.segmentRoomNames && this.segmentRoomNames[duid]) || {}
          : data.rooms[map.mapFlag];
      for (const segmentId of Object.keys(names || {}).sort((a, b) => a - b)) {
        rooms.push({
          mapFlag: map.mapFlag,
          segmentId: Number(segmentId),
          name: String(names[segmentId]),
        });
      }
    }
    // Every map is published, even one without named rooms: the Matter
    // accessory adds a whole-floor area to each.
    return { currentMapFlag, maps: [...data.maps], rooms };
  }

  /**
   * Clean specific rooms (segments). segmentIds is an array of segment ids as
   * reported by get_room_mapping. Used by the Matter ServiceArea cluster.
   */
  async app_segment_clean(duid, segmentIds, repeat = 1) {
    if (!this.isInited()) {
      this.log.warn("Adapter not inited. Command not executed.");
      return;
    }

    if (!this.vacuums[duid]) {
      this.log.warn(`app_segment_clean: unknown device ${duid}.`);
      return;
    }

    const segments = (segmentIds || [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id));
    if (segments.length === 0) {
      this.log.warn(`app_segment_clean: no valid segment ids for ${duid}.`);
      return;
    }
    this.assertNoMapSwitch(duid, "app_segment_clean");
    this.takeTurn(duid);

    await this.messageQueueHandler.sendRequest(duid, "app_segment_clean", [
      { segments: segments, repeat: repeat },
    ]);
  }

  /**
   * Resume a paused segment (room) clean. app_start would restart a full
   * clean instead, so the Matter Resume command uses this for segment cleans.
   */
  async resume_segment_clean(duid) {
    if (!this.isInited()) {
      this.log.warn("Adapter not inited. Command not executed.");
      return;
    }

    if (!this.vacuums[duid]) {
      this.log.warn(`resume_segment_clean: unknown device ${duid}.`);
      return;
    }
    this.takeTurn(duid);

    await this.messageQueueHandler.sendRequest(
      duid,
      "resume_segment_clean",
      []
    );
  }

  /**
   * Motor capabilities used by the Matter clean-mode mapping. Values follow
   * the V1 protocol shared by the supported models (fan 101-105, water
   * 200-203); mopSupported comes from the per-model feature list so mop-less
   * vacuums do not advertise mop modes.
   */
  getCleanModeCapabilities(duid) {
    let mopSupported = true;
    let waterSlide = false;

    try {
      const features = this.vacuums[duid]?.features?.getFeatureList?.();
      if (features && typeof features.isWaterBoxSupported === "boolean") {
        mopSupported = features.isWaterBoxSupported;
      }
      waterSlide = !!(features && features.isWaterSlideModeSupported);
    } catch (error) {
      this.log.debug(`getCleanModeCapabilities: ${error}`);
    }

    // Water-slide models (the Qrevo Edge 2 / a298, the P30 Pro / a306, ...)
    // do not use the classic 200-203 water levels: they keep 200 = Off but
    // report and accept 220 + a slider position (1-30), so writing the
    // classic default 202 would be rejected by the device. 233 lies in the
    // app's "Medium" range. The feature bit finds them; the a298 is also
    // listed by model in case its home data lacks the bit. The sibling
    // Qrevo Edge (a187) still uses the classic values.
    const model = this.getProductAttribute(duid, "model");
    const usesBandedWaterLevels =
      waterSlide || model === "roborock.vacuum.a298";

    return {
      fanOff: 105,
      fanDefault: 102,
      waterOff: 200,
      waterDefault: usesBandedWaterLevels ? 233 : 202,
      mopSupported: mopSupported,
    };
  }

  // Whether the battery is charging, given a known charge_status. On robots
  // with off-peak charging, 0 while on the charger (state 8) means "waiting
  // for off-peak power"; other robots report 0 while they charge, too.
  isBatteryCharging(duid, chargeStatus, state) {
    if (Number(chargeStatus) !== 0) {
      return true;
    }
    if (Number(state) !== 8) {
      return false;
    }

    const features = this.vacuums[duid]?.features?.getFeatureList?.();
    return !(features && features.isSupportedValleyElectricity);
  }

  async getStatus(duid) {
    try {
      await this.vacuums[duid].getParameter(duid, "get_status", "state");
    } catch (error) {
      this.catchError(error, "getStatus", duid);
    }
  }

  getProductData(productId) {
    const homedata = this.getParsedHomeData();

    if (homedata) {
      return (homedata.products || []).find(
        (product) => product.id == productId
      );
    }
  }

  getVacuumDeviceData(duid) {
    return this.getAllHomeDevices().find((device) => device.duid == duid);
  }

  getVacuumSchemaId(duid, code) {
    const productId = this.getVacuumDeviceInfo(duid, "productId");
    const product = this.getProductData(productId);

    if (product) {
      const schema = product.schema;
      const schemaId = schema.find((schema) => schema.code == code);

      if (schemaId) {
        return schemaId.id;
      }
    }

    return null;
  }

  getVacuumDeviceInfo(duid, property) {
    const device = this.getVacuumDeviceData(duid);

    if (device) {
      return device[property];
    } else {
      return "";
    }
  }

  // Poll get_status, the device's own status report. V1 devices only (B01
  // devices use a different method set). The HomeData deviceStatus snapshot
  // is a cloud-side copy that can lag behind the device, and older products'
  // schemas lack fields such as charge_status. python-roborock polls
  // get_status for V1 status as well. Returns whether the status was read.
  async pollStatus(duid) {
    if (this.getVacuumDeviceInfo(duid, "pv") !== "1.0") {
      return false;
    }

    if (!this.shouldPollMethod(duid, "get_status")) {
      this.log.debug(
        `Skipping get_status for ${duid}; backing off after repeated timeouts.`
      );
      return false;
    }

    try {
      const result = await this.messageQueueHandler.sendRequest(
        duid,
        "get_status",
        []
      );
      const status = Array.isArray(result) ? result[0] : result;
      this.recordLiveStatus(duid, status);
      return !!status && typeof status === "object";
    } catch (error) {
      this.catchError(error, "get_status", duid);
      return false;
    }
  }

  // Resolve an error, like tapping "Resolved" in the Roborock app. Some
  // errors (dock errors such as water_empty) stay latched until resolved,
  // even after the cause is fixed. Without an explicit code this resolves
  // the current dock error, falling back to the robot error, and sends
  // nothing when neither is set. Returns whether a resolve was sent; throws
  // when the request fails. Mirrors python-roborock (the firmware rejects
  // array params, so the code goes in a dict).
  async resolveError(duid, errorCode) {
    if (!this.isInited()) {
      throw new Error("Adapter not inited.");
    }
    if (!this.vacuums[duid]) {
      throw new Error(`resolve_error: unknown device ${duid}.`);
    }
    if (this.getVacuumDeviceInfo(duid, "pv") !== "1.0") {
      throw new Error(`resolve_error is not supported by device ${duid}.`);
    }

    if (errorCode === undefined) {
      await this.pollStatus(duid);
      errorCode =
        Number(this.getVacuumDeviceStatus(duid, "dock_error_status")) ||
        Number(this.getVacuumDeviceStatus(duid, "error_code")) ||
        0;
      if (!errorCode) {
        this.log.info(`No error to resolve on ${duid}.`);
        return false;
      }
    }

    this.log.info(`Resolving error ${errorCode} on ${duid}.`);
    await this.messageQueueHandler.sendRequest(duid, "resolve_error", {
      error_code: errorCode,
    });
    await this.pollStatus(duid);
    return true;
  }

  // Remaining consumable life from get_consumable work times (seconds),
  // rounded like the Roborock app. Recorded as live status, so it is served
  // before the HomeData snapshot, and pushed to the accessories, which do not
  // see a HomeData refresh while the cloud is down.
  recordConsumables(duid, consumables) {
    if (!consumables || typeof consumables !== "object") {
      return;
    }

    const ratedHours = this.getConsumableRatedHours(duid);
    const life = {};
    for (const [name, hours] of Object.entries(ratedHours)) {
      const workTime = consumables[`${name}_work_time`];
      if (typeof workTime === "number") {
        life[`${name}_life`] = Math.max(
          0,
          Math.round(100 - (workTime / (hours * 3600)) * 100)
        );
      }
    }
    if (Object.keys(life).length === 0) {
      return;
    }

    this.recordLiveStatus(duid, life);
    if (this.deviceNotify) {
      this.deviceNotify("LocalMessage", life, duid);
    }
  }

  // Record named status fields (a get_status result) as live status.
  recordLiveStatus(duid, status) {
    if (!duid || !status || typeof status !== "object") {
      return;
    }

    const now = Date.now();
    const fields = this.liveStatus.get(duid) || {};
    for (const [field, value] of Object.entries(status)) {
      if (typeof value === "number") {
        fields[field] = { value, at: now };
      }
    }
    this.liveStatus.set(duid, fields);
  }

  // Record a status broadcast, which carries schema ids instead of get_status
  // field names (python-roborock RoborockDataProtocol).
  recordStatusBroadcast(duid, dps) {
    if (!dps || typeof dps !== "object") {
      return;
    }

    const status = {};
    for (const [dpsId, field] of Object.entries(DPS_STATUS_FIELDS)) {
      if (dps[dpsId] !== undefined) {
        status[field] = dps[dpsId];
      }
    }
    this.recordLiveStatus(duid, status);
  }

  // Rated consumable life in hours for a robot's model.
  getConsumableRatedHours(duid) {
    const model = this.getProductAttribute(duid, "model");
    return CONSUMABLE_LIFE_HOURS[model] || CONSUMABLE_LIFE_HOURS.default;
  }

  // A Q10-series robot (protocol B01, model ss*); see lib/b01Q10.js.
  isQ10Device(duid) {
    const device = this.getVacuumDeviceData(duid);
    if (!device || device.pv !== "B01") {
      return false;
    }
    const products = this.products || this.getParsedHomeData()?.products || [];
    const product = products.find((product) => product.id == device.productId);
    return b01Q10.isQ10Model(device.pv, product && product.model);
  }

  describeRobot(duid) {
    const name = this.vacuums[duid] && this.vacuums[duid].name;
    return name ? `${name} (${duid})` : duid;
  }

  // Log a Q10 notice at info level once per run.
  noteQ10Once(key, message) {
    if (this.q10Notices.has(key)) {
      return;
    }
    this.q10Notices.add(key);
    this.log.info(message);
  }

  // Ask a Q10 to push its full status and its current map (dpRequestDps): it
  // has no status read. A request that brings nothing back from the robot
  // within 10 s counts toward the stalled-cloud-session check, as a timed-out
  // V1 cloud request does, unless countStall is false (the map view asks
  // more often than the status poll and must not add to that check).
  // Nothing is sent while the robot is offline.
  async requestQ10Status(duid, { countStall = true } = {}) {
    const requestedAt = Date.now();
    try {
      await this.messageQueueHandler.sendQ10Write(
        duid,
        b01Q10.DP.REQUEST_DPS,
        {}
      );
    } catch (error) {
      this.log.debug(
        `Status request for ${this.describeRobot(duid)} was not sent: ${(error && error.message) || "no cloud connection"}`
      );
      return;
    }

    this.noteQ10Once(
      `status:${duid}`,
      `${this.describeRobot(duid)} is a Q10-series robot. It is controlled over the Roborock cloud and has no status read, so the plugin asks it to push its status every ${this.updateInterval} s and follows what it pushes.`
    );

    if (!countStall) {
      return;
    }
    const timer = this.setTimeout(() => {
      if ((this.q10LastMessageAt.get(duid) || 0) < requestedAt) {
        this.log.debug(
          `${this.describeRobot(duid)} pushed nothing within 10 s of a status request.`
        );
        this.recordCloudTimeout();
      }
    }, 10000);
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
  }

  // A Q10 data point push (protocol 102). It is folded into what the robot
  // pushed before, translated to V1 status fields, recorded as live status
  // and passed to the accessories.
  handleQ10Push(duid, dps) {
    if (!dps || typeof dps !== "object") {
      return;
    }

    this.q10LastMessageAt.set(duid, Date.now());
    const previous = this.q10Dps.get(duid) || {};
    const pushed = b01Q10.flattenDps(dps);
    const merged = { ...previous, ...pushed };
    // dpFault keeps its value after an error is cleared. Once the robot
    // leaves the error state, forget it, so a later error is not reported
    // with the old fault before the robot pushes the new one.
    const fault = String(b01Q10.DP.FAULT);
    const state = String(b01Q10.DP.STATUS);
    if (
      Number(previous[state]) === 12 &&
      Number(merged[state]) !== 12 &&
      pushed[fault] === undefined
    ) {
      delete merged[fault];
    }
    this.q10Dps.set(duid, merged);

    const { status, unknownState, unmappedFault } = b01Q10.toV1Status(merged, {
      ratedHours: this.getConsumableRatedHours(duid),
    });
    this.log.debug(
      `Q10 push from ${duid}: ${JSON.stringify(dps)} -> ${JSON.stringify(status)}`
    );

    if (unknownState !== undefined) {
      this.noteQ10Once(
        `state:${duid}:${unknownState}`,
        `${this.describeRobot(duid)} reports state ${unknownState}, which the plugin does not know yet; Apple Home keeps the previous state. Please report it in the plugin's GitHub issues.`
      );
    }
    if (unmappedFault !== undefined) {
      this.noteQ10Once(
        `fault:${duid}:${unmappedFault}`,
        `${this.describeRobot(duid)} reports fault ${unmappedFault} (${b01Q10.describeFault(unmappedFault)}), which has no Apple Home equivalent; check the Roborock app.`
      );
    }

    if (Object.keys(status).length === 0) {
      return;
    }
    this.recordLiveStatus(duid, status);
    if (this.deviceNotify) {
      this.deviceNotify("CloudMessage", status, duid);
    }
  }

  // A Q10 map or cleaning-path packet (protocol 301). The current map carries
  // the room list, which feeds the Matter rooms and room cleaning; both are
  // kept for the settings page's map view.
  handleQ10MapPacket(duid, payload) {
    this.q10LastMessageAt.set(duid, Date.now());
    const marker = payload.subarray(0, 2).toString("hex");
    this.keepQ10MapPacket(duid, marker, payload);
    let map;
    try {
      map = b01Q10.parseMapRooms(payload);
    } catch (error) {
      this.log.debug(
        `Q10 map packet ${marker} from ${duid} (${payload.length} bytes) could not be read: ${error.message}`
      );
      return;
    }

    this.log.debug(
      `Q10 protocol 301 packet ${marker} from ${duid} (${payload.length} bytes)${map ? ` with ${map.rooms.length} room(s)` : ""}.`
    );
    if (!map) {
      return;
    }

    const names = {};
    for (const room of map.rooms) {
      names[room.id] = room.name;
    }
    if (
      JSON.stringify(this.segmentRoomNames[duid] || null) ===
      JSON.stringify(names)
    ) {
      return;
    }

    this.segmentRoomNames[duid] = names;
    this.log.info(
      `Rooms of ${this.describeRobot(duid)}: ${map.rooms.map((room) => `${room.name} (${room.id})`).join(", ") || "none, the map is not divided into rooms"}.`
    );
    if (this.deviceNotify) {
      this.deviceNotify("CloudMessage", {}, duid);
    }
  }

  keepQ10MapPacket(duid, marker, payload) {
    const packets = this.q10MapPackets.get(duid) || {
      map: null,
      calibratedMap: null,
      trace: null,
      mapAt: 0,
      traceAt: 0,
    };
    if (marker === "0101") {
      packets.map = Buffer.from(payload);
      packets.mapAt = Date.now();
      // Origin x/y (s16 BE at 11 and 13) of 0, 0 marks a keepalive.
      if (
        payload.length >= 15 &&
        (payload.readInt16BE(11) !== 0 || payload.readInt16BE(13) !== 0)
      ) {
        packets.calibratedMap = packets.map;
      }
    } else if (marker === "0201") {
      packets.trace = Buffer.from(payload);
      packets.traceAt = Date.now();
    } else {
      return;
    }
    this.q10MapPackets.set(duid, packets);
  }

  /**
   * What a Q10 pushed for its map: the latest map and path packets (null
   * until pushed) and its no-go zone and virtual wall data points (base64,
   * undefined until pushed). requestQ10Status asks for a fresh map.
   */
  getQ10MapData(duid) {
    const packets = this.q10MapPackets.get(duid) || {};
    const dps = this.q10Dps.get(duid) || {};
    return {
      map: packets.map || null,
      calibratedMap: packets.calibratedMap || null,
      trace: packets.trace || null,
      mapAt: packets.mapAt || 0,
      traceAt: packets.traceAt || 0,
      zones: dps[String(b01Q10.DP.RESTRICTED_ZONE_UP)],
      walls: dps[String(b01Q10.DP.VIRTUAL_WALL_UP)],
    };
  }

  /**
   * A V1 robot's current map (get_map_v1), decrypted and decompressed, or
   * null when the robot answers with something else (it says "retry" while
   * busy). Always asked over the cloud: the answer is encrypted for this
   * client's MQTT session.
   */
  async getMapV1(duid) {
    const answer = await this.messageQueueHandler.sendRequest(
      duid,
      "get_map_v1",
      [],
      true
    );
    return Buffer.isBuffer(answer) ? answer : null;
  }

  // A live status field, or undefined when unknown or stale. Values older
  // than three poll intervals (polling stops while a device is offline) fall
  // back to the HomeData snapshot.
  getLiveStatus(duid, property) {
    const fields = this.liveStatus.get(duid);
    const field = fields && fields[property];
    if (!field || Date.now() - field.at > this.updateInterval * 3 * 1000) {
      return undefined;
    }
    return field.value;
  }

  getVacuumDeviceStatus(duid, property) {
    const liveValue = this.getLiveStatus(duid, property);
    if (liveValue !== undefined) {
      return liveValue;
    }

    // A Q10's HomeData snapshot holds its own data points, in its own units.
    if (this.isQ10Device(duid)) {
      const device = this.getVacuumDeviceData(duid);
      const { status } = b01Q10.toV1Status(
        b01Q10.flattenDps(device && device.deviceStatus),
        { ratedHours: this.getConsumableRatedHours(duid) }
      );
      return status[property] !== undefined ? status[property] : "";
    }

    const propertyID = this.getVacuumSchemaId(duid, property);

    if (propertyID == null) {
      return "";
    }

    const device = this.getVacuumDeviceData(duid);

    if (
      device &&
      device.deviceStatus &&
      device.deviceStatus[propertyID] != undefined
    ) {
      return device.deviceStatus[propertyID];
    }

    return "";
  }

  getVacuumList() {
    return this.getAllHomeDevices();
  }

  setDeviceNotify(callback) {
    this.deviceNotify = callback;
  }
}

module.exports = { Roborock };

////////////////////////////////////////////////////////////////////////////////////////////////////
