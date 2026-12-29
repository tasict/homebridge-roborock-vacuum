"use strict";

const mqtt = require("mqtt");
const crypto = require("crypto");
const zlib = require("zlib");
const { forLog } = require("./redact");
const { MapResponseParts, isAnswerForEndpoint } = require("./mapResponseParts");

// Protocol 301 header (little-endian): endpoint(15, NUL-padded)
// unknown(1) id(2) unknown(6). Returns null when the payload is too short to
// carry one: B01 Q10 robots (roborock.vacuum.ss07) push their own binary map
// and live-trace packets on protocol 301, and an empty trace is 14 bytes.
function parse301Header(payload) {
  if (payload.length < 24) {
    return null;
  }
  return {
    endpoint: payload.toString("utf8", 0, 15).replace(/\0+$/, ""),
    id: payload.readUInt16LE(16),
  };
}

// Photo chunk header: "ROBOROCK"(8) id(1).
function parsePhotoHeader(payload) {
  return { id: payload.readUInt8(8) };
}

let mqttUser;
let mqttPassword;
let client;
let endpoint;
let rriot;

class roborock_mqtt_connector {
  constructor(adapter) {
    this.adapter = adapter;

    this.connected = false;
    // Photo gzip reassembly state. Previously module-global (shared across
    // devices and leaked when the second chunk never arrived).
    this.photoGzipChunks = [];
    this.photoChunkID = 0;
    this.mapParts = new MapResponseParts();
  }

  async initUser(userdata) {
    this.stopped = false;
    rriot = userdata.rriot;

    endpoint = this.md5bin(rriot.k).subarray(8, 14).toString("base64"); // Could be a random but rather static string. The app generates it on first run.
    mqttUser = this.md5hex(rriot.u + ":" + rriot.k).substring(2, 10);
    mqttPassword = this.md5hex(rriot.s + ":" + rriot.k).substring(16);
    client = mqtt.connect(rriot.r.m, {
      clientId: mqttUser,
      username: mqttUser,
      password: mqttPassword,
      keepalive: 30,
      // Subscribe after every CONNACK and wait for its SUBACK below.
      resubscribe: false,
    });
  }

  async initMQTT_Subscribe() {
    // If the connection is not up within 30s, just log it. The mqtt client
    // keeps reconnecting on its own; calling into the adapter here used to
    // throw (restart() does not exist) and crash the whole process.
    const timeout = setTimeout(() => {
      this.adapter.log.warn(
        "MQTT connection not established within 30 seconds. " +
          "Will keep retrying in the background."
      );
    }, 30000);

    client.on("connect", (result) => {
      if (typeof result != "undefined") {
        this.subscribeAndMarkConnected(timeout, `client.on("connect")`);
      }
      this.adapter.log.debug(
        `MQTT connection connected ${JSON.stringify(result)}.`
      );
    });

    client.on("error", (result) => {
      this.adapter.catchError(
        `MQTT connection error: ${result}`,
        `client.on("error")`
      );

      this.connected = false;
    });

    client.on("close", () => {
      this.adapter.log.info(`MQTT connection close.`);

      this.connected = false;
    });

    client.on("reconnect", (error) => {
      this.connected = false;
      if (error) {
        this.adapter.catchError(
          `Failed to reconnect to MQTT server.`,
          `mqtt client reconnect`
        );
      }
      this.adapter.log.info(`MQTT connection reconnect.`);
    });

    client.on("offline", (result) => {
      this.adapter.catchError(
        `MQTT connection offline: ${result}`,
        `client.on("offline")`
      );

      this.connected = false;
    });
  }

  // The connection only counts as healthy once the device-topic subscription
  // is granted: a connected broker session with a failed subscribe can never
  // deliver a response, and reporting it as connected would suppress the
  // local-connection fallback. Note the broker signals a rejected
  // subscription via qos 128 in the grant, not via err.
  subscribeAndMarkConnected(connectTimeout, context) {
    const subscribingClient = client;
    if (!subscribingClient.connected) {
      this.connected = false;
      return;
    }
    client.subscribe(`rr/m/o/${rriot.u}/${mqttUser}/#`, (err, granted) => {
      if (client !== subscribingClient || this.stopped) {
        return;
      }
      const rejected = !err && granted && granted[0] && granted[0].qos === 128;

      if (err || rejected) {
        this.connected = false;
        this.adapter.catchError(
          `Failed to subscribe to Roborock MQTT Server! Error: ${err}, granted: ${JSON.stringify(granted)}`,
          context
        );
        return;
      }

      if (!subscribingClient.connected || !granted || granted.length === 0) {
        return;
      }
      clearTimeout(connectTimeout);
      this.connected = true;
    });
  }

  async isArray(what) {
    return Object.prototype.toString.call(what) === "[object Array]";
  }

  getKnownDeviceDuids() {
    const knownDuids = new Set();

    if (this.adapter.localKeys instanceof Map) {
      for (const duid of this.adapter.localKeys.keys()) {
        knownDuids.add(duid);
      }
    }

    if (this.adapter.devices && Array.isArray(this.adapter.devices)) {
      for (const device of this.adapter.devices) {
        if (device && device.duid) {
          knownDuids.add(device.duid);
        }
      }
    }

    return knownDuids;
  }

  resolveDuidFromTopic(topic) {
    const topicSegments = topic
      .split("/")
      .filter((segment) => segment && segment.length > 0);
    if (topicSegments.length === 0) {
      return null;
    }

    const knownDuids = this.getKnownDeviceDuids();
    const topicTail = topicSegments[topicSegments.length - 1];

    if (knownDuids.has(topicTail)) {
      return topicTail;
    }

    for (let index = topicSegments.length - 2; index >= 0; index--) {
      if (knownDuids.has(topicSegments[index])) {
        return topicSegments[index];
      }
    }

    if (knownDuids.size === 0) {
      return topicTail;
    }

    return null;
  }

  // Settle the pending request a protocol 102 reply answers. A secure or
  // photo request (get_map_v1, get_photo) is first acknowledged with "ok"
  // and gets its data with protocol 300/301, so that "ok" is not its answer.
  // For every other request "ok" (sent as "ok" or ["ok"]) is the answer.
  resolveResponse(dps) {
    const pending = this.adapter.pendingRequests.get(dps.id);
    const isAck =
      dps.result === "ok" ||
      (Array.isArray(dps.result) && dps.result[0] === "ok");
    if (!pending || (pending.awaitsPayload && isAck)) {
      return;
    }

    this.adapter.clearTimeout(pending.timeout);
    this.adapter.pendingRequests.delete(dps.id);
    pending.resolve(dps.result);
  }

  // Decrypt and decompress a map answer (one protocol 301 message, or the
  // parts of one put back together) and settle the request it answers. The
  // 24-byte header names this client's endpoint and the request id; the rest
  // is AES-128-CBC with the client's nonce and a zero IV, then gzip.
  decodeMapAnswer(duid, payload) {
    const header = parse301Header(payload.subarray(0, 24));
    if (!header || !isAnswerForEndpoint(payload, endpoint)) {
      this.adapter.log.debug(
        `Ignoring protocol 301 message for ${duid} (${payload.length} bytes); it is not a map response to this client.`
      );
      return;
    }
    // Clients that derive the endpoint from the account (this plugin, Home
    // Assistant) share it, so the answer may be for another one, encrypted
    // with a key this client does not have. Late answers end here, too.
    if (!this.adapter.pendingRequests.has(header.id)) {
      this.adapter.log.debug(
        `Ignoring map response ${header.id} for ${duid}; no request is waiting for it.`
      );
      return;
    }

    let decrypted;
    try {
      const decipher = crypto.createDecipheriv(
        "aes-128-cbc",
        this.adapter.nonce,
        Buffer.alloc(16, 0)
      );
      decrypted = Buffer.concat([
        decipher.update(payload.subarray(24)),
        decipher.final(),
      ]);
    } catch (error) {
      this.adapter.log.warn(
        `Failed to decrypt the map response ${header.id} for ${duid}: ${error.message}`
      );
      return;
    }

    // Map payloads can be large; decompress off the event loop.
    zlib.gunzip(decrypted, (error, decompressed) => {
      if (error) {
        this.adapter.log.error(
          `Failed to gunzip protocol 301 payload for ${duid}: ${error.message}`
        );
        return;
      }

      if (this.adapter.pendingRequests.has(header.id)) {
        const { resolve, timeout } = this.adapter.pendingRequests.get(
          header.id
        );
        this.adapter.clearTimeout(timeout);
        this.adapter.pendingRequests.delete(header.id);
        this.adapter.log.debug(
          `Cloud message with protocol 301 and id ${header.id} received.`
        );
        resolve(decompressed);
      }
    });
  }

  // Q10 robots push data points on protocol 102 and map packets on protocol
  // 301, neither in the V1 layout handled in initMQTT_Message (see
  // lib/b01Q10.js).
  handleQ10Message(duid, data) {
    if (data.protocol == 301) {
      this.adapter.handleQ10MapPacket(duid, data.payload);
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(data.payload.toString("utf8"));
    } catch (error) {
      this.adapter.log.debug(
        `Unreadable Q10 message from ${duid}: ${error.message}`
      );
      return;
    }
    if (parsed && parsed.dps && typeof parsed.dps === "object") {
      this.adapter.handleQ10Push(duid, parsed.dps);
    }
  }

  async initMQTT_Message() {
    this.adapter.log.info(`MQTT initialized`);

    client.on("message", (topic, message) => {
      try {
        const duid = this.resolveDuidFromTopic(topic);
        if (!duid) {
          this.adapter.log.debug(
            `Skipping MQTT message with unmatched topic '${topic}'.`
          );
          return;
        }

        if (typeof this.adapter.noteCloudMessage === "function") {
          this.adapter.noteCloudMessage();
        }

        const data = this.adapter.message._decodeMsg(message, duid);
        if (!data) {
          return;
        }

        if (
          (data.protocol == 102 || data.protocol == 301) &&
          typeof this.adapter.isQ10Device === "function" &&
          this.adapter.isQ10Device(duid)
        ) {
          this.handleQ10Message(duid, data);
          return;
        }
        // this.adapter.log.debug(`MESSAGE RECEIVED for duid ${duid} with key: ${this.adapter.localKeys.get(duid)} data: ${JSON.stringify(data)} raw: ${JSON.stringify(mqttMessageParser.parse(message))} message: ${message}`);
        // this.adapter.log.debug(`MESSAGE RECEIVED for duid ${duid} with key: ${this.adapter.localKeys.get(duid)} data: ${JSON.stringify(data.toString("hex"))} message: ${message}`);
        // this.adapter.log.debug(`MESSAGE RECEIVED for duid ${duid} with key: ${this.adapter.localKeys.get(duid)} data: ${JSON.stringify(data)}`);

        // this.adapter.log.debug("Protocol: " + data.protocol);
        if (data.protocol == 102) {
          const parsedPayload = JSON.parse(data.payload);
          let dps;
          if (typeof parsedPayload.dps["102"] != "undefined") {
            dps = JSON.parse(parsedPayload.dps["102"]);
          } else if (typeof parsedPayload.dps["10001"] != "undefined") {
            if (typeof parsedPayload.dps["10001"] == "string") {
              dps = JSON.parse(parsedPayload.dps["10001"]);
            } else {
              dps = parsedPayload.dps["10001"];
            }
          } else {
            dps = parsedPayload.dps;
          }

          if (dps.id !== undefined) {
            this.adapter.log.debug(
              `Cloud message with protocol 102 and id ${dps.id} received. Result: ${forLog(dps.result)}`
            );
            if (this.adapter.deviceNotify) {
              this.adapter.deviceNotify("CloudMessage", dps.result, duid);
            }
          } else {
            this.adapter.log.debug(
              `Cloud message with protocol 102 received. Result: ${forLog(String(data.payload))}`
            );

            if (typeof this.adapter.recordStatusBroadcast === "function") {
              this.adapter.recordStatusBroadcast(duid, dps);
            }

            if (this.adapter.deviceNotify !== undefined) {
              this.adapter.deviceNotify(
                "CloudMessage",
                JSON.parse(data.payload),
                duid
              );
            }
          }

          this.resolveResponse(dps);
          // protocol 300 seems to be for get_photo 0 only. get_photo 0 is for large images. 1 is for small images.
        } else if (data.protocol == 300) {
          if (data.payload.subarray(0, 8) == "ROBOROCK") {
            const photoData = parsePhotoHeader(data.payload);

            if (this.adapter.pendingRequests.has(photoData.id)) {
              this.adapter.log.debug(`First photo gzip chunk detected!`);

              this.photoGzipChunks = [data.payload.slice(56)];
              this.photoChunkID = photoData.id;
            }
          } else {
            // A part of a map answer split over several messages.
            const answer = this.mapParts.add(duid, data, endpoint);
            if (answer) {
              this.decodeMapAnswer(duid, answer);
            }
          }
        } else if (data.protocol == 301) {
          if (
            data.seq == 2 &&
            this.photoGzipChunks.length > 0 &&
            this.photoChunkID != 0
          ) {
            this.adapter.log.debug(`Second photo gzip chunk detected!`);
            this.photoGzipChunks.push(data.payload);

            if (this.adapter.pendingRequests.has(this.photoChunkID)) {
              const { resolve, timeout } = this.adapter.pendingRequests.get(
                this.photoChunkID
              );
              this.adapter.clearTimeout(timeout);
              this.adapter.pendingRequests.delete(this.photoChunkID);

              const finalPhotoGzip = Buffer.concat(this.photoGzipChunks);

              this.photoGzipChunks = [];
              this.photoChunkID = 0;

              resolve(finalPhotoGzip);
            } else {
              // The request already timed out; drop the buffered chunks so
              // they cannot accumulate.
              this.photoGzipChunks = [];
              this.photoChunkID = 0;
            }
          } else {
            if (data.payload.subarray(0, 8) == "ROBOROCK") {
              const photoData = parsePhotoHeader(data.payload);
              this.adapter.log.debug(
                `Cloud message with protocol 301 and photo id ${photoData.id} received.`
              );

              if (this.adapter.pendingRequests.has(photoData.id)) {
                const { resolve, timeout } = this.adapter.pendingRequests.get(
                  photoData.id
                );
                this.adapter.clearTimeout(timeout);
                this.adapter.pendingRequests.delete(photoData.id);
                this.adapter.log.debug(
                  `Cloud message with protocol 301 and photo id ${photoData.id} received.`
                );
                resolve(data.payload.slice(56));
              }
            } else {
              const answer = this.mapParts.add(duid, data, endpoint);
              if (answer) {
                this.decodeMapAnswer(duid, answer);
              } else {
                this.adapter.log.debug(
                  `Ignoring protocol 301 message for ${duid} (${data.payload.length} bytes) for now; it is not a whole map response to this client.`
                );
              }
            }
          }
        } else if (data.protocol == 500) {
          // 500 is for general information
          const dataString = data.payload.toString("utf8");
          let parsedData;

          try {
            parsedData = JSON.parse(dataString);
          } catch (error) {
            // If parsing fails, the data might be corrupted or in an unexpected format
            this.adapter.log.warn(
              `Unable to parse message for ${duid}. Error: ${error.message}. Data: ${dataString}`
            );
            return;
          }

          // Check if the device is online
          if (parsedData.online == false) {
            this.adapter.log.info(
              `Couldn't process message. The device ${duid} is offline.`
            );
          } else if (parsedData.online == true) {
            // this.adapter.log.info(`Device ${duid} is online.`);
          } else if (
            // Check for firmware update information
            parsedData.mqttOtaData
          ) {
            const otaStatus = parsedData.mqttOtaData.mqttOtaStatus?.status;
            const otaProgress =
              parsedData.mqttOtaData.mqttOtaProgress?.progress;

            if (otaStatus) {
              this.adapter.log.info(
                `Device ${duid} firmware update status: ${otaStatus}`
              );
            }

            if (otaProgress !== undefined) {
              this.adapter.log.info(
                `Device ${duid} firmware update progress: ${otaProgress}%`
              );
            }
          } else {
            // Received an unrecognized message
            this.adapter.log.warn(
              `Received an unrecognized message for ${duid}. Data: ${dataString}`
            );
          }
        } else {
          this.adapter.log.debug(
            `Received message with unknown protocol ${data.protocol} data: ${forLog(data)}.`
          );
        }
      } catch (error) {
        this.adapter.log.error(
          `client.on message failed for topic '${topic}': ${error.stack || error}`
        );
      }
    });
  }

  _encodeTimestamp(timestamp) {
    const hex = timestamp.toString(16).padStart(8, "0").split("");
    return [5, 6, 3, 7, 1, 2, 0, 4].map((idx) => hex[idx]).join("");
  }

  getEndpoint() {
    return endpoint;
  }

  sendMessage(duid, roborockMessage) {
    client.publish(`rr/m/i/${rriot.u}/${mqttUser}/${duid}`, roborockMessage, {
      qos: 1,
    });
  }

  isConnected() {
    return (
      this.connected && !!client && client.connected && !client.disconnecting
    );
  }

  // Tear down the cloud MQTT connection on service stop so no reconnect
  // loop or keepalive timer outlives the adapter.
  disconnectClient() {
    this.stopped = true;
    if (client) {
      try {
        client.end(true);
      } catch (error) {
        this.adapter.log.debug(`MQTT disconnect failed: ${error.message}`);
      }
      this.connected = false;
    }
  }

  async reconnectClient() {
    if (!client || this.stopped) {
      return;
    }
    if (this.reconnectPromise) {
      return this.reconnectPromise;
    }

    const reconnectingClient = client;
    this.connected = false;
    this.reconnectPromise = (async () => {
      try {
        this.adapter.log.info("Reconnecting mqtt client!");
        // A graceful end waits forever for unacknowledged QoS 1 packets when
        // the broker is offline. end() returns the client, not a promise.
        const closingStream = reconnectingClient.stream;
        // Offline MQTT.js may finish end() before the old transport closes.
        // Its late close event must run before a new connection is created.
        let closeTimer;
        let onClose;
        try {
          await new Promise((resolve, reject) => {
            let endFinished = false;
            let streamFinished = !closingStream || closingStream.closed;
            const finish = () => {
              if (endFinished && streamFinished) resolve();
            };
            if (!streamFinished) {
              onClose = () => {
                streamFinished = true;
                finish();
              };
              closingStream.once("close", onClose);
            }
            closeTimer = setTimeout(() => {
              reject(new Error("Timed out waiting for MQTT client to end"));
            }, 10000);
            closeTimer.unref?.();
            reconnectingClient.end(true, (error) => {
              if (error) reject(error);
              else {
                endFinished = true;
                finish();
              }
            });
          });
        } finally {
          clearTimeout(closeTimer);
          if (onClose) closingStream.removeListener("close", onClose);
        }
      } catch (error) {
        this.adapter.catchError(
          `Failed to reconnect with error: ${error}`,
          `reconnectClient`
        );
      }
      // Reconnect even when the shutdown failed or timed out: end() has
      // already set the client disconnecting, which stops MQTT.js from
      // reconnecting on its own, and the watchdog only restarts a session
      // that reports itself connected. An unfinished end() defers this
      // reconnect until it completes.
      if (client === reconnectingClient && !this.stopped) {
        reconnectingClient.reconnect();
      }
    })().finally(() => {
      this.reconnectPromise = null;
    });
    return this.reconnectPromise;
  }

  md5hex(str) {
    return crypto.createHash("md5").update(str).digest("hex");
  }

  md5bin(str) {
    return crypto.createHash("md5").update(str).digest();
  }
}

module.exports = {
  roborock_mqtt_connector,
};
