jest.mock("mqtt", () => {
  const { EventEmitter } = require("events");
  return {
    connect: jest.fn(() => {
      const client = new EventEmitter();
      client.connected = false;
      client.disconnecting = false;
      client.stream = new EventEmitter();
      client.stream.closed = false;
      client.subscribe = jest.fn();
      client.end = jest.fn();
      client.reconnect = jest.fn();
      return client;
    }),
  };
});

const mqtt = require("mqtt");
const {
  roborock_mqtt_connector: Connector,
} = require("../roborockLib/lib/roborock_mqtt_connector");
const USER = {
  rriot: {
    u: "user",
    k: "key",
    s: "secret",
    r: { m: "mqtts://example.invalid" },
  },
};

async function setup() {
  const adapter = {
    log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
    catchError: jest.fn(),
  };
  const connector = new Connector(adapter);
  await connector.initUser(USER);
  await connector.initMQTT_Subscribe();
  const client = mqtt.connect.mock.results.at(-1).value;
  return { connector, client, adapter };
}

function connect(client: any) {
  client.connected = true;
  client.emit("connect", { sessionPresent: false });
  return client.subscribe.mock.calls.at(-1)[1];
}

function closeStream(client: any) {
  client.stream.closed = true;
  client.stream.emit("close");
}

describe("cloud MQTT connection lifecycle", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mqtt.connect.mockClear();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it("requires a fresh subscription grant before enabling cloud requests", async () => {
    const { connector, client } = await setup();
    expect(mqtt.connect).toHaveBeenCalledWith(
      "mqtts://example.invalid",
      expect.objectContaining({ resubscribe: false })
    );
    const acknowledge = connect(client);
    expect(connector.isConnected()).toBe(false);
    acknowledge(null, [{ topic: "rr/m/o/user/client/#", qos: 0 }]);
    expect(connector.isConnected()).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("keeps a reconnect attempt offline without subscribing before CONNACK", async () => {
    const { connector, client } = await setup();
    connect(client)(null, [{ qos: 0 }]);
    client.connected = false;
    client.emit("close");
    client.emit("reconnect");
    expect(client.subscribe).toHaveBeenCalledTimes(1);
    expect(connector.isConnected()).toBe(false);
    const acknowledge = connect(client);
    expect(connector.isConnected()).toBe(false);
    acknowledge(null, [{ qos: 0 }]);
    expect(connector.isConnected()).toBe(true);
  });

  it.each([undefined, [], [{ qos: 128 }]])(
    "does not accept an absent, empty, or refused subscription grant: %j",
    async (grant) => {
      const { connector, client } = await setup();
      connect(client)(null, grant);
      expect(connector.isConnected()).toBe(false);
    }
  );

  it("does not revive a connection when an old SUBACK arrives after close", async () => {
    const { connector, client } = await setup();
    const acknowledge = connect(client);
    client.connected = false;
    client.emit("close");
    acknowledge(null, [{ qos: 0 }]);
    expect(connector.isConnected()).toBe(false);
  });

  it("checks native connection state even if the cached subscription flag is true", async () => {
    const { connector, client } = await setup();
    connect(client)(null, [{ qos: 0 }]);
    client.connected = false;
    expect(connector.isConnected()).toBe(false);
    client.connected = true;
    client.disconnecting = true;
    expect(connector.isConnected()).toBe(false);
  });

  it("forces one shutdown and waits for both its callback and the old stream close", async () => {
    const { connector, client } = await setup();
    connect(client)(null, [{ qos: 0 }]);
    const first = connector.reconnectClient();
    const second = connector.reconnectClient();
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(client.end).toHaveBeenCalledWith(true, expect.any(Function));
    expect(connector.isConnected()).toBe(false);
    client.end.mock.calls[0][1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(client.reconnect).not.toHaveBeenCalled();
    closeStream(client);
    await Promise.all([first, second]);
    expect(client.reconnect).toHaveBeenCalledTimes(1);
    expect(client.stream.listenerCount("close")).toBe(0);
  });

  it("still reconnects when the old transport never reports its close", async () => {
    const { connector, client, adapter } = await setup();
    connect(client)(null, [{ qos: 0 }]);
    const pending = connector.reconnectClient();
    client.end.mock.calls[0][1]();
    jest.advanceTimersByTime(10000);
    await pending;
    expect(adapter.catchError).toHaveBeenCalledWith(
      expect.stringContaining("Timed out"),
      "reconnectClient"
    );
    expect(client.reconnect).toHaveBeenCalledTimes(1);
    expect(client.stream.listenerCount("close")).toBe(0);
  });

  it("still reconnects when ending the old session fails", async () => {
    const { connector, client, adapter } = await setup();
    const pending = connector.reconnectClient();
    client.end.mock.calls[0][1](new Error("store close failed"));
    await pending;
    expect(adapter.catchError).toHaveBeenCalledWith(
      expect.stringContaining("store close failed"),
      "reconnectClient"
    );
    expect(client.reconnect).toHaveBeenCalledTimes(1);
  });

  it("does not reconnect after service shutdown during an unfinished reset", async () => {
    const { connector, client } = await setup();
    const pending = connector.reconnectClient();
    connector.disconnectClient();
    client.end.mock.calls[0][1]();
    closeStream(client);
    await pending;
    expect(client.reconnect).not.toHaveBeenCalled();
    await connector.reconnectClient();
    expect(client.end).toHaveBeenCalledTimes(2);
  });

  it("does not reconnect a superseded client after a new session is installed", async () => {
    const { connector, client } = await setup();
    const pending = connector.reconnectClient();
    await connector.initUser(USER);
    const replacement = mqtt.connect.mock.results.at(-1).value;
    client.end.mock.calls[0][1]();
    closeStream(client);
    await pending;
    expect(client.reconnect).not.toHaveBeenCalled();
    expect(replacement.reconnect).not.toHaveBeenCalled();
  });
});
