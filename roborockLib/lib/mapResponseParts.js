"use strict";

// A large map answer to get_map_v1 comes as several MQTT messages that share
// their frame's random and timestamp and are numbered by seq: every part but
// the last uses protocol 300, the last one protocol 301, and only the first
// part starts with the protocol 301 header (whose first bytes are this
// client's endpoint). Parts can arrive out of order, so they are kept until
// a run of consecutive parts starts with the header and ends with the last
// part. A small map is a single protocol 301 message.
//
// Layout as described by python-roborock (roborock/protocols/v1_protocol.py,
// Apache-2.0).

// Incomplete answers kept while their missing parts are on the way; the
// oldest is dropped first.
const MAX_PENDING_ANSWERS = 4;
// A map is at most a few hundred kilobytes; more parts than this means the
// key is being reused for something else.
const MAX_PARTS = 64;

/** Whether a payload starts with the header of an answer to this client. */
function isAnswerForEndpoint(payload, endpoint) {
  const header = Buffer.from(endpoint || "", "utf8");
  return (
    header.length > 0 &&
    payload.length >= header.length &&
    payload.subarray(0, header.length).equals(header)
  );
}

class MapResponseParts {
  constructor() {
    // "duid:random:timestamp" -> Map(seq -> { last, payload })
    this.pending = new Map();
  }

  /**
   * Take one protocol 300 or 301 message (already known not to be a photo).
   * Returns the whole map payload when this message completes one, the
   * message's own payload when it is a single-message answer, or null while
   * parts are missing.
   */
  add(duid, message, endpoint) {
    const key = `${duid}:${message.random}:${message.timestamp}`;
    const last = message.protocol === 301;
    const startsAnswer = (payload) => isAnswerForEndpoint(payload, endpoint);

    if (!last || this.pending.has(key)) {
      return this.addPart(
        key,
        message.seq,
        last,
        message.payload,
        startsAnswer
      );
    }
    if (!startsAnswer(message.payload)) {
      // Perhaps the last part of an answer whose other parts are still on
      // the way; keep it in case they come.
      this.remember(
        key,
        new Map([[message.seq, { last: true, payload: message.payload }]])
      );
      return null;
    }
    return message.payload;
  }

  addPart(key, seq, last, payload, startsAnswer) {
    const parts = this.pending.get(key) || new Map();
    this.pending.delete(key);
    parts.set(seq, { last, payload });
    if (parts.size > MAX_PARTS) {
      return null;
    }

    const seqs = [...parts.keys()].sort((a, b) => a - b);
    const first = seqs[0];
    const final = seqs[seqs.length - 1];
    const complete =
      parts.get(final).last &&
      final - first === seqs.length - 1 &&
      startsAnswer(parts.get(first).payload);
    if (!complete) {
      this.remember(key, parts);
      return null;
    }
    return Buffer.concat(seqs.map((part) => parts.get(part).payload));
  }

  remember(key, parts) {
    this.pending.set(key, parts);
    while (this.pending.size > MAX_PENDING_ANSWERS) {
      this.pending.delete(this.pending.keys().next().value);
    }
  }

  clear() {
    this.pending.clear();
  }
}

module.exports = {
  MapResponseParts,
  MAX_PENDING_ANSWERS,
  isAnswerForEndpoint,
};
