// @description Reply to (ctrl + up/down) and edit (ctrl + shift + up/down) messages via keybinds (port from Vencord QuickReply)
// @version 1.5.5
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
//   which messages are on screen. We call the libdiscord "jump_to_message"
//   command only for targets Phoenix has loaded — inside the mounted window,
//   or inside the loaded window reported by libdiscord's own "get_messages"
//   command (the same source the native WASM QuickReply ports use) — and
//   only when the open channel still matches. Jumping to a message Phoenix
//   has not loaded makes libdiscord fetch it from a non-Tokio thread, which
//   panics ("there is no reactor running", task/rt.rs) and crashes the app,
//   so targets outside the loaded window are left for manual scrolling.
//   If get_messages is unavailable or returns an unexpected shape, the
//   mounted-window gate alone applies.
// - Setting a reply: the libdiscord store command behind Phoenix's own Reply
//   menu item, phoenix.discord.command("set_pending_reply", ...). Phoenix's
//   own highlight for that state doesn't reliably repaint on desktop, so we
//   draw our own marker: a tint on the targeted message (Discord blurple
//   #5865F2 for reply, amber for edit), moved by calling its per-message
//   update(messageId) after each change (a full-list update() remains as a
//   setting fallback). Navigation
//   updates the tracked reply optimistically and sends writes in press order
//   (at most one in flight, duplicates skipped), so each press highlights
//   immediately instead of queueing up. Phoenix's
//   actual pending reply is re-read when the last sync is stale (>750 ms) or
//   the channel changed, and a background poll (~800 ms) follows manual
//   menu replies so the tint never sits on a different message than the
//   one Phoenix has pending.
// - Blocked/ignored filtering: /users/@me/relationships (type 2 = blocked,
//   user_ignored = ignored), refreshed in the background, cached for a minute.
// - Edit: Phoenix has no plugin-callable way to open the message editor
//   (edit mode lives in the chat pane; there is no pending-edit store
//   command). Ctrl+Shift+Up/Down therefore walks your own messages the same
//   way Vencord does and copies the target's text, with a toast explaining
//   why (the copy/toast/highlight-only behaviour is a setting). See README.md.
//
// Fallbacks that need no extra permission: /quickreply-* slash commands (for
// builds without the GPUI shortcut hook, where the keybinds cannot bind) and
// "QuickReply:" rows in the message menu. The accessory render also uses
// ctx.channelId / ctx.currentUserId / ctx.message when a build provides them
// (phoenix.d.ts MessageContext), falling back to the SQL cache and the
// rendered-row inference when they are null.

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
  jumpToTarget: {
    type: "switch",
    title: "Jump to the targeted message",
    description:
      "Scroll to the reply/edit target when it is off-screen (only within the window Phoenix has already loaded)",
    default: true,
  },
  editAction: {
    type: "select",
    title: "Edit navigation (Ctrl+Shift+Up/Down)",
    description:
      "Phoenix can't open the editor from a plugin, so walking your own messages either copies the text or only highlights it",
    options: [
      { value: "copy", label: "Copy message text + toast" },
      { value: "copy-silent", label: "Copy message text, no toast" },
      { value: "highlight", label: "Highlight only (don't copy)" },
    ],
    default: "copy",
  },
  markerRefresh: {
    type: "select",
    title: "Selection marker redraw",
    description:
      "Targeted redraws only the old/new highlighted messages; Full redraws the whole message list (try it if the tint ever gets stuck on older builds)",
    options: [
      { value: "targeted", label: "Targeted (per message)" },
      { value: "full", label: "Full list redraw" },
    ],
    default: "targeted",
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
let blockedVersion = 0; // bumped when the blocked/ignored set changes (list signatures)
let blockedLoadedAt = 0;
let blockedPromise = null;
// Bumped on every local pending-reply change; a sync that started before the
// bump is stale and must not overwrite the optimistic state.
let replySeq = 0;
let syncWarned = false;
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

function noteMeId(id) {
  const s = strId(id);
  if (s && !meIdCache) meIdCache = s;
}

function ensureMe() {
  if (meIdCache) return Promise.resolve(meIdCache);
  if (!mePromise) {
    mePromise = (async () => {
      // The SQL `me` row is the proven path; phoenix.discord.me() (from
      // phoenix.d.ts) is the fallback for builds where that row is absent.
      const fromMeta = strId((await metaValue("me").catch(() => null))?.id);
      if (fromMeta) return fromMeta;
      try {
        return strId((await phoenix.discord.me())?.id);
      } catch {
        return null;
      }
    })()
      .then((id) => {
        if (id) meIdCache = id;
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
  // Distinguish "query succeeded, channel really is empty" from "the store
  // could not be read at all": the caller must not treat a failed load as an
  // empty channel (a press would then clear a pending reply it never saw).
  let anyOk = false;
  for (const prefix of [...new Set([pad20(channelId), String(channelId)])]) {
    let rows;
    try {
      rows = await phoenix.stores.sql(
        `SELECT CAST(v AS TEXT) AS v FROM messages WHERE k LIKE ? ORDER BY k DESC LIMIT ${FETCH_LIMIT}`,
        `${prefix}:%`,
      );
      anyOk = true;
    } catch {
      rows = [];
    }
    const messages = rows.map((r) => parseJson(r.v)).filter((m) => m && m.id != null);
    if (messages.length) return messages;
  }
  if (!anyOk) throw new Error("message cache query failed");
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
  if (entry?.loading) await entry.loading;
  // An empty list is not cached as valid: the first fetch for a channel can
  // race a locked/unsettled store and come back empty, which would wedge
  // every press in that channel until a new message arrived. Refetch instead.
  if (entry && entry.asc.length) return entry;
  // A channel that loaded successfully and really is empty should not be
  // re-queried on every press; gateway creates populate it from here. The
  // window is short because a just-opened channel's store can still be
  // settling and come back empty once — that case must recover quickly.
  if (entry && entry.loadOkAt && Date.now() - entry.loadOkAt < 5_000) return entry;
  if (!entry) {
    entry = {
      asc: [],
      replyList: null,
      editList: null,
      replySig: null,
      editSig: null,
      loading: null,
      loadFailed: false,
      loadOkAt: 0,
      channelId,
    };
    channelCache.set(channelId, entry);
    while (channelCache.size > MAX_CHANNELS) {
      const evictedId = channelCache.keys().next().value;
      const evicted = channelCache.get(evictedId);
      if (evicted) for (const m of evicted.asc) messageChannel.delete(strId(m.id));
      channelCache.delete(evictedId);
    }
  }
  entry.loading = recentMessages(channelId)
    .then((msgs) => {
      entry.asc = msgs.reverse();
      entry.loadFailed = false;
      entry.loadOkAt = Date.now();
      for (const m of entry.asc) messageChannel.set(strId(m.id), channelId);
      entry.replyList = null;
      entry.editList = null;
    })
    .catch((err) => {
      entry.loadFailed = entry.asc.length === 0;
      entry.loadOkAt = 0;
      phoenix.log.warn("quickReply: could not load channel messages:", err);
    })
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
  if (entry.channelId) messageChannel.set(id, entry.channelId);
  while (entry.asc.length > MAX_KEEP) {
    const dropped = entry.asc.shift();
    if (dropped) messageChannel.delete(strId(dropped.id));
  }
  entry.replyList = null;
  entry.editList = null;
}

function removeMessage(entry, id) {
  const at = entry.asc.findIndex((m) => strId(m.id) === id);
  if (at === -1) return;
  entry.asc.splice(at, 1);
  messageChannel.delete(id);
  entry.replyList = null;
  entry.editList = null;
}

// Filtered oldest-first lists per channel, recomputed only when the list, the
// blocked set or the ignore setting changed since they were last built.
function navigableList(entry, isReply, meId) {
  const listKey = isReply ? "replyList" : "editList";
  const sigKey = isReply ? "replySig" : "editSig";
  // The signature must cover everything the filter reads: the setting, the
  // blocked set version, and (for edits) the current user id.
  const sig =
    String(settings.ignoreBlockedAndIgnored) + "|" + blockedVersion + "|" + (isReply ? "" : (strId(meId) ?? ""));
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
    if (currentId != null) {
      // Orphan cursor: the tracked message is not in the navigable list
      // (deleted, its author just became blocked, or it predates the fetched
      // window — e.g. a manual menu reply to an old message). Step to the
      // neighbour by snowflake order instead of resetting to the newest.
      let lo = 0;
      let hi = listAsc.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (compareIds(strId(listAsc[mid].id), currentId) < 0) lo = mid + 1;
        else hi = mid;
      }
      if (isUp) {
        return lo > 0 ? { target: listAsc[lo - 1], boundary: null } : { target: null, boundary: "top" };
      }
      return lo < listAsc.length ? { target: listAsc[lo], boundary: null } : { target: null, boundary: "bottom" };
    }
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
      blockedVersion++;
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
async function syncPendingReply(channelId, force = false) {
  if (!force && channelId === lastSyncChannel && Date.now() - lastSyncAt < PENDING_SYNC_TTL_MS) return;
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
    const syncedId = strId(
      r?.message_id ?? r?.messageId ?? r?.id ?? r?.reply?.message_id ?? r?.reply?.id,
    );
    syncWarned = false;
    // Phoenix's actual pending reply is now the source of truth for duplicate
    // suppression. Without this, a reply cleared outside the plugin (menu,
    // sending, Escape) leaves lastSentKey pointing at the old target and a
    // later press back to that same message would wrongly skip the write.
    lastSentKey = `${channelId}|${syncedId ?? ""}`;
    const changed = syncedId !== currentlyReplyingId;
    currentlyReplyingId = syncedId;
    if (currentlyReplyingId) replyBoundary = null;
    // Repaint and log only on an actual change (the background poll calls
    // this often; logging every poll would flood the console).
    if (changed) {
      refreshMarker();
      phoenix.log.debug(
        `quickReply sync: pending=${currentlyReplyingId} (keys: ${r && typeof r === "object" ? Object.keys(r).join(",") : typeof r})`,
      );
    }
  } catch (err) {
    if (!syncWarned) {
      syncWarned = true;
      phoenix.log.warn("quickReply: get_pending_reply unavailable, manual menu replies may lag:", err);
    }
  }
}

function shouldMention(message, meId) {
  if (strId(message.author?.id) === meId) return false;
  return settings.shouldMention !== "disabled";
}

// Forget the tracked cursors when the open channel changes. A write still
// queued for the previous channel is dropped so it cannot land stale.
function resetChannelState(channelId) {
  if (channelId === lastChannelId) return;
  lastChannelId = channelId;
  currentlyReplyingId = null;
  currentlyEditingId = null;
  replyBoundary = null;
  editBoundary = null;
  if (writePending && writePending.channelId !== channelId) writePending = null;
}

function findCachedMessage(id) {
  if (!id) return null;
  for (const entry of channelCache.values()) {
    const m = entry.asc.find((x) => strId(x.id) === id);
    if (m) return m;
  }
  return null;
}

// Pending-reply writes are sent promptly, in press order, at most one in
// flight. Deliberately no debounce/settle delay: holding a write back makes
// the highlight lag a press behind and then jump, which reads as skipping.
// A press arriving while a command is still in flight replaces the queued
// target (the in-flight one lands first, then the latest), and a target
// Phoenix already has is never re-sent.
let writePending = null;
let writeRunning = false;
let writeInFlightKey = null;
let writeChain = Promise.resolve();
let lastSentKey = null;
function enqueuePendingReply(channelId, message, meId) {
  replySeq++;
  currentlyReplyingId = message ? strId(message.id) : null; // optimistic
  const key = `${channelId}|${message ? strId(message.id) : ""}`;
  if (key === lastSentKey && !writeRunning) {
    // Already the live value in Phoenix and nothing is in flight that could
    // overwrite it: drop any queued older write and send nothing. (If a
    // different write IS in flight it will land last, so the desired value
    // still has to be queued behind it — handled by falling through.)
    writePending = null;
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
    writeInFlightKey = job.key;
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
      // The optimistic tint now disagrees with Phoenix; force the next sync
      // to re-read the truth instead of trusting the stale timestamp.
      replySeq++;
      lastSyncAt = 0;
    } finally {
      if (writeInFlightKey === job.key) writeInFlightKey = null;
    }
  }
  writeRunning = false;
}

async function navigate(isUp, isReply) {
  const channelId = await resolveOpenChannelId(true);
  if (!channelId) {
    phoenix.log.warn("quickReply: no open channel (meta selected not found yet)");
    return;
  }
  resetChannelState(channelId);
  if (isReply) maybeRefreshBlocked();
  // Cold-path fetches are independent once the channel is resolved (current
  // user, channel message list, pending-reply sync): run them concurrently
  // so their host round-trips overlap instead of serializing. Each swallows
  // its own errors internally, and all are still awaited before the
  // navigable list is built and stepped.
  const [meId, entry] = await Promise.all([
    ensureMe(),
    ensureChannelList(channelId),
    isReply ? syncPendingReply(channelId) : Promise.resolve(),
  ]);
  if (entry.loadFailed && !entry.asc.length) {
    // The cache could not be read: do not treat the channel as empty and
    // clear a pending reply we simply failed to see. Leave state untouched;
    // the next press retries the load.
    phoenix.log.warn("quickReply: channel messages failed to load; leaving the pending reply untouched");
    return { kind: isReply ? "reply" : "edit", target: null, failed: true };
  }
  const list = navigableList(entry, isReply, meId);

  if (isReply) {
    const step = stepCursor(list, currentlyReplyingId, replyBoundary, isUp);
    replyBoundary = step.boundary;
    phoenix.log.debug(
      `quickReply press ${isUp ? "up" : "down"}: ch=${channelId} list=${list.length} current=${currentlyReplyingId} -> ${step.target ? strId(step.target.id) : "(clear)"}`,
    );
    // Never set a pending reply for a message from another channel (can
    // happen if the selected-channel cache lags a channel switch).
    if (step.target?.channel_id && strId(step.target.channel_id) !== channelId) {
      phoenix.log.warn(
        `quickReply: target ${strId(step.target.id)} belongs to channel ${strId(step.target.channel_id)}, not open channel ${channelId}; clearing instead`,
      );
      enqueuePendingReply(channelId, null, meId);
      fireJump(channelId, null, list); // cancels any in-flight scroll
      return { kind: "reply", target: null };
    }
    // Stepping past the end clears any pending reply.
    enqueuePendingReply(channelId, step.target, meId);
    // Fire-and-forget (token-cancelled by the next press): the smooth
    // scroll can take ~300 ms of sleeps, and awaiting it here would make
    // every queued press wait for the animation to finish first.
    fireJump(channelId, step.target, list);
    return { kind: "reply", target: step.target };
  }

  const step = stepCursor(list, currentlyEditingId, editBoundary, isUp);
  editBoundary = step.boundary;
  const target = step.target;
  currentlyEditingId = target ? strId(target.id) : null;
  refreshMarker();
  fireJump(channelId, target, list); // detached, token-cancelled (see reply path)
  if (!target) return { kind: "edit", target: null };
  // Phoenix exposes no way to open the editor (see header), so copy instead —
  // unless the user picked highlight-only. Never copy empty text over the
  // user's clipboard (attachment-only messages have no content).
  const text = target.content ?? "";
  if (settings.editAction !== "highlight") {
    if (text) phoenix.ui.copy(text);
    if (settings.editAction === "copy") {
      phoenix.ui.toast(
        text
          ? "QuickReply: Phoenix can't open the editor from a plugin — message copied, paste to edit it"
          : "QuickReply: that message has no text to copy (attachments only?)",
      );
    }
  }
  phoenix.log.debug("quickReply: edit target (editor not opened):", target.id);
  return { kind: "edit", target };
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
          // Sending consumed Phoenix's pending reply: the old target is no
          // longer live there, so it must not suppress a later write.
          lastSentKey = null;
          lastSyncAt = 0;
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
        lastSentKey = null;
        lastSyncAt = 0;
        refreshMarker();
      }
    });
  }
  if (gw?.messageDeleteBulk) {
    phoenix.on(gw.messageDeleteBulk, (m) => {
      const entry = cachedEntry(strId(m?.channel_id));
      let trackedChanged = false;
      for (const rawId of m?.ids ?? []) {
        const id = strId(rawId);
        if (!id) continue;
        if (entry) removeMessage(entry, id);
        else messageChannel.delete(id);
        // Like the single-delete handler: a bulk delete of the tracked
        // target must clear the cursor, not leave a tint on a gone message.
        if (id === currentlyEditingId) {
          currentlyEditingId = null;
          editBoundary = null;
          trackedChanged = true;
        }
        if (id === currentlyReplyingId) {
          currentlyReplyingId = null;
          replyBoundary = null;
          replySeq++;
          lastSentKey = null;
          lastSyncAt = 0;
          trackedChanged = true;
        }
      }
      if (trackedChanged) refreshMarker();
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
// Message id -> channel id, for telling which channel the pane is actually
// showing from accessory renders (the desktop accessory ctx carries no
// channel). meta.selected can lag a channel switch; freshly rendered rows
// cannot lag the pane they were just drawn in.
const messageChannel = new Map();
let paneChannelId = null;
let paneRenderedAt = 0;
async function resolveOpenChannelId(retry = false) {
  // Pane-first: when rows rendered within the freshness window below, they
  // already answer the question — skip the meta SQL query entirely (this
  // runs on every press and every poll tick). Result is identical to
  // querying meta first and discarding it when the pane is fresh.
  if (paneChannelId && Date.now() - paneRenderedAt < 700) return paneChannelId;
  let channelId = await selectedChannelId().catch(() => null);
  if (!channelId && retry) {
    await phoenix.sleep(120);
    channelId = await selectedChannelId().catch(() => null);
  }
  // Fresh pane renders beat a lagging meta row — but only briefly: after a
  // fast channel switch the old pane can still be rendering for a few
  // hundred ms, and trusting it for 2 s let navigation (and especially the
  // jump loop) act on the channel the user had just left. 700 ms covers
  // the meta-lag case (new pane renders start replacing the old ones
  // within a frame or two of the switch landing) while shrinking the
  // stale-pane window; in a stable channel meta and pane agree anyway.
  if (paneChannelId && Date.now() - paneRenderedAt < 700) return paneChannelId;
  return channelId;
}
// Last ids the marker was redrawn for, so a repaint only touches messages
// whose tint actually changed. Per phoenix.d.ts a message accessory's
// update(messageId) redraws only that message; the no-arg full update() is
// kept as the "full" setting (and as the fallback if a targeted call throws).
let markerReplyId;
let markerEditId;
function refreshMarker() {
  const targets = new Set();
  if (markerReplyId !== currentlyReplyingId) {
    if (markerReplyId != null) targets.add(markerReplyId);
    if (currentlyReplyingId != null) targets.add(currentlyReplyingId);
    markerReplyId = currentlyReplyingId;
  }
  if (markerEditId !== currentlyEditingId) {
    if (markerEditId != null) targets.add(markerEditId);
    if (currentlyEditingId != null) targets.add(currentlyEditingId);
    markerEditId = currentlyEditingId;
  }
  try {
    if (!highlightRedraw?.update) return;
    if (settings.markerRefresh === "full" || !targets.size) {
      if (settings.markerRefresh === "full") highlightRedraw.update();
      return;
    }
    for (const id of targets) highlightRedraw.update(id);
  } catch {
    try {
      highlightRedraw?.update?.();
    } catch {}
  }
}
// Loaded-window bounds per channel from libdiscord's get_messages command
// (the store window Phoenix's pane is showing), cached briefly. Returns
// { min, max, ids, at } or null when the command fails or returns an
// unexpected shape. `ids` is the exact set of loaded message ids: the
// min/max range alone is NOT a safe jump gate — the window can have holes,
// and a ranged check against a stale (cached) window lets a step land on a
// message libdiscord has not loaded, which panics off-thread (rt.rs).
// Per-step jump checks therefore verify membership in a fresh `ids` set.
const loadedBoundsCache = new Map();
const loadedBoundsWarned = new Set();
async function loadedBounds(channelId, force = false) {
  const cached = loadedBoundsCache.get(channelId);
  if (!force && cached && Date.now() - cached.at < 5000) return cached;
  try {
    const r = await phoenix.discord.command("get_messages", { channel_id: channelId });
    const arr = Array.isArray(r)
      ? r
      : (r?.messages ?? r?.items ?? r?.ok?.messages ?? (Array.isArray(r?.ok) ? r.ok : null));
    if (!Array.isArray(arr) || !arr.length) throw new Error("unexpected get_messages shape");
    let min = null;
    let max = null;
    const ids = new Set();
    for (const m of arr) {
      const mid = strId(m?.id ?? m?.message_id);
      if (!mid) continue;
      ids.add(mid);
      if (min == null || compareIds(mid, min) < 0) min = mid;
      if (max == null || compareIds(mid, max) > 0) max = mid;
    }
    if (min == null) throw new Error("get_messages returned no message ids");
    const bounds = { min, max, ids, at: Date.now() };
    if (loadedBoundsCache.size >= 20 && !loadedBoundsCache.has(channelId)) {
      const oldest = loadedBoundsCache.keys().next().value;
      if (oldest !== undefined) loadedBoundsCache.delete(oldest);
    }
    loadedBoundsCache.set(channelId, bounds);
    return bounds;
  } catch (err) {
    if (!loadedBoundsWarned.has(channelId)) {
      loadedBoundsWarned.add(channelId);
      phoenix.log.warn(
        "quickReply: get_messages unavailable, falling back to rendered-window jump gate:",
        err,
      );
    }
    return null;
  }
}

// Jump only to messages Phoenix has already loaded. Outside the loaded
// window, Phoenix would have to load the message over the network; through
// Sunbird's command runner that panics in libdiscord (task/rt.rs: "there is
// no reactor running") and crashes the app, so those targets are skipped.
// Jump runs detached from navigation (fireJump): a newer press bumps
// jumpSeq, and any older in-flight jump aborts at its next step instead of
// fighting the newer one for the scroll position. Every step still passes
// the loaded-set and channel-agreement gates below, token or not.
let jumpSeq = 0;
function fireJump(channelId, target, listAsc) {
  void jumpIfOffscreen(channelId, target, listAsc).catch((err) =>
    phoenix.log.error("quickReply jump:", err),
  );
}

async function jumpIfOffscreen(channelId, target, listAsc) {
  const mySeq = ++jumpSeq;
  if (!settings.jumpToTarget) return;
  if (!target || !listAsc?.length) return;
  if (target.channel_id && strId(target.channel_id) !== channelId) return;
  const id = strId(target.id);
  const idx = listAsc.findIndex((m) => strId(m.id) === id);
  if (idx === -1) return;
  const now = Date.now();
  const seen = renderedAt.get(id);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < listAsc.length; i++) {
    const at = renderedAt.get(strId(listAsc[i].id));
    if (at && now - at < 3000) {
      if (i < min) min = i;
      if (i > max) max = i;
    }
  }
  // Mounted rows include overscan rows clipped outside the viewport, so a
  // freshly rendered target at the rendered range's edge may not actually
  // be visible. Only skip the jump when the target is strictly inside the
  // rendered range; edge targets jump (single step) to bring them in view.
  if (seen && now - seen < 3000 && max !== -Infinity && idx > min && idx < max) return;
  const inRenderedWindow = max !== -Infinity && idx >= min && idx <= max;
  if (!inRenderedWindow) {
    // Loaded but unmounted (just outside the viewport): allow the jump only
    // when libdiscord's own loaded window contains the target. Refresh once
    // if a cached window is stale/outdated before deciding.
    let bounds = await loadedBounds(channelId);
    if (
      bounds &&
      (compareIds(id, bounds.min) < 0 || compareIds(id, bounds.max) > 0)
    ) {
      bounds = await loadedBounds(channelId, true);
    }
    if (!bounds || compareIds(id, bounds.min) < 0 || compareIds(id, bounds.max) > 0) {
      phoenix.log.debug(
        `quickReply jump skipped: target ${id} is outside the loaded window (scroll to load it)`,
      );
      return;
    }
  }
  // Smooth scroll: jump_to_message has no animated/smooth argument (extra
  // fields are ignored by libdiscord), so for targets more than a couple of
  // rows beyond the rendered edge, step through the intermediate loaded
  // messages at ~30fps and land on the target. The initial gates above only
  // decide whether to attempt the jump; every individual step is re-gated
  // below against a FRESH loaded-id set, because the rendered anchor and
  // the cached bounds can both be stale by the time later steps run (the
  // user scrolling meanwhile moves the window), and a single step to an
  // unloaded message is enough to panic libdiscord off-thread.
  let path = [idx];
  if (max !== -Infinity) {
    const from = idx < min ? min : idx > max ? max : idx;
    if (Math.abs(idx - from) > 2) {
      const steps = Math.min(10, Math.abs(idx - from));
      path = [];
      for (let s = 1; s <= steps; s++) {
        const at = s === steps ? idx : from + Math.round(((idx - from) * s) / steps);
        // Rounding can repeat an index for mid-size distances; jumping to
        // the same row twice only wastes a frame.
        if (path[path.length - 1] !== at) path.push(at);
      }
      if (path[path.length - 1] !== idx) path.push(idx);
    }
  }
  if (path.length > 1) {
    phoenix.log.debug(`quickReply smooth jump: ${path.length} steps to ${id}`);
  }
  for (const at of path) {
    if (!markerPolling) return; // plugin unloaded mid-jump
    if (mySeq !== jumpSeq) return; // superseded by a newer press
    const stepId = strId(listAsc[at].id);
    // Crash gate, per step: the step's exact id must be in a fresh loaded
    // set. Without loaded-window info, only a message rendered within the
    // last second (mounted right now, hence loaded right now) may be
    // jumped to; anything else aborts the rest of the path.
    const win = await loadedBounds(channelId, true);
    if (win) {
      if (!win.ids.has(stepId)) {
        phoenix.log.debug(
          `quickReply jump aborted: step ${stepId} is not in the loaded window`,
        );
        return;
      }
    } else {
      const seenAt = renderedAt.get(stepId);
      if (!seenAt || Date.now() - seenAt >= 1000) {
        phoenix.log.debug(
          `quickReply jump aborted: no loaded-window info for step ${stepId}`,
        );
        return;
      }
    }
    // The open channel may have moved on while this press was resolving.
    // Require BOTH channel sources to agree on this channel before every
    // step: pane renders lag a switch one way and the meta row can lag it
    // the other, so either source alone can still name the OLD channel for
    // a moment after a fast switch — and jumping in a channel the user has
    // just left makes libdiscord load around it off-thread and panic
    // (rt.rs). Disagreement just skips this press's (cosmetic) scroll; the
    // reply itself was already set by navigation. In a stable channel
    // meta and pane always agree, so normal jumps are unaffected.
    const openChannelId = await resolveOpenChannelId().catch(() => channelId);
    if (openChannelId && openChannelId !== channelId) return;
    const metaChannelId = await selectedChannelId().catch(() => null);
    if (metaChannelId && metaChannelId !== channelId) return;
    try {
      await phoenix.discord.command("jump_to_message", {
        channel_id: channelId,
        message_id: strId(listAsc[at].id),
      });
    } catch (err) {
      phoenix.log.warn("quickReply: jump_to_message failed:", err);
      return;
    }
    if (at !== idx) await phoenix.sleep(33);
  }
}
let highlightRedraw = null;
try {
  highlightRedraw = phoenix.ui.addMessageAccessory({
    render: (ctx) => {
      const id = strId(ctx?.messageId);
      if (!id) return null;
      // delete+set so Map insertion order tracks freshness (the size caps
      // below drop from the front); a plain set() would leave frequently
      // re-rendered rows at their original, stale position.
      renderedAt.delete(id);
      renderedAt.set(id, Date.now());
      // Newer builds carry channelId/currentUserId (and sometimes the
      // message itself) on the accessory ctx; use them when present and
      // fall back to the cache/render inference when they are null.
      noteMeId(ctx?.currentUserId);
      const ctxChannel = strId(ctx?.channelId);
      const ownChannel = strId(ctx?.message?.channel_id) ?? messageChannel.get(id) ?? ctxChannel;
      if (ownChannel) {
        messageChannel.delete(id);
        messageChannel.set(id, ownChannel);
      }
      if (ctxChannel) {
        paneChannelId = ctxChannel;
        paneRenderedAt = Date.now();
      } else if (ownChannel) {
        paneChannelId = ownChannel;
        paneRenderedAt = Date.now();
      }
      if (messageChannel.size > 5000) {
        let drop = 0;
        for (const key of messageChannel.keys()) {
          messageChannel.delete(key);
          if (++drop >= 1000) break;
        }
      }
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

// Background pending-reply sync: a manual Reply from the message menu
// changes Phoenix's pending reply with no gateway event, so without this the
// tint would stay on the previously navigated message (two highlights).
// Polls the open channel's pending reply roughly twice a second and moves
// the tint only when it actually changed. Stopped on unload.
let markerPolling = true;
phoenix.onUnload(() => {
  markerPolling = false;
});
void (async () => {
  let firstDelay = 1500; // align the first poll with the deferred warm-up: no host work in the startup window
  while (markerPolling) {
    await phoenix.sleep(firstDelay);
    firstDelay = 800;
    if (!markerPolling) return;
    try {
      const channelId = await resolveOpenChannelId();
      if (!channelId) continue;
      if (channelId !== lastChannelId) {
        resetChannelState(channelId);
        refreshMarker();
      }
      await syncPendingReply(channelId, true);
    } catch {}
  }
})();

// Warm the caches shortly after load so even the first press usually does
// no fetching: current user, blocked/ignored set, and the open channel's
// message list. Deferred off the startup path (1.5.3): at load the plugin
// now does no SQL, HTTP, or command work — script evaluation only registers
// hooks/accessory/shortcuts — so app/plugin startup is not competing with
// a 200-message query + JSON parse, a relationships request, and a
// pending-reply command. A press inside the deferral window simply loads on
// demand (navigate already awaits all of these), and the background poll
// above covers pending-reply sync from ~800 ms regardless.
void (async () => {
  try {
    await phoenix.sleep(1500);
  } catch {
    return;
  }
  if (!markerPolling) return; // unloaded while deferred
  try {
    maybeRefreshBlocked();
    void ensureMe();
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

// Slash-command fallback: on builds without the GPUI shortcut hook the binds
// above fail and the keybinds are unusable, but typed commands still work
// (and they give visible feedback via ctx.reply). They share press() with
// the keybinds, so cursor state is identical either way.
function describeTarget(m) {
  const who = m?.author?.username ?? m?.author?.global_name ?? strId(m?.author?.id) ?? "unknown";
  const text = String(m?.content ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return text ? `${who}: ${text}` : `${who} (no text)`;
}

try {
  if (typeof phoenix.commands?.register === "function") {
    const slash = (name, description, isUp, isReply) => {
      try {
        phoenix.commands.register({
          name,
          description,
          execute: async (_args, ctx) => {
            const result = await press(isUp, isReply).catch(() => null);
            const label = isReply ? "Reply target" : "Edit target";
            const text = result?.failed
              ? "QuickReply: couldn't load this channel's messages — nothing was changed, try again"
              : result?.target
                ? `${label}: ${describeTarget(result.target)}`
                : `${label}: none (cleared)`;
            try {
              if (typeof ctx?.reply === "function") ctx.reply(text);
            } catch {}
          },
        });
      } catch (err) {
        phoenix.log.warn(`quickReply: could not register /${name}:`, err);
      }
    };
    slash("quickreply-up", "QuickReply: reply to previous message (like Ctrl+Up)", true, true);
    slash("quickreply-down", "QuickReply: reply to next message (like Ctrl+Down)", false, true);
    slash("quickreply-edit-up", "QuickReply: step to older own message (like Ctrl+Shift+Up)", true, false);
    slash("quickreply-edit-down", "QuickReply: step to newer own message (like Ctrl+Shift+Down)", false, false);
  }
} catch (err) {
  phoenix.log.warn("quickReply: slash commands unavailable on this build:", err);
}

// Message-menu rows: picking a message explicitly sets the tracked cursor
// immediately (no waiting for the ~800 ms pending-reply poll), and bypasses
// the navigation-only blocked filter — the user chose this exact message.
try {
  if (typeof phoenix.ui.addMessageAction === "function") {
    const menuMessage = (ctx) => ctx?.message ?? findCachedMessage(strId(ctx?.messageId));
    phoenix.ui.addMessageAction({
      label: "QuickReply: reply to this message",
      visible: (ctx) => {
        const m = menuMessage(ctx);
        return !!m && REPLYABLE.has(m.type ?? 0) && ((m.flags ?? 0) & EPHEMERAL) === 0;
      },
      onPress: async (ctx) => {
        try {
          const m = menuMessage(ctx);
          if (!m) {
            phoenix.ui.toast("QuickReply: that message isn't loaded yet — scroll to it first");
            return;
          }
          const channelId = strId(m.channel_id) ?? strId(ctx?.channelId) ?? lastChannelId;
          if (!channelId) return;
          resetChannelState(channelId);
          replyBoundary = null;
          enqueuePendingReply(channelId, m, await ensureMe());
        } catch (err) {
          phoenix.log.error("quickReply: menu reply failed:", err);
        }
      },
    });
    phoenix.ui.addMessageAction({
      label: "QuickReply: go to this message (edit)",
      visible: (ctx) => {
        const m = menuMessage(ctx);
        const meId = strId(ctx?.currentUserId) ?? meIdCache;
        return !!m && !!meId && strId(m.author?.id) === meId;
      },
      onPress: async (ctx) => {
        try {
          const m = menuMessage(ctx);
          if (!m) {
            phoenix.ui.toast("QuickReply: that message isn't loaded yet — scroll to it first");
            return;
          }
          const channelId = strId(m.channel_id) ?? strId(ctx?.channelId) ?? lastChannelId;
          if (!channelId) return;
          resetChannelState(channelId);
          currentlyEditingId = strId(m.id);
          editBoundary = null;
          refreshMarker();
          const text = m.content ?? "";
          if (settings.editAction !== "highlight" && text) phoenix.ui.copy(text);
          if (settings.editAction === "copy") {
            phoenix.ui.toast(
              text
                ? "QuickReply: message copied — paste it to edit (Phoenix can't open the editor from a plugin)"
                : "QuickReply: that message has no text to copy (attachments only?)",
            );
          }
        } catch (err) {
          phoenix.log.error("quickReply: menu edit failed:", err);
        }
      },
    });
  }
} catch (err) {
  phoenix.log.warn("quickReply: message menu actions unavailable on this build:", err);
}
