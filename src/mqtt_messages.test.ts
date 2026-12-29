import * as crypto from "crypto";
import * as zlib from "zlib";

jest.mock("mqtt", () => {
  const { EventEmitter } = require("events");
  return {
    connect: jest.fn(() => {
      const client = new EventEmitter();
      client.subscribe = jest.fn();
      client.publish = jest.fn();
      client.end = jest.fn();
      return client;
    }),
  };
});

const mqtt = require("mqtt");
const CRC32 = require("crc-32");
const { Roborock } = require("../roborockLib/roborockAPI");

const DUID = "d1";
const LOCAL_KEY = "0123456789abcdef";

/** A Roborock instance whose cloud MQTT client is a local EventEmitter. */
async function createApi() {
  const api = new Roborock({
    username: "user@example.com",
    log: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
  });
  api.localKeys = new Map([[DUID, LOCAL_KEY]]);

  mqtt.connect.mockClear();
  await api.rr_mqtt_connector.initUser({
    rriot: { u: "user", k: "key", s: "secret", r: { m: "mqtts://example" } },
  });
  await api.rr_mqtt_connector.initMQTT_Message();
  const client = mqtt.connect.mock.results[0].value;
  return { api, client };
}

/** Deliver a protocol 301 frame from the robot on its MQTT topic. */
async function deliver301(
  api: any,
  client: any,
  payload: Buffer,
  version: string
) {
  const timestamp = Math.floor(Date.now() / 1000);
  const frame = await api.message.buildRoborockMessage(
    DUID,
    301,
    timestamp,
    payload,
    { version }
  );
  client.emit("message", `rr/m/o/user/mqttuser/${DUID}`, frame);
}

/**
 * Deliver one part of a map answer: a V1 frame with the given protocol, seq
 * and random (the encryption only depends on the timestamp).
 */
async function deliverPart(
  api: any,
  client: any,
  part: { protocol: number; seq: number; random: number; timestamp: number },
  payload: Buffer
) {
  const frame = Buffer.from(
    await api.message.buildRoborockMessage(
      DUID,
      part.protocol,
      part.timestamp,
      payload,
      { version: "1.0" }
    )
  );
  frame.writeUInt32BE(part.seq, 3);
  frame.writeUInt32BE(part.random, 7);
  frame.writeUInt32BE(
    CRC32.buf(frame.subarray(0, frame.length - 4)) >>> 0,
    frame.length - 4
  );
  client.emit("message", `rr/m/o/user/mqttuser/${DUID}`, frame);
}

/** A map answer for request 42 as the robot encrypts it, header included. */
function mapAnswer(api: any, content: Buffer): Buffer {
  const header = Buffer.alloc(24);
  header.write(api.rr_mqtt_connector.getEndpoint(), 0, "utf8");
  header.writeUInt16LE(42, 16);
  const cipher = crypto.createCipheriv(
    "aes-128-cbc",
    api.nonce,
    Buffer.alloc(16, 0)
  );
  return Buffer.concat([
    header,
    cipher.update(zlib.gzipSync(content)),
    cipher.final(),
  ]);
}

/** A pending get_map_v1 request with id 42 and a promise of its answer. */
function pendingMap(api: any) {
  let answered: (value: Buffer) => void = () => undefined;
  const answer = new Promise<Buffer>((done) => (answered = done));
  const resolve = jest.fn((value: Buffer) => answered(value));
  api.pendingRequests.set(42, {
    resolve,
    reject: jest.fn(),
    timeout: setTimeout(() => undefined, 10000),
    awaitsPayload: true,
  });
  return { answer, resolve };
}

describe("cloud MQTT map answers in several parts", () => {
  const content = crypto.randomBytes(5000);

  function split(payload: Buffer, count: number): Buffer[] {
    const size = Math.ceil(payload.length / count);
    return Array.from({ length: count }, (_, index) =>
      payload.subarray(index * size, (index + 1) * size)
    );
  }

  it("puts the parts back together in order", async () => {
    const { api, client } = await createApi();
    const { answer, resolve } = pendingMap(api);
    const parts = split(mapAnswer(api, content), 3);
    const frame = { random: 77, timestamp: Math.floor(Date.now() / 1000) };

    await deliverPart(
      api,
      client,
      { ...frame, protocol: 300, seq: 10 },
      parts[0]
    );
    await deliverPart(
      api,
      client,
      { ...frame, protocol: 300, seq: 11 },
      parts[1]
    );
    expect(resolve).not.toHaveBeenCalled();
    await deliverPart(
      api,
      client,
      { ...frame, protocol: 301, seq: 12 },
      parts[2]
    );

    expect(await answer).toEqual(content);
    expect(api.log.error).not.toHaveBeenCalled();
    expect(api.log.warn).not.toHaveBeenCalled();
  });

  it("waits for parts that arrive after the last one", async () => {
    const { api, client } = await createApi();
    const { answer } = pendingMap(api);
    const parts = split(mapAnswer(api, content), 3);
    const frame = { random: 78, timestamp: Math.floor(Date.now() / 1000) };

    await deliverPart(
      api,
      client,
      { ...frame, protocol: 301, seq: 3 },
      parts[2]
    );
    await deliverPart(
      api,
      client,
      { ...frame, protocol: 300, seq: 2 },
      parts[1]
    );
    await deliverPart(
      api,
      client,
      { ...frame, protocol: 300, seq: 1 },
      parts[0]
    );

    expect(await answer).toEqual(content);
  });

  it("keeps answers with different frames apart", async () => {
    const { api, client } = await createApi();
    const { answer, resolve } = pendingMap(api);
    const parts = split(mapAnswer(api, content), 2);
    const timestamp = Math.floor(Date.now() / 1000);

    await deliverPart(
      api,
      client,
      { random: 1, timestamp, protocol: 300, seq: 1 },
      parts[0]
    );
    // The last part of another answer does not complete this one.
    await deliverPart(
      api,
      client,
      { random: 2, timestamp, protocol: 301, seq: 2 },
      parts[1]
    );
    expect(resolve).not.toHaveBeenCalled();
    await deliverPart(
      api,
      client,
      { random: 1, timestamp, protocol: 301, seq: 2 },
      parts[1]
    );

    expect(await answer).toEqual(content);
  });

  it("still answers a map sent as one message", async () => {
    const { api, client } = await createApi();
    const { answer } = pendingMap(api);
    await deliverPart(
      api,
      client,
      {
        random: 5,
        timestamp: Math.floor(Date.now() / 1000),
        protocol: 301,
        seq: 1,
      },
      mapAnswer(api, content)
    );
    expect(await answer).toEqual(content);
  });

  it("forgets the oldest unfinished answers", async () => {
    const { api, client } = await createApi();
    const timestamp = Math.floor(Date.now() / 1000);
    for (let random = 1; random <= 6; random++) {
      await deliverPart(
        api,
        client,
        { random, timestamp, protocol: 300, seq: 1 },
        Buffer.from("part")
      );
    }
    expect(api.rr_mqtt_connector.mapParts.pending.size).toBe(4);
  });

  it("ignores an answer to another client of the same account", async () => {
    // Clients that derive the endpoint from the account share it, and each
    // encrypts its maps with a key of its own.
    const { api, client } = await createApi();
    const foreign = mapAnswer(api, content);
    foreign.writeUInt16LE(43, 16);
    crypto.randomFillSync(foreign, 24);
    await deliverPart(
      api,
      client,
      {
        random: 9,
        timestamp: Math.floor(Date.now() / 1000),
        protocol: 301,
        seq: 1,
      },
      foreign
    );
    expect(api.log.warn).not.toHaveBeenCalled();
    expect(api.log.error).not.toHaveBeenCalled();
  });

  it("warns without the data when an answer cannot be decrypted", async () => {
    const { api, client } = await createApi();
    pendingMap(api);
    const broken = mapAnswer(api, content).subarray(0, 24 + 17);
    await deliverPart(
      api,
      client,
      {
        random: 9,
        timestamp: Math.floor(Date.now() / 1000),
        protocol: 301,
        seq: 1,
      },
      broken
    );
    expect(api.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Failed to decrypt the map response 42")
    );
    expect(api.pendingRequests.has(42)).toBe(true);
    clearTimeout(api.pendingRequests.get(42).timeout);
  });
});

describe("cloud MQTT protocol 301 messages", () => {
  it("ignores a B01 Q10 live-trace packet shorter than the map header", async () => {
    const { api, client } = await createApi();
    // A Q10 trace packet ("02 01") with no points is its 14-byte header alone.
    const emptyTrace = Buffer.from("0201000100000000000000000000", "hex");
    expect(emptyTrace.length).toBe(14);

    await deliver301(api, client, emptyTrace, "B01");

    expect(api.log.error).not.toHaveBeenCalled();
    expect(api.log.debug).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring protocol 301 message for d1 (14 bytes)")
    );
  });

  it("ignores a packet whose header carries no endpoint", async () => {
    const { api, client } = await createApi();

    await deliver301(api, client, Buffer.alloc(40), "B01");

    expect(api.log.error).not.toHaveBeenCalled();
    expect(api.log.debug).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring protocol 301 message for d1 (40 bytes)")
    );
  });

  it("still resolves a V1 map response addressed to this client", async () => {
    const { api, client } = await createApi();
    // The payload is decompressed asynchronously; wait for the answer itself
    // rather than for a fixed time, which a busy CI runner can exceed.
    let answered: (value: Buffer) => void = () => undefined;
    const answer = new Promise<Buffer>((done) => (answered = done));
    const resolve = jest.fn((value: Buffer) => answered(value));
    api.pendingRequests.set(42, {
      resolve,
      reject: jest.fn(),
      timeout: setTimeout(() => undefined, 10000),
      awaitsPayload: true,
    });

    const header = Buffer.alloc(24);
    header.write(api.rr_mqtt_connector.getEndpoint(), 0, "utf8");
    header.writeUInt16LE(42, 16);
    const cipher = crypto.createCipheriv(
      "aes-128-cbc",
      api.nonce,
      Buffer.alloc(16, 0)
    );
    const body = Buffer.concat([
      cipher.update(zlib.gzipSync(Buffer.from("map data"))),
      cipher.final(),
    ]);

    await deliver301(api, client, Buffer.concat([header, body]), "1.0");

    expect(await answer).toEqual(Buffer.from("map data"));
    expect(api.log.error).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(api.pendingRequests.has(42)).toBe(false);
  });
});
