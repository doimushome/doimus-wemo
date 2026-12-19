"use strict";

const dgram = require("dgram");

const TIMEOUT = 5000;
const WEMO_PORTS = [49153, 49152, 49154, 49155];
const SSDP_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;
const SSDP_ST = "urn:Belkin:device:**";
const SSDP_TIMEOUT = 4000;

function extractXML(xml, tag) {
  const m = xml.match(new RegExp("<" + tag + ">(.*?)</" + tag + ">"));
  return m ? m[1] : null;
}

function deviceIdFromUDN(udn) {
  const cleaned = (udn || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return "wemo-" + cleaned.substring(0, 28);
}

function classifyDevice(modelName) {
  const n = modelName || "";
  if (/insight/i.test(n))
    return {
      type: "outlet",
      caps: ["on", "power", "energy"],
    };
  if (/dimmer/i.test(n)) return { type: "light", caps: ["on", "brightness"] };
  if (/motion|sensor/i.test(n)) return { type: "sensor", caps: ["motion"] };
  return { type: "switch", caps: ["on"] };
}

async function soapRequest(host, port, path, service, action, bodyFields) {
  let inner = "";
  if (bodyFields) {
    for (const k of Object.keys(bodyFields)) {
      inner += `<${k}>${bodyFields[k]}</${k}>`;
    }
  }
  const soap =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">\n' +
    "  <s:Body>\n" +
    `    <u:${action} xmlns:u="${service}">${inner}</u:${action}>\n` +
    "  </s:Body>\n" +
    "</s:Envelope>\n";

  const res = await fetch(`http://${host}:${port}${path}`, {
    method: "POST",
    headers: {
      SOAPACTION: `"${service}#${action}"`,
      "Content-Type": 'text/xml; charset="utf-8"',
      "Content-Length": String(Buffer.byteLength(soap)),
    },
    body: soap,
    signal: AbortSignal.timeout(TIMEOUT),
  });
  return await res.text();
}

async function tryDiscoverAtIP(ip) {
  for (const port of WEMO_PORTS) {
    try {
      const res = await fetch(`http://${ip}:${port}/setup.xml`, {
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (res.status !== 200) throw new Error("HTTP " + res.status);
      const xml = await res.text();
      const udn = extractXML(xml, "UDN");
      const modelName = extractXML(xml, "modelName");
      if (!udn || !modelName) continue;
      return {
        ip,
        port,
        udn,
        modelName,
        friendlyName: extractXML(xml, "friendlyName") || modelName,
      };
    } catch (e) {
      /* try next port */
    }
  }
  return null;
}

function ssdpDiscover() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    const seen = new Set();
    const locations = [];

    socket.on("message", (msg) => {
      const text = msg.toString();
      const m = text.match(/LOCATION:\s*(https?:\/\/[^\s\r\n]+)/i);
      if (m) {
        const loc = m[1].trim();
        if (!seen.has(loc)) {
          seen.add(loc);
          locations.push(loc);
        }
      }
    });

    socket.on("error", () => {});

    socket.bind(0, () => {
      const msg = Buffer.from(
        "M-SEARCH * HTTP/1.1\r\n" +
          "HOST: " +
          SSDP_ADDR +
          ":" +
          SSDP_PORT +
          "\r\n" +
          'MAN: "ssdp:discover"\r\n' +
          "MX: 3\r\n" +
          "ST: " +
          SSDP_ST +
          "\r\n" +
          "\r\n",
      );
      socket.setBroadcast(true);
      socket.send(msg, 0, msg.length, SSDP_PORT, SSDP_ADDR);
    });

    setTimeout(() => {
      try {
        socket.close();
      } catch (e) {
        /* ignore */
      }
      resolve(locations);
    }, SSDP_TIMEOUT);
  });
}

let log = null;
let pollTimer = null;
let pollInFlight = false;
const meta = new Map();
let savedApi = null;

async function fetchAndRegisterDevice(ip, api) {
  const info = await tryDiscoverAtIP(ip);
  if (!info) {
    log("warn", "No WeMo device found at " + ip);
    return null;
  }

  const deviceId = deviceIdFromUDN(info.udn);
  if (meta.has(deviceId)) return deviceId;

  const classified = classifyDevice(info.modelName);
  const name = info.friendlyName;

  const initial = {};
  if (classified.type === "sensor") {
    initial.motion = false;
  } else {
    initial.on = false;
    if (classified.type === "light") initial.brightness = 0;
  }

  api.registerDevice({
    id: deviceId,
    name,
    type: classified.type,
    capabilities: classified.caps,
    state: initial,
  });

  log("info",
    "Registered " + classified.type + ": " + name + " (" + info.modelName + ")",
  );

  meta.set(deviceId, {
    ip: info.ip,
    port: info.port,
    type: classified.type,
    lastState: initial,
  });

  return deviceId;
}

async function pollOneDevice(deviceId, info, api) {
  const xml = await soapRequest(
    info.ip,
    info.port,
    "/upnp/control/basic1",
    "urn:Belkin:service:basicevent:1",
    "GetBinaryState",
  );
  const state = extractXML(xml, "BinaryState");

  if (info.type === "sensor") {
    if (state !== null) {
      const motion = state !== "0";
      info.lastState.motion = motion;
      api.updateDeviceState(deviceId, { motion });
    }
    return;
  }

  if (info.type === "light") {
    const b = extractXML(xml, "brightness");
    if (state !== null) {
      const on = state !== "0";
      info.lastState.on = on;
      const update = { on };
      if (b !== null) {
        const brightness = parseInt(b, 10);
        info.lastState.brightness = brightness;
        update.brightness = brightness;
      }
      api.updateDeviceState(deviceId, update);
    }
    return;
  }

  if (state !== null) {
    const on = state !== "0";
    const update = { on };

    if (info.type === "outlet") {
      try {
        const insightXml = await soapRequest(
          info.ip,
          info.port,
          "/upnp/control/insight1",
          "urn:Belkin:service:insight:1",
          "GetInsightParams",
        );
        const raw = extractXML(insightXml, "InsightParams");
        if (raw) {
          const params = raw.split("|");
          const powerMW = parseInt(params[7], 10);
          const todayWm = parseFloat(params[8]);
          if (!isNaN(powerMW)) update.power = Math.round(powerMW / 1000);
          if (!isNaN(todayWm)) update.energy = Math.round(todayWm / 60000);
        }
      } catch (e) {
        /* insight not available */
      }
    }

    const prev = info.lastState;
    if (Object.keys(update).some((k) => update[k] !== prev[k])) {
      api.updateDeviceState(deviceId, update);
      Object.assign(prev, update);
    }
  }
}

// Discovery action: reuses the plugin's own SSDP scan, then reads each hit's
// friendly name over HTTP. No credentials are involved.
async function discoverCandidates() {
  const locations = await ssdpDiscover();
  const candidates = [];
  const seen = new Set();
  for (const loc of locations) {
    let ip = null;
    try {
      ip = new URL(loc).hostname;
    } catch (e) {}
    if (!ip || seen.has(ip)) continue;
    seen.add(ip);
    const info = await tryDiscoverAtIP(ip);
    candidates.push({ name: info ? info.friendlyName : ip, ip });
  }
  return candidates;
}

// Test action: connect with the config the plugin currently holds.
async function testConfig() {
  const config = savedApi?.getConfig?.() || {};
  const ips = (config.devices || []).filter(Boolean);

  if (ips.length === 0) {
    const candidates = await discoverCandidates();
    if (candidates.length === 0) return { ok: false, message: "No WeMo devices found on the network." };
    return { ok: true, message: `Found ${candidates.length} device(s): ${candidates.map((c) => c.name).join(", ")}.` };
  }

  const reachable = [];
  const unreachable = [];
  for (const ip of ips) {
    const info = await tryDiscoverAtIP(ip);
    if (info) reachable.push(info.friendlyName);
    else unreachable.push(ip);
  }
  if (reachable.length === 0) return { ok: false, message: `No WeMo device answered at ${ips.join(", ")}.` };
  if (unreachable.length > 0) {
    return { ok: true, message: `Found ${reachable.join(", ")}. Unreachable: ${unreachable.join(", ")}.` };
  }
  return { ok: true, message: `Found ${reachable.join(", ")}.` };
}

module.exports = {
  start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[WeMo] ${msg}`);

    api.onAction(async (action) => {
      if (action === "discover") return { candidates: await discoverCandidates() };
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    const ips = (config.devices || []).filter(Boolean);
    const pollInterval = (config.pollInterval || 10) * 1000;

    log("info",
      "Initializing WeMo plugin with " + ips.length + " configured device(s)",
    );

    async function init() {
      if (ips.length === 0) {
        log("info", "Scanning for WeMo devices via SSDP...");
        try {
          for (const candidate of await discoverCandidates()) {
            try {
              await fetchAndRegisterDevice(candidate.ip, api);
            } catch (e) {
              log("warn", "SSDP device setup failed: " + e.message);
            }
          }
        } catch (e) {
          log("error", "SSDP discovery error: " + e.message);
        }
      }

      for (const ip of ips) {
        try {
          const devId = await fetchAndRegisterDevice(ip, api);
          if (devId) {
            const info = meta.get(devId);
            if (info) {
              try {
                await pollOneDevice(devId, info, api);
              } catch (e) {
                /* initial poll skipped */
              }
            }
          }
        } catch (e) {
          log("warn", "Device setup failed for " + ip + ": " + e.message);
        }
      }
    }

    init().catch((e) => log("error", "Init error: " + e.message));

    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        for (const [deviceId, info] of meta) {
          try {
            await pollOneDevice(deviceId, info, api);
          } catch (e) {
            log("debug", "Poll error for " + deviceId + ": " + e.message);
          }
        }
      } finally {
        pollInFlight = false;
      }
    }, pollInterval);
    pollTimer.unref();

    api.onCommand(async (deviceId, key, value) => {
      const info = meta.get(deviceId);
      if (!info) return;

      try {
        if (key === "on") {
          const body = { BinaryState: value ? 1 : 0 };
          await soapRequest(
            info.ip,
            info.port,
            "/upnp/control/basic1",
            "urn:Belkin:service:basicevent:1",
            "SetBinaryState",
            body,
          );
          info.lastState.on = value === true;
          api.updateDeviceState(deviceId, { on: value === true });
        } else if (key === "brightness") {
          const b = Math.max(0, Math.min(100, Math.round(value)));
          const body = { BinaryState: b > 0 ? 1 : 0, brightness: b };
          await soapRequest(
            info.ip,
            info.port,
            "/upnp/control/basic1",
            "urn:Belkin:service:basicevent:1",
            "SetBinaryState",
            body,
          );
          info.lastState.brightness = b;
          api.updateDeviceState(deviceId, { brightness: b, on: b > 0 });
        }
      } catch (e) {
        log("error", "Command failed for " + deviceId + ": " + e.message);
      }
    });
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    meta.clear();
  },
  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
