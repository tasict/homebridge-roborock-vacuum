const { forLog, redact } = require("../roborockLib/lib/redact");

describe("redact", () => {
  it("hides local keys, serials and the account in the stored HomeData state", () => {
    const state = {
      val: JSON.stringify({
        devices: [
          { duid: "d1", name: "Robo", localKey: "0123456789abcdef", sn: "R1" },
        ],
        rriot: { u: "user", s: "secret", k: "key" },
        lat: 25.0339,
        lon: 121.5645,
        geoName: "Taipei",
      }),
      ack: true,
      account: "someone@example.com",
    };

    const line = forLog(state);

    expect(line).not.toContain("0123456789abcdef");
    expect(line).not.toContain("R1");
    expect(line).not.toContain("someone@example.com");
    expect(line).not.toContain("secret");
    expect(line).not.toContain("121.5645");
    expect(line).not.toContain("Taipei");
    expect(line).toContain("d1");
    expect(line).toContain("Robo");
  });

  it("keeps the IP address of get_network_info but hides the Wi-Fi", () => {
    const result = redact({
      ip: "192.168.1.5",
      ssid: "Home",
      bssid: "aa:bb:cc:dd:ee:ff",
      mac: "11:22:33:44:55:66",
      rssi: -50,
    });

    expect(result).toEqual({
      ip: "192.168.1.5",
      ssid: "**REDACTED**",
      bssid: "**REDACTED**",
      mac: "**REDACTED**",
      rssi: -50,
    });
  });

  it("matches field names in any case and inside arrays", () => {
    expect(redact([{ LocalKey: "k1" }, { Token: "t1" }])).toEqual([
      { LocalKey: "**REDACTED**" },
      { Token: "**REDACTED**" },
    ]);
  });

  it("hides the key a map request asks its answer to be encrypted with", () => {
    const payload = JSON.stringify({
      id: 12,
      method: "get_map_v1",
      params: [],
      security: { endpoint: "abc", nonce: "0123456789ABCDEF" },
    });
    expect(forLog(payload)).not.toContain("0123456789ABCDEF");
    expect(forLog(payload)).toContain("get_map_v1");
  });

  it("leaves other values alone", () => {
    const payload = Buffer.from("raw");

    expect(forLog("not json")).toBe("not json");
    expect(forLog('{"broken"')).toBe('{"broken"');
    expect(redact(payload)).toBe(payload);
    expect(forLog(["ok"])).toBe('["ok"]');
    expect(forLog(undefined)).toBe(undefined);
  });
});
