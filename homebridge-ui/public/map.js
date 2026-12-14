/*
 * Map view of the settings page: one robot's map, its cleaning path and its
 * status, read from the running plugin (see src/map/map_files.ts).
 *
 * The page asks the UI server for the map every POLL_MS; each ask also keeps
 * the plugin reading it, and closing the view lets it stop. The floor plan
 * is drawn once per revision onto a canvas, one pixel block per 5 cm cell;
 * the path, the robot, the dock, zones and room names are an SVG layer over
 * it in the same cell coordinates, so they stay sharp when zoomed.
 */
(function (root) {
  "use strict";

  // Cell values of the plan's grid (src/map/map_model.ts).
  const CELL_OUTSIDE = 0;
  const CELL_WALL = 1;
  const CELL_FLOOR = 2;
  const ROOM_CELL_BASE = 64;

  const POLL_MS = 2000;
  // With nothing from the plugin this long after opening, it is not serving
  // maps (not running, or a version without the map view).
  const PLUGIN_WAIT_MS = 10000;
  // The plugin rewrites the live file every few seconds while it serves.
  const STALE_LIVE_MS = 20000;
  const ISSUES_URL =
    "https://github.com/tasict/homebridge-roborock-vacuum/issues";

  // Room fills, chosen so rooms that share a wall differ.
  const PALETTE = {
    light: {
      rooms: [
        "#f4d6cf",
        "#d3e6d8",
        "#efe0bd",
        "#d5e1f0",
        "#e4d9ef",
        "#f6dcc4",
        "#d0e8e3",
        "#ece6bf",
      ],
      floor: "#e9e3df",
      wall: "#a3928c",
      background: "#f6f2ef",
      faded: "#efebe8",
    },
    dark: {
      rooms: [
        "#5b3f3a",
        "#3b5243",
        "#594e35",
        "#3a4a5f",
        "#4b4061",
        "#5f4634",
        "#355350",
        "#545131",
      ],
      floor: "#3b3735",
      wall: "#948884",
      background: "#1f1d1c",
      faded: "#2d2a29",
    },
  };

  // ---------------------------------------------------------------------
  // Pure helpers (also loaded by the tests).

  function base64ToBytes(text) {
    if (typeof atob === "function") {
      const binary = atob(text);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
      }
      return bytes;
    }
    return new Uint8Array(Buffer.from(text, "base64"));
  }

  /** The plan's grid: (value, LEB128 run length) pairs, base64. */
  function decodeGrid(encoded, size) {
    const bytes = base64ToBytes(encoded);
    const cells = new Uint8Array(size);
    let position = 0;
    let index = 0;
    while (index < bytes.length) {
      const value = bytes[index++];
      let run = 0;
      let shift = 0;
      let byte;
      do {
        if (index >= bytes.length) {
          throw new Error("Map grid is cut short");
        }
        byte = bytes[index++];
        run += (byte & 0x7f) * Math.pow(2, shift);
        shift += 7;
      } while (byte & 0x80);
      if (position + run > size) {
        throw new Error("Map grid overflows its size");
      }
      cells.fill(value, position, position + run);
      position += run;
    }
    if (position !== size) {
      throw new Error("Map grid does not fill its size");
    }
    return cells;
  }

  /** The part of the grid with anything in it, plus a small margin. */
  function contentBox(cells, width, height, margin) {
    const pad = margin === undefined ? 3 : margin;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (cells[row + x] !== CELL_OUTSIDE) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) {
      return { x: 0, y: 0, width, height };
    }
    x0 = Math.max(0, x0 - pad);
    y0 = Math.max(0, y0 - pad);
    x1 = Math.min(width - 1, x1 + pad);
    y1 = Math.min(height - 1, y1 + pad);
    return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
  }

  /**
   * Rooms that touch or face each other across a wall (and the gap the
   * robot leaves along it), as Map(id -> Set of ids).
   */
  function roomNeighbours(cells, width, height) {
    const neighbours = new Map();
    const link = (a, b) => {
      if (!neighbours.has(a)) neighbours.set(a, new Set());
      if (!neighbours.has(b)) neighbours.set(b, new Set());
      neighbours.get(a).add(b);
      neighbours.get(b).add(a);
    };
    const REACH = 6;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const value = cells[y * width + x];
        if (value < ROOM_CELL_BASE) {
          continue;
        }
        if (!neighbours.has(value - ROOM_CELL_BASE)) {
          neighbours.set(value - ROOM_CELL_BASE, new Set());
        }
        // Look right and down, across anything that is not a room.
        for (const [dx, dy] of [
          [1, 0],
          [0, 1],
        ]) {
          for (let step = 1; step <= REACH; step++) {
            const nx = x + dx * step;
            const ny = y + dy * step;
            if (nx >= width || ny >= height) break;
            const next = cells[ny * width + nx];
            if (next === value) break;
            if (next >= ROOM_CELL_BASE) {
              link(value - ROOM_CELL_BASE, next - ROOM_CELL_BASE);
              break;
            }
          }
        }
      }
    }
    return neighbours;
  }

  /** A palette index per room, different from each neighbour's if possible. */
  function roomColorIndexes(neighbours, paletteSize) {
    const ids = [...neighbours.keys()].sort(
      (a, b) => neighbours.get(b).size - neighbours.get(a).size || a - b
    );
    const colors = new Map();
    for (const id of ids) {
      const taken = new Set();
      for (const other of neighbours.get(id)) {
        if (colors.has(other)) taken.add(colors.get(other));
      }
      let color = 0;
      while (taken.has(color) && color < paletteSize - 1) color++;
      if (taken.has(color)) {
        // More neighbours than colours: take the least used nearby.
        color = id % paletteSize;
      }
      colors.set(id, color);
    }
    return colors;
  }

  function formatAgo(ms) {
    if (typeof ms !== "number" || !isFinite(ms)) return "";
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 5) return "just now";
    if (seconds < 60) return `${seconds} s ago`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    return `${Math.round(minutes / 60)} h ago`;
  }

  /** Title and text for a problem; name is the robot's name. */
  function describeProblem(problem, name) {
    switch (problem) {
      case "cloud":
        return {
          title: "The map needs the Roborock cloud",
          text: `${name} sends its map through the Roborock cloud, which the plugin cannot reach right now. It keeps trying.`,
        };
      case "offline":
        return {
          title: `${name} is offline`,
          text: "The map comes back when the robot is online again.",
        };
      case "timeout":
        return {
          title: `${name} did not send its map`,
          text: "The plugin keeps asking. A robot that just woke up can take a minute.",
        };
      case "no-map":
        return {
          title: "No map yet",
          text: `${name} has not sent a map the plugin can draw. If the robot has never mapped this floor, let it finish a clean or map it in the Roborock app.`,
        };
      case "switching-maps":
        return {
          title: "Reading another floor",
          text: "The plugin briefly loads another floor map to read its rooms. The map comes back in a minute.",
        };
      case "unsupported":
        return {
          title: "No map for this model",
          text: "This model sends its map in a format the plugin does not read yet. Its status and rooms still work in Apple Home.",
        };
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------
  // DOM helpers. Text always goes in as textContent: room and robot names
  // come from the user's Roborock account.

  const SVG_NS = "http://www.w3.org/2000/svg";

  function h(tag, attributes, children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "text") element.textContent = value;
      else if (key === "className") element.className = value;
      // Through the style object: a style attribute would need the page's
      // content policy to allow inline styles.
      else if (key === "style") Object.assign(element.style, value);
      else if (key.startsWith("on"))
        element.addEventListener(key.slice(2), value);
      else element.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children || []) {
      if (child) element.append(child);
    }
    return element;
  }

  function s(tag, attributes, children) {
    const element = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes || {})) {
      if (value === undefined || value === null) continue;
      if (key === "text") element.textContent = value;
      else element.setAttribute(key, String(value));
    }
    for (const child of children || []) {
      if (child) element.append(child);
    }
    return element;
  }

  function icon(path, size) {
    return s(
      "svg",
      {
        width: size || 18,
        height: size || 18,
        viewBox: "0 0 18 18",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      },
      [s("path", { d: path })]
    );
  }

  function isDark() {
    return document.body.classList.contains("dark-mode");
  }

  // ---------------------------------------------------------------------
  // The view.

  class MapView {
    constructor(container, options) {
      this.container = container;
      this.request = options.request;
      this.onClose = options.onClose;
      this.devices = options.devices || [];
      this.device = options.device;
      this.plan = null;
      this.cells = null;
      this.box = null;
      this.live = null;
      this.answeredAt = 0;
      this.mapAge = null;
      this.liveAge = null;
      this.openedAt = Date.now();
      this.failure = null;
      this.layers = { path: true, names: true, zones: true };
      this.highlight = null;
      this.zoom = { k: 1, x: 0, y: 0 };
      this.pointers = new Map();
      this.timer = null;
      this.clock = null;
      this.closed = false;
      this.build();
      this.poll();
      this.clock = setInterval(() => this.renderFreshness(), 1000);
    }

    // -- lifecycle --------------------------------------------------------

    async poll() {
      if (this.closed) return;
      const duid = this.device.duid;
      const answer = await this.request("/map/state", {
        duid,
        revision: this.plan ? this.plan.revision : null,
      });
      if (this.closed || duid !== this.device.duid) return;
      this.receive(answer || { ok: false, reason: "plugin", message: "" });
      this.timer = setTimeout(() => this.poll(), POLL_MS);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.timer);
      clearInterval(this.clock);
      window.removeEventListener("resize", this.onResize);
      this.request("/map/close", { duid: this.device.duid });
    }

    switchTo(duid) {
      const device = this.devices.find((entry) => entry.duid === duid);
      if (!device || device.duid === this.device.duid) return;
      clearTimeout(this.timer);
      this.request("/map/close", { duid: this.device.duid });
      this.device = device;
      this.plan = null;
      this.cells = null;
      this.live = null;
      this.failure = null;
      this.highlight = null;
      this.openedAt = Date.now();
      this.zoom = { k: 1, x: 0, y: 0 };
      this.el.title.textContent = device.name || device.duid;
      this.render();
      this.poll();
    }

    receive(answer) {
      this.answeredAt = Date.now();
      if (!answer.ok) {
        this.failure = {
          reason: answer.reason || "plugin",
          message: answer.message || "",
        };
        this.render();
        return;
      }
      this.failure = null;
      this.live = answer.live || null;
      this.liveAge = typeof answer.liveAge === "number" ? answer.liveAge : null;
      this.mapAge =
        this.live && typeof this.live.mapAt === "number"
          ? answer.liveAge + (this.live.updatedAt - this.live.mapAt)
          : null;
      this.errorLabel = answer.errorLabel || null;
      if (
        answer.plan &&
        (!this.plan || answer.plan.revision !== this.plan.revision)
      ) {
        try {
          this.cells = decodeGrid(
            answer.plan.grid,
            answer.plan.width * answer.plan.height
          );
          const firstPlan = !this.plan;
          this.plan = answer.plan;
          this.box = contentBox(this.cells, this.plan.width, this.plan.height);
          this.colors = roomColorIndexes(
            roomNeighbours(this.cells, this.plan.width, this.plan.height),
            PALETTE.light.rooms.length
          );
          if (firstPlan) this.zoom = { k: 1, x: 0, y: 0 };
          this.drawPlan();
        } catch (error) {
          this.plan = null;
          this.failure = {
            reason: "plugin",
            message: "The map the plugin sent could not be read.",
          };
        }
      }
      this.render();
    }

    // -- structure -------------------------------------------------------

    build() {
      const name = this.device.name || this.device.duid;
      const el = (this.el = {});

      el.back = h(
        "button",
        {
          type: "button",
          className: "rr-map-back",
          onclick: () => this.onClose(),
        },
        [icon("M11 4L6 9l5 5"), "Settings"]
      );
      el.title = h("h1", { className: "rr-map-title", text: name });
      const others = this.devices.filter(
        (device) => device.mapSupport !== "none"
      );
      let picker = null;
      if (others.length > 1) {
        el.picker = h(
          "select",
          {
            className: "form-select form-select-sm rr-map-picker",
            onchange: () => this.switchTo(el.picker.value),
          },
          others.map((device) =>
            h("option", {
              value: device.duid,
              text: device.name || device.duid,
            })
          )
        );
        el.picker.value = this.device.duid;
        picker = h("label", { className: "rr-map-switch" }, [
          "Vacuum",
          el.picker,
        ]);
      }
      el.freshness = h("div", {
        className: "rr-map-freshness",
        role: "status",
      });

      const header = h("header", { className: "rr-map-header" }, [
        h("div", { className: "rr-map-heading" }, [
          el.back,
          h("div", { className: "rr-map-names" }, [el.title, picker]),
        ]),
        el.freshness,
      ]);

      el.beta = h(
        "div",
        { className: "rr-map-note rr-map-beta", hidden: true },
        [
          h("strong", { text: "Beta. " }),
          "Q10 maps are drawn from the protocol as documented and have not been checked on a real Q10 yet. If rooms, zones or the path look wrong, please ",
          h("a", {
            href: ISSUES_URL,
            target: "_blank",
            rel: "noopener noreferrer",
            text: "report it on GitHub",
          }),
          ".",
        ]
      );

      el.status = h("section", {
        className: "rr-map-status",
        "aria-label": "Status",
      });
      el.banner = h("div", {
        className: "rr-map-note rr-map-problem",
        hidden: true,
      });

      // Map area.
      el.canvas = h("canvas", {
        className: "rr-map-canvas",
        "aria-hidden": "true",
      });
      el.svg = s("svg", {
        class: "rr-map-overlay",
        role: "img",
        preserveAspectRatio: "xMidYMid meet",
      });
      el.stage = h("div", { className: "rr-map-stage" }, [el.canvas, el.svg]);
      el.viewport = h("div", { className: "rr-map-viewport" }, [el.stage]);
      el.empty = h("div", { className: "rr-map-empty", hidden: true });
      el.zoomControls = h(
        "div",
        { className: "rr-map-zoom", role: "group", "aria-label": "Zoom" },
        [
          h(
            "button",
            {
              type: "button",
              "aria-label": "Zoom in",
              title: "Zoom in",
              onclick: () => this.zoomBy(1.5),
            },
            [icon("M9 4v10M4 9h10")]
          ),
          h(
            "button",
            {
              type: "button",
              "aria-label": "Zoom out",
              title: "Zoom out",
              onclick: () => this.zoomBy(1 / 1.5),
            },
            [icon("M4 9h10")]
          ),
          h(
            "button",
            {
              type: "button",
              "aria-label": "Fit the whole map",
              title: "Fit the whole map",
              onclick: () => this.fit(),
            },
            [icon("M3 7V3h4M11 3h4v4M15 11v4h-4M7 15H3v-4")]
          ),
        ]
      );
      el.frame = h("div", { className: "rr-map-frame" }, [
        el.viewport,
        el.empty,
        el.zoomControls,
      ]);

      el.layerButtons = {};
      const layerButton = (key, label) => {
        const button = h("button", {
          type: "button",
          className: "rr-chip",
          "aria-pressed": "true",
          text: label,
          onclick: () => {
            this.layers[key] = !this.layers[key];
            this.renderOverlay();
            this.renderLayerButtons();
          },
        });
        el.layerButtons[key] = button;
        return button;
      };
      el.toolbar = h("div", { className: "rr-map-toolbar" }, [
        h("span", { className: "rr-map-toolbar-title", text: "Map" }),
        h(
          "div",
          {
            className: "rr-map-layers",
            role: "group",
            "aria-label": "Map layers",
          },
          [
            layerButton("path", "Path"),
            layerButton("names", "Room names"),
            layerButton("zones", "No-go & walls"),
          ]
        ),
      ]);
      el.legend = h("div", { className: "rr-map-legend" });
      el.mapCard = h(
        "section",
        { className: "rr-map-card", "aria-label": "Map" },
        [el.toolbar, el.frame, el.legend]
      );

      el.rooms = h("section", {
        className: "rr-map-rooms",
        "aria-label": "Rooms",
      });

      const footer = h("p", {
        className: "rr-map-footnote",
        text: "View only: start, pause and send the robot home from the Home app. The map is read only while this page is open and stays on your Homebridge server.",
      });

      this.container.textContent = "";
      this.container.append(
        header,
        el.beta,
        el.banner,
        el.status,
        el.mapCard,
        el.rooms,
        footer
      );

      this.bindGestures();
      this.onResize = () => this.layout();
      window.addEventListener("resize", this.onResize);
      this.render();
    }

    // -- rendering -------------------------------------------------------

    render() {
      this.renderFreshness();
      this.renderStatus();
      this.renderBanner();
      this.renderMapArea();
      this.renderRooms();
      this.renderLayerButtons();
      const beta =
        (this.live && this.live.beta) || this.device.mapSupport === "q10";
      this.el.beta.hidden = !beta;
    }

    renderFreshness() {
      const el = this.el.freshness;
      if (!el) return;
      const since = Date.now() - this.answeredAt;
      let tone = "idle";
      let text = "Connecting…";
      if (this.failure) {
        tone = "off";
        text = "Not available";
      } else if (
        this.liveAge !== null &&
        this.liveAge + since > STALE_LIVE_MS
      ) {
        tone = "off";
        text = "Not updating";
      } else if (
        this.live &&
        this.live.problem &&
        this.live.problem !== "switching-maps"
      ) {
        tone = "warn";
        text = this.plan ? "Last known map" : "Waiting";
      } else if (this.mapAge !== null) {
        tone = "live";
        text = `Live · map ${formatAgo(this.mapAge + since)}`;
      }
      el.className = `rr-map-freshness ${tone}`;
      el.textContent = "";
      el.append(
        h("span", { className: "rr-dot", "aria-hidden": "true" }),
        text
      );
    }

    renderStatus() {
      const el = this.el.status;
      el.textContent = "";
      const status = this.live && this.live.status;
      if (!status) {
        el.hidden = true;
        return;
      }
      el.hidden = false;

      const roomName = (id) => {
        const room =
          this.plan && this.plan.rooms.find((entry) => entry.id === id);
        return room ? room.name || `Room ${id}` : null;
      };
      let tone = "idle";
      if (status.errorCode) tone = "error";
      else if (status.cleaning) tone = "active";
      else if (status.docked) tone = "docked";
      // The badge says what kind of moment it is; the headline says what
      // exactly (the room, the state or the error).
      const toneLabel = {
        active: "Cleaning",
        docked: "On the dock",
        error: "Needs attention",
        idle: "Not cleaning",
      }[tone];

      const badge = h("span", { className: `rr-state ${tone}` }, [
        h("span", { className: "rr-dot", "aria-hidden": "true" }),
        toneLabel,
      ]);
      const current = status.cleaning ? roomName(this.live.currentRoom) : null;
      let headline = current || status.stateName || "Unknown";
      let caption = current ? "Current room" : "";
      if (status.errorCode) {
        headline = this.errorLabel || `Error ${status.errorCode}`;
        caption = `Error ${status.errorCode}`;
      }
      const lead = h("div", { className: "rr-status-lead" }, [
        badge,
        h("h2", { text: headline }),
        caption ? h("p", { text: caption }) : null,
      ]);

      const metrics = [];
      const metric = (label, value, extra) =>
        metrics.push(
          h("div", { className: "rr-metric" }, [
            h("span", { className: "rr-metric-label", text: label }),
            h("span", { className: "rr-metric-value", text: value }),
            extra,
          ])
        );
      if (status.cleanArea !== null && status.cleanArea !== undefined) {
        metric(
          status.cleaning ? "Cleaned" : "Last clean",
          `${status.cleanArea} m²`
        );
      }
      if (status.cleanTime !== null && status.cleanTime !== undefined) {
        metric(status.cleaning ? "Elapsed" : "Took", `${status.cleanTime} min`);
      }
      if (typeof status.battery === "number") {
        const bar = h(
          "span",
          { className: "rr-battery", "aria-hidden": "true" },
          [
            h("span", {
              style: {
                width: `${Math.max(0, Math.min(100, status.battery))}%`,
              },
            }),
          ]
        );
        metric("Battery", `${status.battery}%`, bar);
      }
      if (status.fanPower) metric("Suction", status.fanPower);
      if (status.waterLevel) metric("Mop", status.waterLevel);

      el.append(lead, h("div", { className: "rr-status-metrics" }, metrics));
    }

    problemToShow() {
      if (this.failure) {
        return {
          title:
            this.failure.reason === "device"
              ? "No map for this robot"
              : "Homebridge is not serving maps",
          text: this.failure.message,
        };
      }
      const since = Date.now() - this.answeredAt;
      if (!this.live && Date.now() - this.openedAt > PLUGIN_WAIT_MS) {
        return {
          title: "The plugin did not answer",
          text: "Homebridge has not sent this map. If you just updated the plugin, restart Homebridge, then open the map again.",
        };
      }
      if (
        this.live &&
        this.liveAge !== null &&
        this.liveAge + since > STALE_LIVE_MS
      ) {
        return {
          title: "The map stopped updating",
          text: "The plugin has not updated this map for a while. Check that Homebridge is running.",
        };
      }
      if (this.live && this.live.problem) {
        return describeProblem(
          this.live.problem,
          this.device.name || "The robot"
        );
      }
      return null;
    }

    renderBanner() {
      const el = this.el.banner;
      el.textContent = "";
      const problem = this.plan ? this.problemToShow() : null;
      el.hidden = !problem;
      if (!problem) return;
      const age =
        this.mapAge !== null
          ? ` Showing the map from ${formatAgo(this.mapAge + (Date.now() - this.answeredAt))}.`
          : "";
      el.append(
        h("strong", { text: `${problem.title}. ` }),
        `${problem.text}${age}`
      );
    }

    renderMapArea() {
      const el = this.el;
      const hasPlan = Boolean(this.plan);
      el.viewport.hidden = !hasPlan;
      el.zoomControls.hidden = !hasPlan;
      el.toolbar.hidden = !hasPlan;
      el.legend.hidden = !hasPlan;
      el.empty.hidden = hasPlan;
      if (hasPlan) {
        this.layout();
        this.renderOverlay();
        this.renderLegend();
        return;
      }

      el.empty.textContent = "";
      const problem = this.problemToShow();
      if (problem) {
        el.empty.className = "rr-map-empty problem";
        el.empty.append(
          h("div", { className: "rr-empty-icon", "aria-hidden": "true" }, [
            icon("M9 5v5M9 13h.01M2 9a7 7 0 1 0 14 0A7 7 0 0 0 2 9z", 28),
          ]),
          h("h3", { text: problem.title }),
          h("p", { text: problem.text })
        );
      } else {
        el.empty.className = "rr-map-empty loading";
        el.empty.append(
          h("div", { className: "rr-spinner", "aria-hidden": "true" }),
          h("h3", {
            text: `Getting the map from ${this.device.name || "the robot"}…`,
          }),
          h("p", { text: "The first map can take a few seconds." })
        );
      }
    }

    renderLayerButtons() {
      for (const [key, button] of Object.entries(this.el.layerButtons)) {
        button.setAttribute("aria-pressed", String(this.layers[key]));
      }
    }

    // The viewport keeps the map's shape, within reason.
    layout() {
      if (!this.plan) return;
      const width = this.el.frame.clientWidth || 600;
      const ratio = Math.min(
        1.1,
        Math.max(0.45, this.box.height / this.box.width)
      );
      const height = Math.round(width * ratio);
      this.el.viewport.style.height = `${height}px`;
      this.viewportSize = { width, height };
      // Pixels per cell with the whole map in view.
      this.fitScale = Math.min(
        width / this.box.width,
        height / this.box.height
      );
      this.applyZoom();
    }

    drawPlan() {
      const { width } = this.plan;
      const box = this.box;
      const palette = isDark() ? PALETTE.dark : PALETTE.light;
      const scale = Math.max(
        2,
        Math.min(8, Math.floor(Math.sqrt(4000000 / (box.width * box.height))))
      );
      const source = document.createElement("canvas");
      source.width = box.width;
      source.height = box.height;
      const context = source.getContext("2d");
      const image = context.createImageData(box.width, box.height);
      const rgb = (hex) => [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16),
      ];
      const fill = {
        floor: rgb(palette.floor),
        wall: rgb(palette.wall),
        faded: rgb(palette.faded),
        rooms: palette.rooms.map(rgb),
      };
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) {
          const value = this.cells[(box.y + y) * width + box.x + x];
          let color = null;
          if (value === CELL_WALL) color = fill.wall;
          else if (value === CELL_FLOOR) color = fill.floor;
          else if (value >= ROOM_CELL_BASE) {
            const id = value - ROOM_CELL_BASE;
            color =
              this.highlight !== null && this.highlight !== id
                ? fill.faded
                : fill.rooms[this.colors.get(id) || 0];
          }
          if (!color) continue;
          const offset = (y * box.width + x) * 4;
          image.data[offset] = color[0];
          image.data[offset + 1] = color[1];
          image.data[offset + 2] = color[2];
          image.data[offset + 3] = 255;
        }
      }
      context.putImageData(image, 0, 0);

      const canvas = this.el.canvas;
      canvas.width = box.width * scale;
      canvas.height = box.height * scale;
      const target = canvas.getContext("2d");
      target.imageSmoothingEnabled = false;
      target.clearRect(0, 0, canvas.width, canvas.height);
      target.drawImage(source, 0, 0, canvas.width, canvas.height);
      this.el.viewport.style.background = palette.background;
      this.drawnDark = isDark();
    }

    // Overlay sizes that should not shrink below a few pixels on screen.
    atLeast(cells, pixels) {
      const perCell = (this.fitScale || 1) * this.zoom.k;
      return Math.max(cells, pixels / perCell);
    }

    renderOverlay() {
      if (!this.plan) return;
      if (this.drawnDark !== isDark()) this.drawPlan();
      const svg = this.el.svg;
      const box = this.box;
      const live = this.live || {};
      svg.setAttribute(
        "viewBox",
        `${box.x} ${box.y} ${box.width} ${box.height}`
      );
      svg.textContent = "";

      const defs = s("defs", {}, [
        s(
          "pattern",
          {
            id: "rr-nogo",
            width: 2.4,
            height: 2.4,
            patternUnits: "userSpaceOnUse",
            patternTransform: "rotate(45)",
          },
          [
            s("rect", { width: 2.4, height: 2.4, class: "rr-nogo-fill" }),
            s("line", { x1: 0, y1: 0, x2: 0, y2: 2.4, class: "rr-nogo-hatch" }),
          ]
        ),
        s(
          "pattern",
          {
            id: "rr-nomop",
            width: 2.4,
            height: 2.4,
            patternUnits: "userSpaceOnUse",
            patternTransform: "rotate(-45)",
          },
          [
            s("rect", { width: 2.4, height: 2.4, class: "rr-nomop-fill" }),
            s("line", {
              x1: 0,
              y1: 0,
              x2: 0,
              y2: 2.4,
              class: "rr-nomop-hatch",
            }),
          ]
        ),
      ]);
      svg.append(defs);

      const points = (values) => {
        const pairs = [];
        for (let index = 0; index + 1 < values.length; index += 2) {
          pairs.push(`${values[index]},${values[index + 1]}`);
        }
        return pairs.join(" ");
      };

      if (this.layers.zones) {
        const zones = s("g", {});
        for (const zone of this.plan.noGo) {
          zones.append(
            s("polygon", { points: points(zone), class: "rr-zone nogo" })
          );
        }
        for (const zone of this.plan.noMop) {
          zones.append(
            s("polygon", { points: points(zone), class: "rr-zone nomop" })
          );
        }
        for (const wall of this.plan.walls) {
          zones.append(
            s("line", {
              x1: wall[0],
              y1: wall[1],
              x2: wall[2],
              y2: wall[3],
              class: "rr-wall",
            })
          );
        }
        svg.append(zones);
      }

      if (this.layers.path && live.path && live.path.length >= 4) {
        const line = points(live.path);
        svg.append(
          s("g", { class: "rr-path" }, [
            // About the width the robot cleans (5 cells is 25 cm).
            s("polyline", { points: line, class: "rr-path-swath" }),
            s("polyline", { points: line, class: "rr-path-line" }),
          ])
        );
      }

      if (this.layers.names) {
        const fontSize = this.atLeast(0, 12);
        const names = s("g", {
          class: "rr-room-names",
          "font-size": fontSize,
          "stroke-width": fontSize / 3.5,
        });
        for (const room of this.plan.rooms) {
          names.append(
            s("text", {
              x: room.label.x,
              y: room.label.y,
              dy: "0.35em",
              text: room.name || `Room ${room.id}`,
            })
          );
        }
        svg.append(names);
      }

      const charger = this.plan.charger;
      if (charger) {
        const size = this.atLeast(4, 14);
        svg.append(
          s(
            "g",
            {
              transform: `translate(${charger.x} ${charger.y})`,
              class: "rr-dock",
            },
            [
              s("rect", {
                x: -size / 2,
                y: -size / 2,
                width: size,
                height: size,
                rx: size / 4,
              }),
              s("path", {
                d: "M1.3 -3.2 L-1.6 0.6 H0.4 L-0.9 3.2 L2 -0.6 H0 Z",
                transform: `scale(${size / 8})`,
                class: "rr-dock-bolt",
              }),
            ]
          )
        );
      }

      const robot = live.robot;
      if (robot) {
        const radius = this.atLeast(3.5, 9);
        const cleaning = live.status && live.status.cleaning;
        const angle = typeof robot.angle === "number" ? robot.angle : null;
        svg.append(
          s(
            "g",
            {
              transform: `translate(${robot.x} ${robot.y})`,
              class: "rr-robot",
            },
            [
              cleaning
                ? s("circle", { r: radius * 1.6, class: "rr-robot-pulse" })
                : null,
              s("circle", {
                r: radius,
                class: "rr-robot-body",
                "stroke-width": radius / 3,
              }),
              s("circle", { r: radius / 3.4, class: "rr-robot-eye" }),
              angle === null
                ? null
                : s("path", {
                    d: `M ${radius * 1.75} 0 L ${radius * 1.15} ${-radius * 0.42} L ${radius * 1.15} ${radius * 0.42} Z`,
                    transform: `rotate(${angle})`,
                    class: "rr-robot-heading",
                  }),
            ]
          )
        );
      }

      svg.setAttribute("aria-label", this.describeMap());
    }

    describeMap() {
      const parts = [`Map of ${this.device.name || "the robot"}`];
      const live = this.live || {};
      const room =
        live.currentRoom !== null && live.currentRoom !== undefined
          ? this.plan.rooms.find((entry) => entry.id === live.currentRoom)
          : null;
      if (room) parts.push(`the robot is in ${room.name || `room ${room.id}`}`);
      parts.push(`${this.plan.rooms.length} rooms`);
      return parts.join(", ");
    }

    renderLegend() {
      const el = this.el.legend;
      el.textContent = "";
      const live = this.live || {};
      const item = (graphic, label) =>
        el.append(h("span", { className: "rr-legend-item" }, [graphic, label]));
      const mini = (children, width) =>
        s(
          "svg",
          {
            width: width || 14,
            height: 14,
            viewBox: `0 0 ${width || 14} 14`,
            "aria-hidden": "true",
          },
          children
        );
      if (live.robot) {
        item(
          mini([
            s("circle", {
              cx: 7,
              cy: 7,
              r: 5,
              class: "rr-robot-body",
              "stroke-width": 2.5,
            }),
          ]),
          "Robot"
        );
      }
      if (this.plan.charger) {
        item(
          mini([
            s("rect", {
              x: 2,
              y: 2,
              width: 10,
              height: 10,
              rx: 2.5,
              class: "rr-dock-shape",
            }),
          ]),
          "Dock"
        );
      }
      if (live.path && live.path.length >= 4) {
        item(
          mini(
            [
              s("path", {
                d: "M2 7h18",
                class: "rr-path-swath",
                "stroke-width": 9,
              }),
              s("path", { d: "M2 7h18", class: "rr-path-line" }),
            ],
            22
          ),
          "Cleaning path"
        );
      }
      if (this.plan.noGo.length) {
        item(
          mini([
            s("rect", {
              x: 1.5,
              y: 1.5,
              width: 11,
              height: 11,
              rx: 2,
              class: "rr-zone nogo legend",
            }),
          ]),
          "No-go zone"
        );
      }
      if (this.plan.noMop.length) {
        item(
          mini([
            s("rect", {
              x: 1.5,
              y: 1.5,
              width: 11,
              height: 11,
              rx: 2,
              class: "rr-zone nomop legend",
            }),
          ]),
          "No-mop zone"
        );
      }
      if (this.plan.walls.length) {
        item(
          mini([s("path", { d: "M2 7h14", class: "rr-wall legend" })], 18),
          "Invisible wall"
        );
      }
    }

    renderRooms() {
      const el = this.el.rooms;
      el.textContent = "";
      const rooms = this.plan ? this.plan.rooms : [];
      if (!rooms.length) {
        el.hidden = true;
        return;
      }
      el.hidden = false;
      const live = this.live || {};
      const active = new Set(live.activeRooms || []);
      const cleaning = live.status && live.status.cleaning;
      const listed =
        active.size && cleaning
          ? rooms.filter((room) => active.has(room.id))
          : rooms;
      const palette = isDark() ? PALETTE.dark : PALETTE.light;
      el.append(
        h("h3", {
          text: active.size && cleaning ? "Rooms in this clean" : "Rooms",
        }),
        h(
          "div",
          { className: "rr-room-chips" },
          listed.map((room) => {
            const pressed = this.highlight === room.id;
            const now = cleaning && live.currentRoom === room.id;
            return h(
              "button",
              {
                type: "button",
                className: "rr-room-chip",
                "aria-pressed": String(pressed),
                title: pressed
                  ? "Show all rooms"
                  : "Highlight this room on the map",
                onclick: () => {
                  this.highlight = pressed ? null : room.id;
                  this.drawPlan();
                  this.renderRooms();
                },
              },
              [
                h("span", {
                  className: "rr-swatch",
                  style: {
                    background: palette.rooms[this.colors.get(room.id) || 0],
                  },
                }),
                h("span", { text: room.name || `Room ${room.id}` }),
                now
                  ? h("span", { className: "rr-now" }, [
                      h("span", { className: "rr-dot", "aria-hidden": "true" }),
                      "now",
                    ])
                  : null,
              ]
            );
          })
        )
      );
    }

    // -- zoom and pan ------------------------------------------------------

    applyZoom() {
      const { k, x, y } = this.zoom;
      this.el.stage.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
      // Unzoomed, a one-finger swipe scrolls the page; zoomed, it pans.
      this.el.viewport.style.touchAction = k > 1 ? "none" : "pan-y";
      this.el.viewport.classList.toggle("zoomed", k > 1);
    }

    clampPan() {
      const { width, height } = this.viewportSize || { width: 0, height: 0 };
      const k = this.zoom.k;
      // Keep at least a third of the map in view.
      const minX = width / 3 - width * k;
      const minY = height / 3 - height * k;
      this.zoom.x = Math.min(width * (2 / 3), Math.max(minX, this.zoom.x));
      this.zoom.y = Math.min(height * (2 / 3), Math.max(minY, this.zoom.y));
    }

    zoomAt(factor, px, py) {
      const k = Math.min(10, Math.max(1, this.zoom.k * factor));
      const ratio = k / this.zoom.k;
      this.zoom.x = px - (px - this.zoom.x) * ratio;
      this.zoom.y = py - (py - this.zoom.y) * ratio;
      this.zoom.k = k;
      if (k === 1) {
        this.zoom.x = 0;
        this.zoom.y = 0;
      }
      this.clampPan();
      this.applyZoom();
      this.scheduleOverlay();
    }

    zoomBy(factor) {
      const { width, height } = this.viewportSize || { width: 0, height: 0 };
      this.zoomAt(factor, width / 2, height / 2);
    }

    fit() {
      this.zoom = { k: 1, x: 0, y: 0 };
      this.applyZoom();
      this.scheduleOverlay();
    }

    // Marker and label sizes follow the zoom; redraw them once it settles.
    scheduleOverlay() {
      cancelAnimationFrame(this.overlayFrame);
      this.overlayFrame = requestAnimationFrame(() => this.renderOverlay());
    }

    bindGestures() {
      const viewport = this.el.viewport;
      const local = (event) => {
        const rect = viewport.getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
      };
      viewport.addEventListener("pointerdown", (event) => {
        viewport.setPointerCapture(event.pointerId);
        this.pointers.set(event.pointerId, local(event));
        viewport.classList.add("dragging");
      });
      viewport.addEventListener("pointermove", (event) => {
        if (!this.pointers.has(event.pointerId)) return;
        const previous = this.pointers.get(event.pointerId);
        const point = local(event);
        if (this.pointers.size === 1) {
          if (this.zoom.k > 1) {
            this.zoom.x += point.x - previous.x;
            this.zoom.y += point.y - previous.y;
            this.clampPan();
            this.applyZoom();
          }
        } else if (this.pointers.size === 2) {
          const [other] = [...this.pointers.entries()].filter(
            ([id]) => id !== event.pointerId
          );
          const before = Math.hypot(
            previous.x - other[1].x,
            previous.y - other[1].y
          );
          const after = Math.hypot(point.x - other[1].x, point.y - other[1].y);
          if (before > 0) {
            this.zoomAt(
              after / before,
              (point.x + other[1].x) / 2,
              (point.y + other[1].y) / 2
            );
          }
        }
        this.pointers.set(event.pointerId, point);
      });
      const release = (event) => {
        this.pointers.delete(event.pointerId);
        if (!this.pointers.size) viewport.classList.remove("dragging");
      };
      viewport.addEventListener("pointerup", release);
      viewport.addEventListener("pointercancel", release);
      viewport.addEventListener("dblclick", (event) => {
        const point = local(event);
        this.zoomAt(event.shiftKey ? 1 / 2 : 2, point.x, point.y);
      });
      // Pinch on a trackpad arrives as a wheel event with ctrlKey; a plain
      // wheel keeps scrolling the page.
      viewport.addEventListener(
        "wheel",
        (event) => {
          if (!event.ctrlKey) return;
          event.preventDefault();
          const point = local(event);
          this.zoomAt(Math.exp(-event.deltaY / 200), point.x, point.y);
        },
        { passive: false }
      );
    }
  }

  // ---------------------------------------------------------------------
  // Entry points for index.js.

  let current = null;

  function open(container, options) {
    close();
    current = new MapView(container, options);
    return current;
  }

  function close() {
    if (current) {
      current.close();
      current = null;
    }
  }

  /**
   * Which map a device in the settings list has: "v1", "q10" (beta), "none"
   * for protocols without one, or "unknown" when the list predates the
   * protocol field (the plugin then says whether it has one).
   */
  function mapSupport(device) {
    const model = typeof device.model === "string" ? device.model : "";
    const isQ10 = model.split(".").pop().startsWith("ss");
    if (device.pv === "1.0") return "v1";
    if (isQ10 && (device.pv === "B01" || device.pv === undefined)) return "q10";
    if (device.pv === undefined || device.pv === null) return "unknown";
    return "none";
  }

  const api = {
    open,
    close,
    mapSupport,
    decodeGrid,
    contentBox,
    roomNeighbours,
    roomColorIndexes,
    formatAgo,
    describeProblem,
  };
  root.RoborockMap = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
