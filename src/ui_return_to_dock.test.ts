import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

// The custom UI is a plain browser script. Exercise its real event handlers
// and Homebridge config boundary without requiring a browser or new packages.
class Element {
  children: (Element | string)[] = [];
  parentElement?: Element;
  className = "";
  classList = { toggle: jest.fn() };
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  value = "";
  checked = false;
  listeners = new Map<string, (() => unknown)[]>();

  constructor(readonly tagName = "div") {}

  get textContent(): string {
    return this.children
      .map((child) => (typeof child === "string" ? child : child.textContent))
      .join("");
  }

  set textContent(value: string) {
    this.children = value ? [value] : [];
  }

  append(...children: (Element | string)[]) {
    children.forEach((child) => {
      if (child instanceof Element) child.parentElement = this;
      this.children.push(child);
    });
  }

  appendChild(child: Element) {
    this.append(child);
  }

  after(child: Element) {
    child.parentElement = this.parentElement;
    const siblings = this.parentElement!.children;
    siblings.splice(siblings.indexOf(this) + 1, 0, child);
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(
        (child) => child !== this
      );
    }
  }

  setAttribute() {}

  addEventListener(event: string, handler: () => unknown) {
    this.listeners.set(event, [...(this.listeners.get(event) || []), handler]);
  }

  async change() {
    await Promise.all((this.listeners.get("change") || []).map((fn) => fn()));
    // Some handlers intentionally start config persistence in the background.
    await new Promise((resolve) => setImmediate(resolve));
  }

  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap((child) => {
      if (typeof child === "string") return [];
      const matches = selector.startsWith(".")
        ? child.className.split(" ").includes(selector.slice(1))
        : child.tagName === selector;
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0];
  }
}

// The region list as index.html declares it. Like a browser's select, it
// only takes the value of one of its options and is empty otherwise.
function regionSelect(): Element {
  const select = new Element("select");
  const html = readFileSync(
    join(__dirname, "../homebridge-ui/public/index.html"),
    "utf8"
  );
  const list = html.match(/<select id="base-url"[\s\S]*?<\/select>/)![0];
  for (const [, value, label] of list.matchAll(
    /<option value="([^"]*)">\s*([^<]*?)\s*<\/option>/g
  )) {
    const option = new Element("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  let selected = "";
  Object.defineProperty(select, "value", {
    get: () => selected,
    set: (value: string) => {
      selected = select
        .querySelectorAll("option")
        .some((option) => option.value === value)
        ? value
        : "";
    },
  });
  return select;
}

async function openSettings(
  savedConfig: Record<string, unknown> = {},
  devices: Record<string, unknown>[] = [
    { duid: "robot-a", name: "Robot A" },
    { duid: "robot-b", name: "Robot B" },
  ]
) {
  let configs = [
    {
      platform: "RoborockVacuumPlatform",
      email: "test@example.invalid",
      matterSceneDevices: "",
      ...savedConfig,
    },
  ];
  const nodes = new Map<string, Element>();
  const getElementById = (id: string) => {
    if (!nodes.has(id)) {
      const element = id === "base-url" ? regionSelect() : new Element();
      new Element().append(element);
      nodes.set(id, element);
    }
    return nodes.get(id)!;
  };
  const homebridge = {
    addEventListener: jest.fn(),
    getPluginConfig: jest.fn(async () => structuredClone(configs)),
    updatePluginConfig: jest.fn(async (value) => {
      configs = value;
    }),
    savePluginConfig: jest.fn(async () => {}),
    toast: { warning: jest.fn(), error: jest.fn() },
    request: jest.fn(async (route) => {
      if (route === "/matter/status") return { ok: true, enabled: true };
      if (route === "/matter/pairing") return { ok: true, pairings: [] };
      if (route === "/devices/errors") return { ok: true, devices: [] };
      throw new Error(`Unexpected UI request: ${route}`);
    }),
  };
  const context = createContext({
    document: { getElementById, createElement: (tag) => new Element(tag) },
    window: { homebridge },
    // All fixture API promises settle immediately; timeout paths are unrelated.
    setTimeout: () => 0,
  });
  runInContext(
    readFileSync(join(__dirname, "../homebridge-ui/public/map.js"), "utf8"),
    context
  );
  runInContext(
    readFileSync(join(__dirname, "../homebridge-ui/public/index.js"), "utf8"),
    context
  );
  await runInContext("loadConfig();", context);
  await runInContext("loadMatterStatus();", context);
  runInContext(`renderDiscoveredDevices(${JSON.stringify(devices)});`, context);
  await new Promise((resolve) => setImmediate(resolve));

  function controls(id = "robot-a", text = "Return-to-dock action switch") {
    const row = getElementById("discovered-devices")
      .querySelectorAll(".device-row")
      .find((element) => element.dataset.duid === id)!;
    const label = row
      .querySelectorAll("label")
      .find((element) => element.textContent.includes(text))!;
    return {
      label,
      checkbox: label.querySelector("input")!,
      protocol: row.querySelector("select")!,
    };
  }

  function mapEntry(id: string) {
    return getElementById("discovered-devices")
      .querySelectorAll(".device-row")
      .find((element) => element.dataset.duid === id)!
      .querySelector(".device-map")!;
  }

  return {
    controls,
    mapEntry,
    homebridge,
    element: getElementById,
    config: () => configs[0] as Record<string, unknown>,
    save: () => runInContext("saveCredentials()", context),
  };
}

describe("settings page region", () => {
  it("restores a listed region and saves it unchanged", async () => {
    const ui = await openSettings({ baseURL: "https://euiot.roborock.com" });
    expect(ui.element("base-url").value).toBe("https://euiot.roborock.com");
    await ui.save();
    expect(ui.config().baseURL).toBe("https://euiot.roborock.com");
  });

  it("keeps an endpoint that the region list does not offer", async () => {
    const ui = await openSettings({
      baseURL: "https://api-roborock.example.invalid:555/",
    });
    const select = ui.element("base-url");
    expect(select.value).toBe("https://api-roborock.example.invalid:555");
    expect(select.querySelectorAll("option").at(-1)!.textContent).toBe(
      "Custom (api-roborock.example.invalid:555)"
    );
    await ui.save();
    expect(ui.config().baseURL).toBe(
      "https://api-roborock.example.invalid:555"
    );
  });

  it("keeps auto-detection when no endpoint is set", async () => {
    const ui = await openSettings();
    const select = ui.element("base-url");
    expect(select.value).toBe("");
    expect(select.querySelectorAll("option")).toHaveLength(5);
    await ui.save();
    expect(ui.config().baseURL).toBeUndefined();
  });
});

describe("return-to-dock custom UI", () => {
  it("keeps the switch disabled by default for HAP and Matter devices", async () => {
    const ui = await openSettings({ matterDevices: "robot-b" });
    for (const id of ["robot-a", "robot-b"]) {
      expect(ui.controls(id).checkbox.checked).toBe(false);
      expect(ui.controls(id).label.style.display).toBe("");
    }
    await ui.save();
    expect(ui.config().returnToDockDevices).toBe("");
  });

  it.each([" robot-a,\nrobot-b ", ["robot-a", "robot-b"]])(
    "restores %j and preserves both devices when other settings are saved",
    async (returnToDockDevices) => {
      const ui = await openSettings({ returnToDockDevices });
      expect(ui.controls("robot-a").checkbox.checked).toBe(true);
      expect(ui.controls("robot-b").checkbox.checked).toBe(true);
      await ui.save();
      expect(ui.config().returnToDockDevices).toBe("robot-a,robot-b");
      expect(ui.config().matterSceneDevices).toBe("");
    }
  );

  it("persists checkbox changes independently of disabled Matter scenes", async () => {
    const ui = await openSettings({ matterDevices: "robot-a" });
    const { checkbox } = ui.controls();
    checkbox.checked = true;
    await checkbox.change();
    expect(ui.config().returnToDockDevices).toBe("robot-a");
    expect(ui.config().matterSceneDevices).toBe("");
    checkbox.checked = false;
    await checkbox.change();
    expect(ui.config().returnToDockDevices).toBe("");
    expect(ui.homebridge.savePluginConfig).toHaveBeenCalledTimes(2);
  });

  it("keeps an enabled action switch when changing between HAP and Matter", async () => {
    const ui = await openSettings({ returnToDockDevices: "robot-a" });
    const { protocol, checkbox, label } = ui.controls();
    for (const value of ["matter", "hap"]) {
      protocol.value = value;
      await protocol.change();
      expect(ui.config().returnToDockDevices).toBe("robot-a");
      expect(checkbox.checked).toBe(true);
      expect(label.style.display).toBe("");
    }
  });

  it("removes only the skipped device and does not re-enable it on return", async () => {
    const ui = await openSettings({ returnToDockDevices: "robot-a,robot-b" });
    const { protocol, checkbox, label } = ui.controls();
    protocol.value = "skip";
    await protocol.change();
    expect(ui.config().skipDevices).toBe("robot-a");
    expect(ui.config().returnToDockDevices).toBe("robot-b");
    expect(checkbox.checked).toBe(false);
    expect(label.style.display).toBe("none");
    protocol.value = "hap";
    await protocol.change();
    expect(ui.config().skipDevices).toBe("");
    expect(ui.config().returnToDockDevices).toBe("robot-b");
    expect(checkbox.checked).toBe(false);
    expect(label.style.display).toBe("");
  });

  it("hides the action switch for a device already configured as skipped", async () => {
    const ui = await openSettings({ skipDevices: "robot-a" });
    expect(ui.controls().label.style.display).toBe("none");
    expect(ui.controls("robot-b").label.style.display).toBe("");
  });
});

describe("status sensors custom UI", () => {
  const sensors = (ui: Awaited<ReturnType<typeof openSettings>>, id?: string) =>
    ui.controls(id, "Cleaning and error sensors");

  it("is off by default and saves each vacuum's choice on its own", async () => {
    const ui = await openSettings({
      matterDevices: "robot-b",
      returnToDockDevices: "robot-a",
    });
    expect(sensors(ui).checkbox.checked).toBe(false);
    const { checkbox } = sensors(ui, "robot-b");
    checkbox.checked = true;
    await checkbox.change();
    expect(ui.config().statusSensorDevices).toBe("robot-b");
    expect(ui.config().returnToDockDevices).toBe("robot-a");
    checkbox.checked = false;
    await checkbox.change();
    expect(ui.config().statusSensorDevices).toBe("");
  });

  it("restores saved choices, keeps them across protocols and drops a skipped vacuum", async () => {
    const ui = await openSettings({
      statusSensorDevices: ["robot-a", "robot-b"],
    });
    const { protocol, checkbox, label } = sensors(ui);
    expect(checkbox.checked).toBe(true);
    protocol.value = "matter";
    await protocol.change();
    expect(ui.config().statusSensorDevices).toBe("robot-a,robot-b");
    protocol.value = "skip";
    await protocol.change();
    expect(ui.config().statusSensorDevices).toBe("robot-b");
    expect(checkbox.checked).toBe(false);
    expect(label.style.display).toBe("none");
  });
});

describe("settings page layout", () => {
  it("shows who is signed in instead of the sign-in form", async () => {
    const ui = await openSettings({
      encryptedToken: "token",
      baseURL: "https://euiot.roborock.com",
    });
    expect(ui.element("sign-in").classList.toggle).toHaveBeenCalledWith(
      "hidden",
      true
    );
    expect(ui.element("account-summary").classList.toggle).toHaveBeenCalledWith(
      "hidden",
      false
    );
    expect(ui.element("account-email").textContent).toBe(
      "test@example.invalid"
    );
    expect(ui.element("account-avatar").textContent).toBe("T");
    expect(ui.element("account-region").textContent).toBe(
      "Region: https://euiot.roborock.com"
    );
  });

  it("counts the skipped IDs and keeps the count with the list", async () => {
    const ui = await openSettings({ skipDevices: "robot-a,manual-id" });
    expect(ui.element("skip-count").textContent).toBe("2");
    const { protocol } = ui.controls("robot-b");
    protocol.value = "skip";
    await protocol.change();
    expect(ui.element("skip-count").textContent).toBe("3");
    expect(ui.config().skipDevices).toBe("robot-a,manual-id,robot-b");
  });

  it("keeps a skipped vacuum's options out of its card", async () => {
    const ui = await openSettings({ skipDevices: "robot-a" });
    const card = (id: string) =>
      ui
        .element("discovered-devices")
        .querySelectorAll(".device-row")
        .find((row) => row.dataset.duid === id)!;
    expect(
      card("robot-a").querySelector(".rr-device-foot")!.style.display
    ).toBe("none");
    expect(
      card("robot-b").querySelector(".rr-device-foot")!.style.display
    ).toBe("");
    expect(card("robot-a").querySelector(".rr-device-name")!.textContent).toBe(
      "Robot A"
    );
  });
});

describe("settings page map entry", () => {
  const devices = [
    { duid: "v1", name: "S8", model: "roborock.vacuum.a70", pv: "1.0" },
    { duid: "q10", name: "Q10", model: "roborock.vacuum.ss07", pv: "B01" },
    { duid: "dyad", name: "Dyad", model: "roborock.wetdryvac.a56", pv: "A01" },
    { duid: "skipped", name: "Old", model: "roborock.vacuum.s5", pv: "1.0" },
  ];

  it("offers the map, marks the Q10 map as beta and says when there is none", async () => {
    const ui = await openSettings({ skipDevices: "skipped" }, devices);
    expect(ui.mapEntry("v1").querySelector("button")!.textContent).toBe(
      "Open map"
    );
    expect(ui.mapEntry("v1").querySelector(".rr-beta")).toBeUndefined();
    expect(ui.mapEntry("q10").querySelector(".rr-beta")!.textContent).toBe(
      "Beta"
    );
    expect(ui.mapEntry("dyad").querySelector("button")).toBeUndefined();
    expect(ui.mapEntry("dyad").textContent).toContain("No map view");
  });

  it("hides the map of a robot that is skipped", async () => {
    const ui = await openSettings({ skipDevices: "skipped" }, devices);
    expect(ui.mapEntry("skipped").style.display).toBe("none");

    const { protocol } = ui.controls("v1");
    protocol.value = "skip";
    await protocol.change();
    expect(ui.mapEntry("v1").style.display).toBe("none");
  });
});
