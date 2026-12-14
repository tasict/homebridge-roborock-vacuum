"use strict";

// Fields whose values never belong in a log: keys and tokens that give
// control of a vacuum or the account, and identifiers of the user, the
// vacuum and the home Wi-Fi. Debug logs are pasted into public issues, and a
// local key lets anyone on the LAN drive the vacuum. Follows the redaction of
// python-roborock's diagnostics (#1026). The nonce of a map request is the
// key its answer is encrypted with. Local IP addresses are kept: they are
// needed to diagnose the local connection.
const SENSITIVE_FIELDS = new Set(
  [
    "localKey",
    "local_key",
    "token",
    "rriot",
    "password",
    "secret",
    "username",
    "email",
    "account",
    "sn",
    "mac",
    "bssid",
    "ssid",
    "lat",
    "lon",
    "long",
    "latitude",
    "longitude",
    "geoName",
    "nonce",
  ].map((field) => field.toLowerCase())
);

const REDACTED = "**REDACTED**";
const MAX_DEPTH = 20;

// A copy of value with sensitive fields replaced. JSON held in a string, as
// in the stored HomeData state, is redacted too.
function redact(value, depth = 0) {
  if (depth > MAX_DEPTH) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value && typeof value === "object") {
    const copy = {};
    for (const [field, item] of Object.entries(value)) {
      copy[field] = SENSITIVE_FIELDS.has(field.toLowerCase())
        ? REDACTED
        : redact(item, depth + 1);
    }
    return copy;
  }
  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      return JSON.stringify(redact(JSON.parse(value), depth + 1));
    } catch {
      return value;
    }
  }
  return value;
}

// value as text for a log line, with sensitive fields replaced.
function forLog(value) {
  const redacted = redact(value);
  if (typeof redacted === "string") {
    return redacted;
  }
  try {
    return JSON.stringify(redacted);
  } catch {
    return String(redacted);
  }
}

module.exports = {
  forLog,
  redact,
};
