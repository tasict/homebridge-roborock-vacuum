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

async function openSettings(savedConfig: Record<string, unknown> = {}) {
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
      const element = new Element();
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
    readFileSync(join(__dirname, "../homebridge-ui/public/index.js"), "utf8"),
    context
  );
  await runInContext("loadConfig();", context);
  await runInContext("loadMatterStatus();", context);
  runInContext(
    `renderDiscoveredDevices([
    {duid: "robot-a", name: "Robot A"},
    {duid: "robot-b", name: "Robot B"}
  ]);`,
    context
  );
  await new Promise((resolve) => setImmediate(resolve));

  function controls(id = "robot-a") {
    const row = getElementById("discovered-devices")
      .querySelectorAll(".device-row")
      .find((element) => element.dataset.duid === id)!;
    const label = row
      .querySelectorAll("label")
      .find((element) =>
        element.textContent.includes("Return-to-dock action switch")
      )!;
    return {
      label,
      checkbox: label.querySelector("input")!,
      protocol: row.querySelector("select")!,
    };
  }

  return {
    controls,
    homebridge,
    config: () => configs[0] as Record<string, unknown>,
    save: () => runInContext("saveCredentials()", context),
  };
}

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
