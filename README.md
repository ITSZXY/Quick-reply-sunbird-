# QuickReply — Sunbird port

Port of Vencord's [QuickReply](https://github.com/Vendicated/Vencord/blob/main/src/plugins/quickReply/index.ts)
(`fawn`, `Ven`, `pylix`) to a single-file Sunbird plugin for Discord Phoenix desktop.

| Keybind | Action |
| --- | --- |
| `Ctrl+↑` / `Ctrl+↓` | Reply to previous / next message |
| `Ctrl+Shift+↑` / `Ctrl+Shift+↓` | Step through your own messages to edit |
| `⌘+↑/↓` on macOS | Same (Sunbird's `ctrl` modifier is Command there, like Vencord's Meta) |

Stepping past the newest/oldest message clears the pending reply. With nothing
active, `Ctrl+↑` replies to the newest message — same as Vencord.

## Install

Desktop only (`// @platform desktop`). In Discord: **Settings > Sunbird >
install from `.js` file** and pick `quickReply.js`, or copy it into Sunbird's
plugins folder. No build step — it's already a single bundle.

Permissions: `gateway discord` — `gateway` for the read-only cache queries
(`phoenix.stores.sql`) and the `messageUpdate` hook, `discord` for
`phoenix.discord.command` (pending reply) and blocked/ignored filtering.

## How it was ported

Vencord's DOM/Flux machinery doesn't exist in Phoenix, so each piece maps to a
Phoenix-native equivalent:

- **Keybinds** — Vencord patches a DOM `keydown` listener; Phoenix has
  `phoenix.ui.addShortcut`. Arrow keys (`up`/`down`) need a desktop build with
  the GPUI shortcut hook. Where that hook is missing, registration throws and
  the plugin logs one warning and disables itself instead of breaking.
- **Message list** — Vencord reads `MessageStore`; here the plugin reads
  Phoenix's cache (`files/store/<account>/cache.sqlite` via
  `phoenix.stores.sql`): current channel from `meta` (`selected`), current
  user from `meta` (`me`), messages from the `messages` table. A channel's
  200 most recent messages are fetched **once** into an in-memory list (up to
  4 channels kept), then kept fresh by gateway `messageCreate` /
  `messageUpdate` / `messageDelete` hooks. Blocked/ignored filtering, sending
  a reply, and finishing an edit all update the in-memory state immediately.
- **Setting the reply** — Vencord dispatches `CREATE_PENDING_REPLY`; Phoenix's
  own Reply menu item runs the libdiscord store command behind
  `phoenix.discord.command("set_pending_reply", { channel_id, reply: { message_id, author_id, should_mention, show_mention_toggle, swiped } })`.
  Navigation updates the tracked reply optimistically and sends writes
  promptly, in press order, at most one in flight (duplicate targets are
  never re-sent). No debounce is applied — holding writes back makes the
  highlight lag a press behind and then jump. Phoenix's actual pending reply
  is re-read when the last sync is stale (>750 ms, after letting in-flight
  writes land) or the channel changed, keeping menu-set replies in sync
  without a command round-trip on every press.
- **End-of-list behavior** — deliberately unlike Vencord: stepping past the
  newest/oldest message clears the reply once and *stays* cleared while you
  keep pressing that way; pressing back re-enters from that same end.
  (Vencord's null-cursor handling toggles clear↔newest at the bottom and
  wraps oldest→newest at the top.)
- **Blocked/ignored** — Vencord consults `RelationshipStore` (+ the
  NoBlockedMessages plugin); here `/users/@me/relationships` is fetched through
  `phoenix.discord.get` (type `2` = blocked, `user_ignored` = ignored) in the
  background at load and refreshed every minute (navigation never waits on
  it), and skipped when the setting is off.

## Performance

Per key press the hot path is now: one primary-key lookup of the open channel
in `meta`, an in-memory list walk, and at most one pending-reply command. The
initial cache warm-up runs at plugin load, so even the first press does no
fetching. Measured live on desktop: the `meta` lookup, a 200-message query and
each pending-reply command all take ~1–3 ms. (Verified with a
stubbed-`phoenix` harness: navigating a
whole session, including channel switches, rapid repeats and end-of-list
behavior, issues exactly one message-table query per visited channel.)
- **Replyable types / ephemeral** — same filters as Vencord (`type` 0, 18, 19;
  ephemeral flag 64 excluded; edits restricted to your own messages).

Settings carry over: ping-on-reply (on by default) and "ignore blocked/ignored
users when navigating" (on by default).

## Known limitations

- **Editing can't open the editor.** Phoenix has no plugin-callable way to
  start editing a message: edit mode lives in the chat pane, there is no
  pending-edit store command (verified against the Sunbird runtime and the
  Phoenix binary's command tables — `get/set_pending_reply` exist, nothing
  analogous for edit), and `phoenix.ui.dispatch` is a no-op on desktop.
  `Ctrl+Shift+↑/↓` therefore walks your own messages exactly like Vencord and
  then **copies the target message's text** with a toast explaining why, so
  you can paste it (e.g. send it edited or paste into a draft). If a future
  Phoenix build exposes an edit command, this is the one spot to change.
  The settings page has a diagnostic button ("Log available libdiscord
  commands") that runs `command("hello")` — if you spot an edit-related
  command name there, that's what's needed to wire real editing.
- **No hold-to-repeat.** Phoenix's shortcut hook drops key-repeat events, so
  holding `Ctrl+↑/↓` steps once; tap once per step (Vencord repeats on hold).
- **Jump-if-offscreen.** The accessory render runs for each mounted row, so
  the plugin tracks which messages are on screen and calls the libdiscord
  `jump_to_message` command only when a step lands off-screen (like
  Vencord's `jumpIfOffscreen`). Steps through visible messages don't scroll.
- **Own selection marker.** Phoenix's own highlight for the pending reply
  doesn't reliably repaint on desktop (`set_pending_reply` only invalidates
  the composer), so the plugin draws its own: a tint only (no dot or extra
  line) on the targeted message's author/text plus an accent bar — Discord
  blurple `#5865F2` for reply, amber for edit — via a message accessory,
  repositioned with `update()` after each change, which also invalidates
  the message list. (Accessory caches are cleared by `update()`, so other
  plugins' message accessories re-render on the next draw after a navigation
  write.)
- **No send-permission pre-check.** Vencord silently does nothing when you
  can't send in the channel; Phoenix will still set the reply bar and Discord
  will refuse the send.

## Testing checklist

1. Open a channel, press `Ctrl+↑` repeatedly — the reply bar should walk up
   through messages; `Ctrl+↓` walks back down and clears past the newest
   (further `Ctrl+↓` stays cleared; `Ctrl+↑` re-enters at the newest). At the
   oldest message, `Ctrl+↑` clears once and stays cleared; `Ctrl+↓` re-enters
   at the oldest.
2. Reply via a message's menu, then `Ctrl+↑/↓` — navigation should continue
   from that message (`get_pending_reply` sync).
3. Toggle "Ping reply by default" off — the mention toggle in the reply bar
   should start off for other people's messages.
4. `Ctrl+Shift+↑` — toast + clipboard gets your last message; repeat to walk
   older ones. After actually sending an edit, the tracked target resets.
5. Switch channels — navigation restarts from the newest message.
6. Block someone, enable "ignore blocked/ignored" — their messages are skipped.
