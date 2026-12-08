// @description Reply to (ctrl + up/down) and edit (ctrl + shift + up/down) messages via keybinds (port from Vencord QuickReply)
// @version 1.4.3
// @author itszxy
// @permissions gateway discord
// @platform desktop

// QuickReply — Sunbird port of Vencord's QuickReply
// (https://github.com/Vendicated/Vencord/blob/main/src/plugins/quickReply/index.ts)
//
//   Ctrl+Up / Ctrl+Down            reply to the previous / next message
//   Ctrl+Shift+Up / Ctrl+Shift+Down  move through your own messages to edit
//
// On macOS `ctrl` in addShortcut means Command, matching Vencord's Meta key.
//
// How this maps onto Phoenix:
// - Keybinds: phoenix.ui.addShortcut (arrow keys need a build with the GPUI
//   shortcut hook; where it is missing, `up`/`down` registration throws and
//   we log a warning instead of breaking).
// - Current channel / user / messages: Phoenix's cache via phoenix.stores.sql
//   (meta `selected` / `me`, messages keyed `<channel>:<id padded to 20>`).
//   A channel's messages are fetched once into an in-memory list that gateway
//   create/update/delete hooks keep fresh, so a key press is a cache lookup
//   plus one pending-reply command — not a SQL query and 200 JSON parses.
// - Scrolling to the target: Phoenix's virtualized list only renders visible
//   rows, and our accessory render runs for each mounted row, so we know
//   which messages are on screen. When a press lands on a message that
//   hasn't rendered recently, we jump to it with the libdiscord
//   "jump_to_message" command — Vencord's jump-if-offscreen, without
//   scrolling on every step through visible messages.
// - Setting a reply: the libdiscord store command behind Phoenix's own Reply
//   menu item, phoenix.discord.command("set_pending_reply", ...). Phoenix's
//   own highlight for that state doesn't reliably repaint on desktop, so we
//   draw our own marker: a tint on the targeted message (Discord blurple
//   #5865F2 for reply, amber for edit), moved by calling its update() after
//   each change, which also invalidates the message list. Navigation
//   updates the tracked reply optimistically and sends writes in press order
//   (at most one in flight, duplicates skipped), so each press highlights
//   immediately instead of queueing up. Phoenix's
//   actual pending reply is re-read when the last sync is stale (>750 ms) or
//   the channel changed, which keeps menu-set replies in sync without paying
//   a command round-trip on every press.
// - Blocked/ignored filtering: /users/@me/relationships (type 2 = blocked,
//   user_ignored = ignored), refreshed in the background, cached for a minute.
// - Edit: Phoenix has no plugin-callable way to open the message editor
//   (edit mode lives in the chat pane; there is no pending-edit store
//   command). Ctrl+Shift+Up/Down therefore walks your own messages the same
//   way Vencord does and copies the target's text, with a toast explaining
//   why. See README.md.

const settings = phoenix.settings.define({
  shouldMention: {
    type: "select",
    title: "Ping reply by default",
    description: "Ping the author when replying with Ctrl+Up/Down",
    options: [
      { value: "enabled", label: "Enabled" },
      { value: "disabled", label: "Disabled" },
    ],
    default: "enabled",
  },
  ignoreBlockedAndIgnored: {
    type: "switch",
    title: "Ignore blocked/ignored users",
    description: "Ignore messages by blocked/ignored users when navigating",
    default: true,
  },
  hello: {
    type: "button",
    title: "Log available libdiscord commands",
    description:
      "Runs command(\"hello\") and logs the result to the Settings console — look for edit-related names",
    onPress() {
      phoenix.discord
        .command("hello")
        .then((r) => phoenix.log.info("quickReply hello:", (JSON.stringify(r) ?? String(r)).slice(0, 8000)))
        .catch((err) => phoenix.log.error("quickReply hello:", String(err)));
    },
  },
});

// Message types a reply can attach to (Vencord's MessageTypeSets.REPLYABLE:
// DEFAULT, APPLICATION_COMMAND, MESSAGE_REPLY).
const REPLYABLE = new Set([0, 18, 19]);
const EPHEMERAL = 64; // MessageFlags.EPHEMERAL
const FETCH_LIMIT = 200; // most recent cached messages loaded per channel
const MAX_KEEP = 300; // in-memory list cap per channel (oldest dropped)
const MAX_CHANNELS = 4; // channel lists kept in memory (LRU)
const RELATIONSHIPS_TTL_MS = 60_000;
const PENDING_SYNC_TTL_MS = 750;

let currentlyReplyingId = null;
let currentlyEditingId = null;
// Which end the cursor last stepped past ("top" = oldest, "bottom" = newest)
// to clear. While set, pressing further in that direction stays cleared
// instead of wrapping/toggling the way Vencord's null-cursor handling does.
let replyBoundary = null;
let editBoundary = null;
let lastChannelId = null;
let meIdCache = null;
let mePromise = null;
let blockedOrIgnored = new Set();
let blockedLoadedAt = 0;
let blockedPromise = null;
// Bumped on every local pending-reply change; a sync that started before the
// bump is stale and must not overwrite the optimistic state.
let replySeq = 0;
let lastSyncAt = 0;
let lastSyncChannel = null;
// Per-channel message lists: { asc, replyList, editList, ...Sig, loading }.
const channelCache = new Map();

const pad20 = (id) => String(id).padStart(20, "0");
const strId = (v) => (v == null ? null : String(v));

function parseJson(text) {
  if (text == null) return null;
  if (typeof text === "object") return text;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Snowflakes compare by length, then lexically (all our ids are digit strings).
function compareIds(a, b) {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

async function metaValue(key) {
  const rows = await phoenix.stores.sql(
    "SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = ? LIMIT 1",
    key,
  );
  return parseJson(rows[0]?.v);
}

async function selectedChannelId() {
  const selected = await metaValue("selected");
  return strId(selected?.channel_id ?? selected?.channelId ?? selected?.id);
}

function ensureMe() {
  if (meIdCache) return Promise.resolve(meIdCache);
  if (!mePromise) {
    mePromise = metaValue("me")
      .then((me) => {
        meIdCache = strId(me?.id);
        return meIdCache;
      })
      .catch(() => null)
      .finally(() => {
        mePromise = null;
      });
  }
  return mePromise;
}

// Recent messages of a channel, newest first. Message cache keys are
// `<channel>:<message id padded to 20>`; some builds pad the channel segment
// too, so try the padded prefix first (as Phoenix's own store code does) and
// fall back to the raw id. Only called on a channel's first visit.
async function recentMessages(channelId) {
  for (const prefix of [...new Set([pad20(channelId), String(channelId)])]) {
    const rows = await phoenix.stores
      .sql(
        `SELECT CAST(v AS TEXT) AS v FROM messages WHERE k LIKE ? ORDER BY k DESC LIMIT ${FETCH_LIMIT}`,
        `${prefix}:%`,
      )
      .catch(() => []);
    const messages = rows.map((r) => parseJson(r.v)).filter((m) => m && m.id != null);
    if (messages.length) return messages;
  }
  return [];
}

function cachedEntry(channelId) {
  const entry = channelCache.get(channelId);
  if (entry) {
    channelCache.delete(channelId);
    channelCache.set(channelId, entry); // mark recently used
  }
  return entry;
}

async function ensureChannelList(channelId) {
  let entry = cachedEntry(channelId);
  if (entry) {
    if (entry.loading) await entry.loading;
    return entry;
  }
  entry = { asc: [], replyList: null, editList: null, replySig: null, editSig: null, loading: null };
  channelCache.set(channelId, entry);
  while (channelCache.size > MAX_CHANNELS) {
    channelCache.delete(channelCache.keys().next().value);
  }
  entry.loading = recentMessages(channelId)
    .then((msgs) => {
      entry.asc = msgs.reverse();
    })
    .catch((err) => phoenix.log.warn("quickReply: could not load channel messages:", err))
    .finally(() => {
      entry.loading = null;
    });
  await entry.loading;
  return entry;
}

function upsertMessage(entry, message) {
  const id = strId(message?.id);
  if (!id) return;
  let lo = 0;
  let hi = entry.asc.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareIds(strId(entry.asc[mid].id), id) < 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo < entry.asc.length && strId(entry.asc[lo].id) === id) entry.asc[lo] = message;
  else entry.asc.splice(lo, 0, message);
  while (entry.asc.length > MAX_KEEP) entry.asc.shift();
  entry.replyList = null;
  entry.editList = null;
}

function removeMessage(entry, id) {
  const at = entry.asc.findIndex((m) => strId(m.id) === id);
  if (at === -1) return;
  entry.asc.splice(at, 1);
  entry.replyList = null;
  entry.editList = null;
}

// Filtered oldest-first lists per channel, recomputed only when the list, the
// blocked set or the ignore setting changed since they were last built.
function navigableList(entry, isReply, meId) {
  const listKey = isReply ? "replyList" : "editList";
  const sigKey = isReply ? "replySig" : "editSig";
  const sig = String(settings.ignoreBlockedAndIgnored);
  if (entry[listKey] && entry[sigKey] === sig) return entry[listKey];
  const ignoreBlocked = settings.ignoreBlockedAndIgnored;
  const list = entry.asc.filter((m) => {
    if (m.deleted) return false;
    if (!isReply && strId(m.author?.id) !== meId) return false; // editing only own messages
    if (!REPLYABLE.has(m.type ?? 0)) return false;
    if (((m.flags ?? 0) & EPHEMERAL) !== 0) return false;
    if (ignoreBlocked && blockedOrIgnored.has(strId(m.author?.id))) return false;
    return true;
  });
  entry[listKey] = list;
  entry[sigKey] = sig;
  return list;
}

// Step a cursor through the list. Vencord's version lands on the newest
// message whenever there is no current one, which makes repeated presses at
// an end toggle (newest <-> cleared) or wrap (oldest -> cleared -> newest).
// Here stepping past an end clears once and stays cleared until you press
// back the other way, which re-enters from that same end. With no cursor and
// no boundary memory, either direction enters at the newest message.
function stepCursor(listAsc, currentId, boundary, isUp) {
  if (!listAsc.length) return { target: null, boundary };
  const idx = currentId == null ? -1 : listAsc.findIndex((m) => strId(m.id) === currentId);
  if (idx === -1) {
    if (boundary === "top") return isUp ? { target: null, boundary } : { target: listAsc[0], boundary: null };
    if (boundary === "bottom" && !isUp) return { target: null, boundary };
    return { target: listAsc[listAsc.length - 1], boundary: null };
  }
  const i = isUp ? idx - 1 : idx + 1;
  if (i < 0) return { target: null, boundary: "top" };
  if (i >= listAsc.length) return { target: null, boundary: "bottom" };
  return { target: listAsc[i], boundary: null };
}

// Background refresh; navigation never waits on it. The set in memory is what
// filters use, so the first press after startup may still let a blocked author
// through until the first load lands (it is kicked off at plugin load).
function maybeRefreshBlocked() {
  if (!settings.ignoreBlockedAndIgnored) return;
  if (blockedPromise || Date.now() - blockedLoadedAt < RELATIONSHIPS_TTL_MS) return;
  blockedPromise = phoenix.discord
    .get("/users/@me/relationships")
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = res.json();
      const next = new Set();
      if (Array.isArray(list)) {
        for (const rel of list) {
          const id = strId(rel?.id ?? rel?.user?.id);
          if (!id) continue;
          if (rel.type === 2 || rel.user_ignored === true) next.add(id); // blocked / ignored
        }
      }
      blockedOrIgnored = next;
      blockedLoadedAt = Date.now();
      for (const entry of channelCache.values()) {
        entry.replyList = null;
        entry.editList = null;
      }
    })
    .catch((err) => {
      phoenix.log.warn("quickReply: could not load relationships:", err);
      blockedLoadedAt = 0; // retry on a later press
    })
    .finally(() => {
      blockedPromise = null;
    });
}

// Re-read Phoenix's pending reply, but only when the last sync is stale or the
// channel changed — within the TTL the optimistic local state is authoritative
// (it reflects our own writes) and a command round-trip would just add lag.
async function syncPendingReply(channelId) {
  if (channelId === lastSyncChannel && Date.now() - lastSyncAt < PENDING_SYNC_TTL_MS) return;
  // Let any in-flight write land first: reading the pending reply before our
  // own set_pending_reply applies would resurrect the previous target and
  // overwrite the optimistic state.
  while (writeRunning) {
    try {
      await writeChain;
    } catch {
      break;
    }
  }
  const seqAtStart = replySeq;
  try {
    const r = await phoenix.discord.command("get_pending_reply", { channel_id: channelId });
    lastSyncAt = Date.now();
    lastSyncChannel = channelId;
    if (seqAtStart !== replySeq || channelId !== lastChannelId) return; // superseded
    currentlyReplyingId = strId(
      r?.message_id ?? r?.messageId ?? r?.id ?? r?.reply?.message_id ?? r?.reply?.id,
    );
    if (currentlyReplyingId) replyBoundary = null;
    refreshMarker();
    phoenix.log.info(
      `quickReply sync: pending=${currentlyReplyingId} (keys: ${r && typeof r === "object" ? Object.keys(r).join(",") : typeof r})`,
    );
  } catch {}
}

function shouldMention(message, meId) {
  if (strId(message.author?.id) === meId) return false;
  return settings.shouldMention !== "disabled";
}

// Pending-reply writes are sent promptly, in press order, at most one in
// flight. Deliberately no debounce/settle delay: holding a write back makes
// the highlight lag a press behind and then jump, which reads as skipping.
// A press arriving while a command is still in flight replaces the queued
// target (the in-flight one lands first, then the latest), and a target
// Phoenix already has is never re-sent.
let writePending = null;
let writeRunning = false;
let writeChain = Promise.resolve();
let lastSentKey = null;
function enqueuePendingReply(channelId, message, meId) {
  replySeq++;
  currentlyReplyingId = message ? strId(message.id) : null; // optimistic
  const key = `${channelId}|${message ? strId(message.id) : ""}`;
  if (key === lastSentKey) {
    writePending = null; // already the live value; drop any queued older write
    return;
  }
  writePending = { channelId, message, meId, key };
  if (!writeRunning) writeChain = pumpPendingReplyWrites();
}

async function pumpPendingReplyWrites() {
  writeRunning = true;
  while (writePending) {
    const job = writePending;
    writePending = null;
    if (job.key === lastSentKey) continue;
    try {
      await phoenix.discord.command("set_pending_reply", {
        channel_id: job.channelId,
        reply: job.message
          ? {
              message_id: String(job.message.id),
              author_id: String(job.message.author.id),
              should_mention: shouldMention(job.message, job.meId),
              show_mention_toggle: strId(job.message.author?.id) !== job.meId,
              swiped: false,
            }
          : null,
      });
      lastSentKey = job.key;
      // Move the marker (and force a list repaint) now the store has landed.
      refreshMarker();
    } catch (err) {
      phoenix.log.error("quickReply: set pending reply failed:", err);
    }
  }
  writeRunning = false;
}

async function navigate(isUp, isReply) {
  const channelId = await selectedChannelId().catch(() => null);
  if (!channelId) {
    phoenix.log.warn("quickReply: no open channel (meta selected not found yet)");
    return;
  }
  if (channelId !== lastChannelId) {
    lastChannelId = channelId;
    currentlyReplyingId = null;
    currentlyEditingId = null;
    replyBoundary = null;
    editBoundary = null;
  }
  const meId = await ensureMe();
  if (isReply) {
    maybeRefreshBlocked();
    await syncPendingReply(channelId);
  }
  const entry = await ensureChannelList(channelId);
  const list = navigableList(entry, isReply, meId);

  if (isReply) {
    const step = stepCursor(list, currentlyReplyingId, replyBoundary, isUp);
    replyBoundary = step.boundary;
    phoenix.log.info(
      `quickReply press ${isUp ? "up" : "down"}: ch=${channelId} list=${list.length} current=${currentlyReplyingId} -> ${step.target ? strId(step.target.id) : "(clear)"}`,
    );
    // Stepping past the end clears any pending reply.
    enqueuePendingReply(channelId, step.target, meId);
    jumpIfOffscreen(channelId, step.target);
    return;
  }

  const step = stepCursor(list, currentlyEditingId, editBoundary, isUp);
  editBoundary = step.boundary;
  const target = step.target;
  currentlyEditingId = target ? strId(target.id) : null;
  refreshMarker();
  jumpIfOffscreen(channelId, target);
  if (!target) return;
  // Phoenix exposes no way to open the editor (see header), so copy instead.
  phoenix.ui.copy(target.content ?? "");
  phoenix.ui.toast(
    "QuickReply: Phoenix can't open the editor from a plugin — message copied, paste to edit it",
  );
  phoenix.log.info("quickReply: edit target (editor not opened):", target.id);
}

// Keep cached channel lists fresh from the gateway (already used for stores).
try {
  const gw = phoenix.gateway;
  if (gw?.messageCreate) {
    phoenix.on(gw.messageCreate, (m) => {
      const entry = cachedEntry(strId(m?.channel_id));
      if (entry) upsertMessage(entry, m);
      if (meIdCache && strId(m?.author?.id) === meIdCache) {
        // Sending a reply consumes the pending reply.
        if (currentlyReplyingId && strId(m?.message_reference?.message_id) === currentlyReplyingId) {
          currentlyReplyingId = null;
          replyBoundary = null;
          replySeq++;
          refreshMarker();
        }
      }
    });
  }
  if (gw?.messageUpdate) {
    phoenix.on(gw.messageUpdate, (m) => {
      const entry = cachedEntry(strId(m?.channel_id));
      if (entry) upsertMessage(entry, m);
      // A finished edit clears the tracked edit target, like Vencord's
      // MESSAGE_END_EDIT flux handler.
      if (
        meIdCache &&
        strId(m?.author?.id) === meIdCache &&
        strId(m?.id) === currentlyEditingId
      ) {
        currentlyEditingId = null;
        editBoundary = null;
        refreshMarker();
      }
    });
  }
  if (gw?.messageDelete) {
    phoenix.on(gw.messageDelete, (m) => {
      const entry = cachedEntry(strId(m?.channel_id));
      if (entry && m?.id != null) removeMessage(entry, strId(m.id));
      if (strId(m?.id) === currentlyEditingId) {
        currentlyEditingId = null;
        editBoundary = null;
        refreshMarker();
      }
      if (strId(m?.id) === currentlyReplyingId) {
        currentlyReplyingId = null;
        replyBoundary = null;
        replySeq++;
        refreshMarker();
      }
    });
  }
  if (gw?.messageDeleteBulk) {
    phoenix.on(gw.messageDeleteBulk, (m) => {
      const entry = cachedEntry(strId(m?.channel_id));
      if (!entry) return;
      for (const id of m?.ids ?? []) removeMessage(entry, strId(id));
    });
  }
} catch {}

// Selection marker accessory: a tint on the targeted message's author/text
// (and an accent bar) — Discord blurple (#5865F2) for the reply target,
// amber for the edit target, nothing elsewhere. No dot/text line is drawn.
// Its update() also invalidates the message list, which is how the marker
// gets redrawn after each change. Removed automatically on unload.
// (Installing this accessory also lets render() observe which rows are
// mounted, for jump-if-offscreen above.)
const DISCORD_BLURPLE = 0xff5865f2; // #5865F2, Discord's blurple
const EDIT_TINT = 0xfff0b232;
// Message ids the accessory has rendered recently — i.e. rows the virtualized
// list currently has mounted. A target outside this set is off-screen.
const renderedAt = new Map();
function refreshMarker() {
  try {
    highlightRedraw?.update?.();
  } catch {}
}
function jumpIfOffscreen(channelId, target) {
  if (!target) return;
  const id = strId(target.id);
  const seen = renderedAt.get(id);
  if (seen && Date.now() - seen < 3000) return;
  phoenix.discord
    .command("jump_to_message", { channel_id: channelId, message_id: id })
    .catch((err) => phoenix.log.warn("quickReply: jump_to_message failed:", err));
}
let highlightRedraw = null;
try {
  highlightRedraw = phoenix.ui.addMessageAccessory({
    render: (ctx) => {
      const id = strId(ctx?.messageId);
      if (!id) return null;
      renderedAt.set(id, Date.now());
      if (renderedAt.size > 2000) {
        let drop = 0;
        for (const key of renderedAt.keys()) {
          renderedAt.delete(key);
          if (++drop >= 500) break;
        }
      }
      // Tint only (no text/icon/dot): tint colors the message's author and
      // text and adds an accent bar, so the selection is visible on the
      // text itself with no extra line under the message.
      if (id === currentlyReplyingId) {
        return { tint: DISCORD_BLURPLE };
      }
      if (id === currentlyEditingId) {
        return { tint: EDIT_TINT };
      }
      return null;
    },
  });
} catch (err) {
  phoenix.log.warn("quickReply: could not register selection marker accessory:", err);
}

// Warm the caches at load so even the first press does no fetching: current
// user, blocked/ignored set, and the open channel's message list.
maybeRefreshBlocked();
void ensureMe();
void (async () => {
  try {
    const channelId = await selectedChannelId();
    if (!channelId) return;
    lastChannelId = channelId;
    await ensureChannelList(channelId);
    await syncPendingReply(channelId);
  } catch {}
})();

let warnedUnavailable = false;
function bind(key, shift, run) {
  if (!phoenix.ui.addShortcut) {
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      phoenix.log.warn(
        "quickReply: phoenix.ui.addShortcut is unavailable on this build (arrow shortcuts need the desktop shortcut hook)",
      );
    }
    return;
  }
  try {
    phoenix.ui.addShortcut({ key, ctrl: true, shift, run });
    phoenix.log.info(`quickReply bound Ctrl+${shift ? "Shift+" : ""}${key}`);
  } catch (err) {
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      phoenix.log.warn(`quickReply: could not bind Ctrl+${shift ? "Shift+" : ""}${key} on this build:`, err);
    }
  }
}

// Navigation is serialized: with the message cache warm, each step is cheap,
// and running presses one-at-a-time keeps the optimistic reply state, the
// pending-reply syncs and the writes in the order the keys were pressed.
// (Writes are sent in order in the background.)
let pressChain = Promise.resolve();
const press = (isUp, isReply) => {
  const task = pressChain
    .then(() => navigate(isUp, isReply))
    .catch((err) => phoenix.log.error("quickReply:", err));
  pressChain = task;
  return task;
};

bind("up", false, () => press(true, true));
bind("down", false, () => press(false, true));
bind("up", true, () => press(true, false));
bind("down", true, () => press(false, false));
