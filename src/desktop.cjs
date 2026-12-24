// biome-ignore-all format lint/suspicious/noAssignInExpressions: Generated from src/desktop/plugin.js. Rebuild with bun run build:desktop.
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};
var __esm = (fn, res, err) => () => {
  if (fn)
    try {
      res = fn(fn = 0);
    } catch (e) {
      err = [e];
    }
  if (err)
    throw err[0];
  return res;
};

// src/desktop/dom.js
function el(tag, cls = "", ...children) {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...children);
  return node;
}
var init_dom = () => {};

// src/bots/reports.ts
function reportByline({ memberID, name }) {
  return `Report by #${memberID.slice(-8)} ${name}`;
}
function parseReport({ title, body }) {
  if (typeof title !== "string" || typeof body !== "string")
    return;
  if (unsafe.test(title) || unsafe.test(body))
    return;
  const heading = title.trim();
  const text = body.trim().replace(/\r\n?/g, `
`);
  if (!heading || !text || /\p{Cc}/u.test(title) || /(?![\n\t])\p{Cc}/u.test(text))
    return;
  if ([...heading].length > 160 || [...text.split(`
`, 1)[0]].length > 1800)
    return;
  return { title: heading, body: text };
}
function reports(message) {
  if (message.type !== "assistant")
    return [];
  return message.content.flatMap((part) => {
    if (part.type !== "tool" || part.name !== "report_post" || part.state.status !== "completed")
      return [];
    return parseReport(part.state.input) ?? [];
  });
}
var unsafe;
var init_reports = __esm(() => {
  unsafe = /[\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
});

// src/desktop/room.js
async function retryUnavailable(call, { attempts = 20, delayMs = 250, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  for (let attempt = 1;; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= attempts || typeOf(error) !== "rpc.unavailable")
        throw error;
      await sleep(delayMs);
    }
  }
}
function mergeMessages(current, incoming) {
  const seen = new Set(current.map((message) => message.id));
  const added = incoming.filter((message) => !seen.has(message.id) && seen.add(message.id));
  if (added.length === 0)
    return current;
  return [...current, ...added].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(-MAX_MESSAGES);
}
function createRoom({ rpc, room, location, name, beatMs = 5000, retry = retryUnavailable }) {
  let state = { status: "connecting", unavailable: false, members: [], messages: [] };
  let seat;
  let stopped = false;
  let busy = false;
  let timer;
  const listeners = new Set;
  const unsubscribe = [];
  const set = (next) => {
    state = { ...state, ...next };
    for (const listener of listeners)
      listener(state);
  };
  const credentials = () => ({ room, memberID: seat.memberID, secret: seat.secret });
  const snapshot = async () => {
    if (!seat || stopped)
      throw new Error("Not in the room yet");
    return rpc.snapshot(credentials(), location);
  };
  const take = (snapshot) => set({ members: snapshot.members, messages: mergeMessages(state.messages, snapshot.messages) });
  async function join() {
    try {
      const joined = await retry(() => rpc.join(name === undefined ? { room } : { room, name }, location));
      if (stopped)
        return void rpc.leave({ room, memberID: joined.memberID, secret: joined.secret }, location).catch(() => {});
      seat = { memberID: joined.memberID, secret: joined.secret };
      take(joined);
      set({ status: "joined", unavailable: false });
    } catch (error) {
      if (!stopped)
        set({ status: seat ? "offline" : "connecting", unavailable: typeOf(error) === "rpc.unavailable" });
    }
  }
  async function refresh() {
    if (stopped || !seat)
      return;
    try {
      take(await rpc.snapshot({ room }, location));
      set({ status: "joined" });
    } catch {
      set({ status: "offline" });
    }
  }
  async function tick() {
    if (busy || stopped)
      return;
    busy = true;
    try {
      if (!seat)
        return await join();
      try {
        await rpc.beat(credentials(), location);
        if (state.status !== "joined")
          await refresh();
      } catch (error) {
        if (typeOf(error) === "not_member") {
          seat = undefined;
          await join();
        } else
          set({ status: "offline" });
      }
    } finally {
      busy = false;
    }
  }
  return {
    get me() {
      return seat?.memberID;
    },
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      roomSnapshots.set(room, snapshot);
      const forThisRoom = (handler) => (event) => {
        if (event.data?.room === room)
          handler(event.data);
      };
      unsubscribe.push(rpc.events.on("presence", forThisRoom((data) => set({ members: data.members }))), rpc.events.on("chat", forThisRoom((data) => set({ messages: mergeMessages(state.messages, [data.message]) }))));
      busy = true;
      join().finally(() => {
        busy = false;
        if (!stopped)
          timer = setInterval(tick, beatMs);
      });
    },
    refresh,
    async say(text) {
      if (!seat)
        throw new Error("Not in the room yet");
      const { message } = await rpc.say({ ...credentials(), text }, location);
      set({ messages: mergeMessages(state.messages, [message]) });
    },
    async stop() {
      stopped = true;
      if (roomSnapshots.get(room) === snapshot)
        roomSnapshots.delete(room);
      clearInterval(timer);
      for (const off of unsubscribe.splice(0))
        off();
      if (seat)
        await rpc.leave(credentials(), location).catch(() => {});
      seat = undefined;
      listeners.clear();
    }
  };
}
var roomSnapshots, MAX_MESSAGES = 500, typeOf = (error) => typeof error === "object" && error !== null ? error.type : undefined, any, Together;
var init_room = __esm(() => {
  roomSnapshots = new Map;
  any = { type: "object" };
  Together = {
    id: "together",
    methods: {
      join: { input: any, output: any },
      leave: { input: any, output: any },
      beat: { input: any, output: any },
      say: { input: any, output: any },
      snapshot: { input: any, output: any }
    },
    events: { presence: { schema: any }, chat: { schema: any } }
  };
});

// src/bots/rpc.ts
function skillText(skills) {
  if (skills === undefined)
    return "This server does not support bot skills.";
  return skills || "No skills yet.";
}
var object, text, botMethods, memoryTools;
var init_rpc = __esm(() => {
  object = { type: "object" };
  text = { type: "string", minLength: 1 };
  botMethods = {
    promptBot: {
      input: {
        ...object,
        properties: { room: text, memberID: text, botKey: text, sessionID: text, text },
        required: ["room", "memberID", "botKey", "sessionID", "text"]
      },
      output: object
    },
    listBots: { input: object, output: object },
    createBot: {
      input: { ...object, properties: { name: text, job: text }, required: ["name", "job"] },
      output: object
    },
    deleteBot: {
      input: { ...object, properties: { id: text }, required: ["id"] },
      output: object,
      errors: { automations_disabled: object }
    }
  };
  memoryTools = [
    "memory_read",
    "memory_write",
    "memory_search",
    "routine_create",
    "routine_list",
    "routine_pause",
    "routine_delete",
    "skill_write",
    "report_post"
  ];
});

// src/client.ts
async function retryUnavailable2(call, { attempts = 20, delayMs = 250, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  for (let attempt = 1;; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= attempts || !isUnavailable(error))
        throw error;
      await sleep(delayMs);
    }
  }
}
var isUnavailable = (error) => typeof error === "object" && error !== null && ("type" in error) && error.type === "rpc.unavailable";

// src/bots/chat.ts
function validPermissions(rules) {
  if (!rules?.length || rules[0].action !== "*" || rules[0].resource !== "*" || rules[0].effect !== "deny")
    return false;
  if (rules.length === 1)
    return true;
  return toolSets.some((names) => rules.length === names.length + 1 && names.every((name, i) => {
    const rule = rules[i + 1];
    return rule.action === name && rule.effect === "allow" && rule.resource === "*";
  }));
}
async function openBotChat(client, bot, location, rpc = client.rpc({ id: "together", methods: botMethods, events: {} })) {
  const request = { chatFor: bot.id };
  const { bots, chat } = await retryUnavailable2(() => rpc.listBots(request, { location }));
  if (!bots.some((b) => b.id === bot.id))
    throw new Error("Bot deleted.");
  if (!chat)
    throw new Error("This server does not support bot chat.");
  if (!validPermissions(chat.permissions))
    throw new Error("Invalid bot chat permissions.");
  const session = await client.session.create({ ...chat, location });
  const rules = session.permissions;
  if (session.metadata?.botID !== bot.id || session.agent !== chat.agent || !session.agent || !validPermissions(rules))
    throw new Error("This session no longer matches the bot or its permissions.");
  if (rules && chat.permissions && chat.permissions.length > rules.length) {
    await client.session.update({ sessionID: session.id, permissions: chat.permissions });
    session.permissions = [...chat.permissions];
  }
  if (!session.time.archived)
    await client.session.update({ sessionID: session.id, archived: true });
  for (let attempt = 0;; attempt++) {
    const { data } = await client.agent.list({ location: session.location });
    if (data.some((a) => a.id === session.agent && a.system === bot.job.trim()))
      break;
    if (attempt >= 20)
      throw new Error("OpenCode could not load the bot agent.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return session;
}
function assistantText(message) {
  const parts = message.content.map((part) => {
    if (part.type === "text")
      return part.text;
    if (part.type === "tool")
      return ` [${part.name}${part.state.status === "error" ? " failed" : ""}] `;
    return "";
  });
  return [parts.join("").trim(), message.error?.message].filter(Boolean).join(" ");
}
async function promptBot(client, session, text, room, snapshot) {
  const grant = (await snapshot?.())?.botGrant;
  if (!grant || grant.room !== room)
    throw new Error("Join this room before messaging the bot.");
  const rpc = client.rpc({ id: "together", methods: botMethods, events: {} });
  await rpc.promptBot({ ...grant, sessionID: session.id, text }, { location: session.location });
}
var toolSets;
var init_chat = __esm(() => {
  init_rpc();
  toolSets = [
    memoryTools,
    memoryTools.filter((name) => name !== "report_post"),
    memoryTools.filter((name) => name !== "skill_write"),
    memoryTools.filter((name) => name !== "skill_write" && name !== "report_post")
  ];
});

// src/desktop/bot-chat.js
function botChat({ client, data, rpc, location, bot, room }, back) {
  const tabs = ["Chat", "Routines", "Computer", "Reports"];
  const hints = ["No messages yet.", "No routines yet.", "No computer running.", "No reports yet."];
  const open = () => openBotChat(client, bot, location, rpc);
  const close = el("button", "", "×");
  close.ariaLabel = "Back";
  const buttons = tabs.map((name) => el("button", "", name));
  for (const [i, button] of buttons.entries()) {
    button.ariaKeyShortcuts = `Alt+${i + 1}`;
    button.onclick = () => select(i);
  }
  const nav = el("nav", "", ...buttons);
  const saved = el("div", "", "Opening chat…");
  const live = el("p");
  const log = el("div", "log", saved, live);
  log.role = "log";
  const error = el("p");
  error.role = "status";
  const field = el("input");
  field.placeholder = `Message ${bot.name} · Enter sends`;
  const compose = el("div", "", el("p", "", "Everyone on this server can read this chat."), field);
  const chat = el("div", "chat", log, error, compose);
  const empty = el("p", "empty");
  const reportStatus = el("p", "", "Opening chat…");
  const reportList = el("div");
  const reportLog = el("div", "log", reportStatus, reportList);
  const header = el("header", "", el("strong", "", bot.name), close);
  const footer = el("footer", "", "tab next    Alt+1–4    esc back");
  const dialog = el("dialog", "together-bots together-bot-chat", header, el("p", "job", bot.job));
  dialog.append(nav, chat, empty, reportLog, footer);
  dialog.ariaLabel = bot.name;
  nav.hidden = compose.hidden = true;
  let tab = 0;
  function select(i) {
    tab = i;
    for (const [index, button] of buttons.entries())
      button.ariaPressed = String(i === index);
    chat.hidden = i !== 0;
    reportLog.hidden = i !== 3;
    empty.textContent = i === 1 || i === 2 ? hints[i] : "";
    if (!i && !compose.hidden)
      field.focus();
    else
      buttons[i].focus();
  }
  let sessionID, newest, stream, unsubscribe;
  let version = 0;
  let sending = false;
  function loadError(cause) {
    nav.hidden = false;
    if (compose.hidden)
      saved.textContent = hints[0];
    reportStatus.textContent = error.textContent = cause?.message ?? String(cause);
  }
  async function send() {
    const value = field.value;
    if (sending || !value.trim())
      return;
    sending = true;
    error.textContent = "";
    try {
      const session = await open();
      if (!session.model && !(await client.model.default({ location: session.location })).data)
        throw new Error("Choose a model for this project before sending.");
      await promptBot(client, session, value.trim(), room, roomSnapshots.get(room));
      if (field.value === value)
        field.value = "";
    } catch (cause) {
      error.textContent = cause?.message ?? String(cause);
    }
    sending = false;
  }
  const atEnd = () => log.scrollHeight - log.scrollTop <= log.clientHeight + 1;
  async function refresh() {
    const request = ++version;
    const fresh = [];
    let cursor;
    try {
      pages:
        do {
          const page = await client.message.list({ sessionID, cursor });
          if (request !== version)
            return;
          for (const m of page.data) {
            if (m.id === newest)
              break pages;
            if (m.type !== "assistant" || m.time.completed !== undefined)
              fresh.push(m);
          }
          cursor = page.cursor.next;
        } while (cursor);
      const follow = atEnd();
      if (compose.hidden) {
        nav.hidden = compose.hidden = false;
        error.textContent = "";
        select(tab);
      }
      if (!saved.childElementCount)
        saved.textContent = "";
      for (const m of fresh.reverse()) {
        newest = m.id;
        if (m.type === "user")
          saved.append(el("p", "", el("b", "", "Member"), "  ", m.text));
        if (m.type === "idle" && m.error)
          saved.append(el("p", "", m.error.message));
        if (m.type !== "assistant")
          continue;
        for (const { title, body } of reports(m))
          reportList.prepend(el("p", "", el("b", "", title), `
`, body));
        saved.append(el("p", "", el("b", "", bot.name), "  ", assistantText(m)));
        if (m.id === stream)
          live.textContent = "";
      }
      if (!saved.childElementCount)
        saved.textContent = hints[0];
      reportStatus.textContent = reportList.childElementCount ? "" : hints[3];
      if (follow)
        log.scrollTop = log.scrollHeight;
    } catch (cause) {
      if (request === version)
        loadError(cause);
    }
  }
  dialog.onkeydown = (event) => {
    if (event.isComposing || event.metaKey || event.ctrlKey)
      return;
    const key = event.key;
    if (key === "Tab")
      select((tab + 1) % tabs.length);
    else if (key === "Escape")
      dialog.close();
    else if (key === "Enter" && event.target === field)
      send();
    else if ((!tab || tab === 3) && (key === "PageUp" || key === "PageDown")) {
      const current = tab === 3 ? reportLog : log;
      current.scrollBy(0, current.clientHeight * (key === "PageUp" ? -1 : 1));
    } else
      return;
    event.preventDefault();
    event.stopPropagation();
  };
  close.onclick = () => dialog.close();
  dialog.onclose = () => {
    version++;
    unsubscribe?.();
    dialog.remove();
    back();
  };
  document.body.append(dialog);
  dialog.showModal();
  select(0);
  open().then((session) => {
    if (!dialog.open)
      return;
    sessionID = session.id;
    unsubscribe = data.listen(({ details: event }) => {
      if (event.type === "server.connected")
        return refresh();
      if (event.data?.sessionID !== sessionID)
        return;
      if (event.type === "session.idle" || event.type === "session.step.ended" || event.type === "session.inbox.delivered")
        return refresh();
      if (event.type !== "session.text.delta")
        return;
      const { assistantMessageID, delta } = event.data;
      const follow = atEnd();
      if (stream !== assistantMessageID)
        live.replaceChildren(el("b", "", bot.name), "  ");
      stream = assistantMessageID;
      live.append(delta);
      if (follow)
        log.scrollTop = log.scrollHeight;
    });
    refresh();
  }).catch(loadError);
  return dialog;
}
var init_bot_chat = __esm(() => {
  init_chat();
  init_reports();
  init_dom();
  init_room();
});

// src/desktop/bots.js
var exports_bots = {};
__export(exports_bots, {
  registerBots: () => registerBots
});
function botSection(ctx, rpc, location) {
  const add = el("button", "new", "New");
  const list = el("ul");
  const message = el("p");
  message.role = "status";
  const hint = el("footer");
  const section = el("section", "together-bots", el("header", "", el("strong", "", "Bots"), add), el("p", "", "Everyone on this server can see and delete these bots."), message, list, hint);
  section.ariaLabel = "Bots";
  const { dialogs } = ctx;
  const { client, data } = ctx.sessions.current().server;
  let bots = [];
  let busy = false;
  let dialog;
  async function create() {
    const name = (await dialogs.prompt({ title: "Bot name" }))?.trim();
    if (!name)
      return;
    const job = (await dialogs.prompt({ title: `One job for ${name}` }))?.trim();
    if (job)
      return rpc.createBot({ name, job }, { location });
  }
  function remove(bot) {
    return refresh(async () => {
      const title = `Delete ${bot.name}?`;
      if (await dialogs.confirm({ title, description: bot.job, confirm: "Delete", danger: true })) {
        await rpc.deleteBot({ id: bot.id }, { location });
      }
    });
  }
  function row(bot) {
    const view = el("button", "bot", el("strong", "", bot.name), el("span", "", bot.job));
    view.onclick = () => {
      const room = ctx.sessions.current()?.id;
      dialog = botChat({ client, data, rpc, location, bot, room }, () => {
        dialog = undefined;
        if (section.isConnected)
          refresh();
      });
    };
    const del = el("button", "", "Delete");
    del.ariaLabel = `Delete ${bot.name}`;
    del.onclick = () => remove(bot);
    const skills = el("button", "", "Skills");
    skills.ariaLabel = `Skills for ${bot.name}`;
    skills.onclick = async () => {
      try {
        const result = await rpc.listBots({ skillsFor: bot.id }, { location });
        await dialogs.alert({ title: `${bot.name} skills`, description: skillText(result.skills) });
      } catch (error) {
        message.textContent = error?.message ?? String(error);
      }
    };
    return el("li", "", view, skills, del);
  }
  const selected = () => Array.from(list.children).findIndex((item) => item.contains(document.activeElement));
  const focus = (index) => (list.children[index]?.children[0] ?? add).focus();
  async function refresh(change) {
    if (busy || dialog?.open)
      return;
    busy = true;
    message.textContent = "";
    try {
      const created = await change?.();
      const next = await retryUnavailable(() => rpc.listBots({}, { location }));
      const index = selected();
      const id = created?.id ?? bots[index]?.id;
      bots = next.bots;
      list.replaceChildren(...bots.map(row));
      if (!bots.length)
        message.textContent = "No bots yet. Press n to create one.";
      const match = bots.findIndex((bot) => bot.id === id);
      if (match >= 0)
        focus(match);
      else if (index >= 0)
        focus(Math.min(index, bots.length - 1));
    } catch (error) {
      message.textContent = error?.message ?? String(error);
    } finally {
      busy = false;
      hint.textContent = bots.length ? "↑↓ select    enter open    n new    d delete    esc back" : "n new    esc back";
    }
  }
  add.onclick = () => refresh(create);
  section.onkeydown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing)
      return;
    const index = selected();
    if (event.key === "n")
      refresh(create);
    else if (event.key === "d" && index >= 0)
      remove(bots[index]);
    else if (event.key === "ArrowDown")
      focus(Math.min(index + 1, bots.length - 1));
    else if (event.key === "ArrowUp")
      focus(Math.max(0, index - 1));
    else if (event.key === "Escape") {
      event.target.blur();
      ctx.screen.current()?.composer.focus();
    } else
      return;
    event.preventDefault();
    event.stopPropagation();
  };
  return { section, refresh: () => refresh(), close: () => dialog?.close() };
}
function sessionList(node) {
  const selector = '[data-slot="vertical-tabs"], [data-slot="sidebar-recent"]';
  return node.matches?.(selector) ? node : node.querySelector?.(selector);
}
function botTarget(ctx, list) {
  const session = ctx.sessions.current();
  if (list && session)
    return { list, client: session.server.client, location: session.location };
}
function registerBots(ctx) {
  const { Style, createKeyed } = require("@opencode/plugin/gui");
  const { createSignal, onCleanup } = require("solid-js");
  ctx.add(Style, css2);
  const shortcut = (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing)
      return;
    const digit = /^Digit([1-4])$/.exec(event.code)?.[1];
    const tab = digit && document.querySelector(`.together-bot-chat[open] [aria-keyshortcuts="Alt+${digit}"]`);
    if (!tab)
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    tab.click();
  };
  window.addEventListener("keydown", shortcut, true);
  onCleanup(() => window.removeEventListener("keydown", shortcut, true));
  const [sidebar, setSidebar] = createSignal(sessionList(document));
  const observer = new MutationObserver((changes) => {
    if (sidebar()?.isConnected)
      return;
    setSidebar(null);
    for (const change of changes) {
      for (const node of change.addedNodes) {
        const list = sessionList(node);
        if (list?.isConnected)
          return setSidebar(list);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onCleanup(() => observer.disconnect());
  createKeyed(() => botTarget(ctx, sidebar()), ({ list, client, location }) => {
    const rpc = client.rpc({ id: "together", methods: botMethods, events: {} });
    const { section, refresh, close } = botSection(ctx, rpc, location);
    list.before(section);
    refresh();
    window.addEventListener("focus", refresh);
    onCleanup(() => {
      window.removeEventListener("focus", refresh);
      section.remove();
      close();
    });
  });
}
var css2 = `
.together-bots{
  display:flex;flex-direction:column;gap:6px;max-height:45%;padding:4px 8px 12px;overflow:auto;
  font-size:12px;line-height:1.4;color:var(--text-strong);overflow-wrap:anywhere;app-region:no-drag;
  & :is(header,li){display:flex;align-items:center;justify-content:space-between;gap:4px}
  & :is(header,strong){font-size:13px;font-weight:600}
  & ul{flex:none}
  & p:empty,& ul:empty{display:none}
  & button{border-radius:6px;cursor:pointer;padding:5px}
  & button:hover,& li:focus-within{background:var(--surface-base-hover)}
  & button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
  & .bot{flex:1;text-align:left;min-width:0}
  & .bot span{display:block}
  & footer{white-space:pre-wrap}
}
.together-bot-chat[open]{
  width:min(660px,92vw);height:580px;max-height:90vh;margin:auto;padding:22px;gap:12px;
  background:var(--background-base);border-radius:14px;font-size:14px;line-height:1.5;
  &::backdrop{background:#0006}
  & strong{font-size:18px}
  & strong,& .job{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  & button{padding-inline:10px}
  & [aria-pressed=true]{font-weight:600;box-shadow:inset 0 -2px currentColor}
  & :focus-visible{outline:2px solid currentColor}
  & .chat:not([hidden]){display:flex;flex-direction:column;gap:12px;min-height:0;flex:1}
  & .log,& .empty{flex:1;overflow:auto}
  & .log p{white-space:pre-wrap;margin-bottom:10px}
  & input{width:100%;padding:9px;border-radius:6px;border:1px solid currentColor;margin-top:6px}
  & footer,& .job{color:var(--text-base)}
}
`;
var init_bots = __esm(() => {
  init_rpc();
  init_bot_chat();
  init_dom();
  init_room();
});

// src/desktop/plugin.js
var exports_plugin = {};
__export(exports_plugin, {
  MAX_MESSAGES: () => MAX_MESSAGES,
  bindSummary: () => bindSummary,
  createRoom: () => createRoom,
  decodeSummary: () => decodeSummary,
  default: () => plugin_default,
  desktopLayout: () => desktopLayout,
  followSummary: () => followSummary,
  mergeMessages: () => mergeMessages,
  problemText: () => problemText,
  retryUnavailable: () => retryUnavailable,
  roster: () => roster,
  submitDraft: () => submitDraft,
  transformSummary: () => transformSummary,
  unread: () => unread
});
module.exports = __toCommonJS(exports_plugin);
init_dom();

// src/desktop/draft.js
function draftText(raw) {
  return raw.replace(/(?![\n\t])\p{Cc}/gu, "").trim();
}
async function submitDraft(field, say, saved) {
  const raw = field.value;
  const text = draftText(raw);
  if (text === "")
    return;
  field.value = "";
  try {
    await say(text);
    saved?.drafts.update((values) => {
      if (values[saved.key] === raw)
        delete values[saved.key];
    });
    return;
  } catch (error) {
    if (field.value === "")
      field.value = raw;
    return error ?? new Error("Could not send");
  }
}
function problemText(error) {
  if (error?.type === "not_member")
    return "You were dropped from the room. Try again in a moment.";
  if (error?.type === "invalid_text")
    return "Messages can have 1 to 2,000 characters.";
  return "Could not send that message.";
}

// src/funnel.ts
var import_node_child_process = require("node:child_process");
var import_node_events = require("node:events");
var import_node_net = require("node:net");
var import_node_readline = require("node:readline");
var import_node_util = require("node:util");
var funnelLabel = "Share beyond my network";
var publicWarning = "Tailscale Funnel makes this server public on the internet. Anyone with the invite can get full server access and run commands.";

class FunnelError extends Error {
}
async function openFunnel(port) {
  try {
    const { stdout } = await import_node_util.promisify(import_node_child_process.execFile)("tailscale", ["status", "--json"], { timeout: 5000 });
    if (JSON.parse(stdout).BackendState !== "Running")
      throw new FunnelError;
  } catch (error) {
    if (error.code === "ENOENT")
      throw new FunnelError("Install the Tailscale CLI and sign in to your Tailscale account.");
    throw new FunnelError("Start Tailscale and sign in to your account before sharing.");
  }
  const guests = new Set;
  const proxy = import_node_net.createServer((guest) => {
    const room = import_node_net.connect(Number(port), "127.0.0.1");
    const disconnect = () => {
      guests.delete(disconnect);
      guest.destroy();
      room.destroy();
    };
    guests.add(disconnect);
    guest.on("error", disconnect).on("close", disconnect);
    room.on("error", disconnect).on("close", disconnect);
    guest.pipe(room).pipe(guest);
  });
  proxy.listen(0, "127.0.0.1");
  await import_node_events.once(proxy, "listening");
  const target = proxy.address().port;
  const child = import_node_child_process.spawn("tailscale", ["funnel", String(target)], { stdio: ["ignore", "pipe", "pipe"] });
  const interrupt = () => child.kill("SIGINT");
  process.once("exit", interrupt);
  const closed = new Promise((resolve) => {
    child.once("close", () => {
      proxy.close();
      for (const disconnect of guests)
        disconnect();
      process.off("exit", interrupt);
      resolve();
    });
  });
  const stop = async () => {
    interrupt();
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await closed;
    clearTimeout(force);
  };
  const unavailable = new FunnelError("Enable Funnel for your tailnet and check that HTTPS port 443 is available.");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    const origin = await new Promise((resolve, reject) => {
      child.once("error", () => reject(unavailable));
      child.once("close", () => reject(unavailable));
      for (const input of [child.stdout, child.stderr]) {
        import_node_readline.createInterface({ input }).on("line", (line) => {
          const url = line.trim();
          if (/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\/?$/i.test(url))
            resolve(url);
        });
      }
    });
    return { origin, stop, closed };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// src/host.ts
var import_node_child_process2 = require("node:child_process");
var import_node_fs = require("node:fs");
var import_node_os2 = require("node:os");
var import_node_path2 = require("node:path");
var import_node_readline2 = require("node:readline");

// src/bots/store.ts
var import_node_crypto = require("node:crypto");
var import_promises = require("node:fs/promises");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var validID = (id) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
var validText = (value) => typeof value === "string" && value.trim() !== "" && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value);
function parseBot(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return;
  }
  if (!record || typeof record !== "object" || Object.keys(record).length !== 3)
    return;
  const { id, name, job } = record;
  if (validID(id) && validText(name) && validText(job))
    return { id, name, job };
}
var data = () => process.env.XDG_DATA_HOME || import_node_path.join(import_node_os.homedir(), ".local", "share");
function localBotStore(dir = import_node_path.join(data(), "opencode", "together", "bots")) {
  const ensureDir = () => import_promises.mkdir(dir, { recursive: true, mode: 448 });
  return {
    async list() {
      await ensureDir();
      const bots = [];
      for (const file of await import_promises.readdir(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".json"))
          continue;
        const text = await import_promises.readFile(import_node_path.join(dir, file.name), "utf8").catch((error) => {
          if (error.code !== "ENOENT")
            throw error;
        });
        const bot = text && parseBot(text);
        if (bot && file.name === `${bot.id}.json`)
          bots.push(bot);
      }
      return bots;
    },
    async create({ name, job }) {
      if (!validText(name) || !validText(job))
        throw new Error("Enter a bot name and one job.");
      const bot = { id: import_node_crypto.randomUUID(), name, job };
      await ensureDir();
      const path = import_node_path.join(dir, `${bot.id}.json`);
      const temp = `${path}.tmp`;
      try {
        await import_promises.writeFile(temp, JSON.stringify(bot), { flag: "wx", mode: 384 });
        await import_promises.rename(temp, path);
      } finally {
        await import_promises.rm(temp, { force: true });
      }
      return bot;
    },
    async delete(id) {
      if (!validID(id))
        throw new Error("Invalid bot ID.");
      await import_promises.rm(import_node_path.join(dir, `${id}.json`), { force: true });
    }
  };
}

// src/invite-link.ts
var PAGE = "https://nessamurmur.github.io/opencode-together/#";
function inviteOrigin(url) {
  const host = /^https?:\/\/(\[[\da-f:.]+\]|[a-z\d.-]+)(?::[1-9]\d{0,4})?\/?$/i.exec(url)?.[1];
  if (!host || !URL.canParse(url))
    return;
  if (!host.startsWith("[") && host.split(".").some((label) => !/^[a-z\d]([a-z\d-]{0,61}[a-z\d])?$/i.test(label)))
    return;
  const { hostname, protocol, port } = new URL(url);
  if (!host.startsWith("[") && hostname !== host.toLowerCase())
    return;
  return `${protocol}//${hostname}:${port || (protocol === "https:" ? "443" : "80")}`;
}
function checksum(text) {
  let hash = 2166136261;
  for (const char of text)
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16);
}
function inviteLink({ origin, code, sessionID }) {
  const server = inviteOrigin(origin);
  if (!server || !/^ses_[\w-]+$/.test(sessionID))
    return;
  if (!/^[\w-]{21}[AQgw]$/.test(code))
    return;
  const pairing = `${server}/auth/connect/${code}?session=${sessionID}`;
  return `${PAGE}${pairing}&check=${checksum(pairing)}`;
}

// src/host.ts
var warning = "Use only a trusted LAN. Anyone on the network could intercept the unencrypted connection and gain full server access, including the ability to run commands.";
var inviteWarning = "Send this link privately. It works once within 5 minutes. Guests get full server access and can run commands.";
function networks(interfaces = import_node_os2.networkInterfaces()) {
  const choices = [{ kind: "This machine only", address: "127.0.0.1" }];
  for (const [name, entries] of Object.entries(interfaces)) {
    const tailscale = /^tailscale/i.test(name) || entries?.some((ip) => ip.address.startsWith("fd7a:115c:a1e0:"));
    for (const { address, family, internal } of entries ?? []) {
      if (internal || family !== "IPv4")
        continue;
      const [a, b] = address.split(".").map(Number);
      if (tailscale && a === 100 && b >= 64 && b <= 127)
        choices.unshift({ kind: "Tailnet", address });
      else if (a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168)
        choices.push({ kind: "LAN", address });
    }
  }
  return choices;
}
function hostChoices() {
  return [...networks(), { kind: funnelLabel, address: "127.0.0.1" }];
}
async function startHost(address, directory, [cli, ...args] = ["opencode"], sharePublicly = false) {
  if (sharePublicly && address !== "127.0.0.1")
    throw new Error("Funnel requires a local room");
  if (!networks().some((item) => item.address === address))
    throw new Error("Network unavailable");
  const password = crypto.randomUUID();
  const config = process.env.XDG_CONFIG_HOME || import_node_path2.join(process.env.HOME || import_node_os2.homedir(), ".config");
  const agents = import_node_path2.join(config, "opencode", "agents");
  const dataHome = import_node_fs.mkdtempSync(`${import_node_os2.tmpdir()}/together-room-`);
  const child = import_node_child_process2.spawn(cli, [...args, "serve", "--stdio", "--hostname", address, "--port", "0"], {
    cwd: directory,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: password,
      OPENCODE_DB: ":memory:",
      OPENCODE_TOGETHER_BOT_HOST: undefined,
      XDG_DATA_HOME: dataHome
    },
    stdio: ["pipe", "pipe", "ignore"]
  });
  const exited = new Promise((resolve) => child.once("close", () => resolve()));
  let cleaned;
  const cleanup = () => {
    if (cleaned)
      return cleaned;
    cleaned = exited.then(async () => {
      const bots = import_node_path2.join(dataHome, "opencode", "together", "bots");
      const ids = new Set((await localBotStore(bots).list()).map((bot) => bot.id));
      const botID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      for (const entry of import_node_fs.readdirSync(bots, { withFileTypes: true })) {
        if (!entry.isDirectory() || !botID.test(entry.name))
          continue;
        if (import_node_fs.lstatSync(import_node_path2.join(bots, entry.name, "memory"), { throwIfNoEntry: false })?.isDirectory())
          ids.add(entry.name);
      }
      for (const id of ids)
        import_node_fs.rmSync(import_node_path2.join(agents, `together-${id}.md`), { force: true });
      import_node_fs.rmSync(dataHome, { recursive: true, force: true });
    });
    cleaned.catch(() => {
      cleaned = undefined;
    });
    return cleaned;
  };
  cleanup();
  let funnel;
  const stop = async () => {
    await funnel?.stop();
    child.stdin.end();
    return cleanup();
  };
  const timeout = setTimeout(() => child.kill(), 30000);
  try {
    const ready = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Room server exited")));
      import_node_readline2.createInterface({ input: child.stdout }).once("line", resolve);
    });
    const { url } = JSON.parse(ready);
    if (typeof url !== "string" || !url.startsWith(`http://${address}:`) || new URL(url).origin !== url)
      throw new Error("Unexpected server address");
    const post = async (path, body = {}) => {
      const response = await fetch(`${url}/api/${path}`, {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error"
      });
      if (!response.ok)
        throw new Error("Could not host a room");
      return response.json();
    };
    const { data } = await post("session", { title: "Hosted room" });
    if (sharePublicly) {
      funnel = await openFunnel(new URL(url).port);
      funnel.closed.then(() => {
        funnel = undefined;
      });
      exited.then(() => funnel?.stop());
    }
    const pair = async (origin) => {
      const { code } = await post("pair");
      const line = inviteLink({ origin, code, sessionID: data.id });
      if (!line)
        throw new Error("Invalid invite");
      return line;
    };
    const inviteGuest = async () => {
      if (!funnel)
        throw new FunnelError("Funnel is off.");
      const line = await pair(funnel.origin);
      if (!funnel)
        throw new FunnelError("Funnel closed before the invite was ready.");
      return line;
    };
    return {
      line: sharePublicly ? await inviteGuest() : await pair(url),
      inviteGuest,
      pair: () => pair(url),
      get funnel() {
        return funnel;
      },
      stop
    };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// src/desktop/host.js
function hostIpc() {
  const { Ipc } = require("@opencode/plugin/gui");
  const { Schema } = require("effect");
  return Ipc.define({ id: "together.host", methods: { open: { input: Schema.String } } });
}
function withHost(plugin) {
  return {
    setup(ctx) {
      const { Command } = require("@opencode/plugin/gui");
      ctx.add(Command, {
        id: "host",
        title: "Host a room",
        section: "session",
        get enabled() {
          return !!ctx.sessions.current()?.server.local;
        },
        run: () => ctx.main(hostIpc()).open(ctx.sessions.current().directory)
      });
      return plugin.setup(ctx);
    },
    main(ctx) {
      const { clipboard, dialog } = require("electron");
      let room;
      let busy = false;
      ctx.provide(hostIpc(), {
        async open(directory, caller) {
          if (busy)
            return;
          busy = true;
          const window2 = ctx.windows.get(caller.window);
          const show = async (message, buttons, detail) => {
            const options = { message, buttons, detail, cancelId: buttons.length - 1 };
            return (await dialog.showMessageBox(window2, options)).response;
          };
          const showInvite = (title, line) => {
            clipboard.writeText(line);
            const again = room.funnel ? "Choose Host a room again to join, get a new guest invite, or stop sharing." : "Choose Host a room again to join the room or stop sharing.";
            return show(title, ["OK"], `${inviteWarning}

${line}

${again}`);
          };
          try {
            if (room) {
              const detail = "Stopping disconnects everyone and discards this temporary session.";
              const buttons = ["Copy my pairing link"];
              if (room.funnel)
                buttons.push("New guest invite", "Turn off Funnel");
              buttons.push("Stop sharing", "Cancel");
              const action = buttons[await show("Your room", buttons, detail)];
              if (action === "New guest invite")
                await showInvite("Guest invite copied.", await room.inviteGuest());
              if (action === "Turn off Funnel")
                await room.funnel?.stop();
              if (action === "Copy my pairing link")
                clipboard.writeText((await room.pair()).split("#")[1]);
              if (action === "Stop sharing") {
                await room.stop();
                room = undefined;
              }
              return;
            }
            const choices = hostChoices();
            const labels = choices.map(({ kind, address }) => kind === funnelLabel ? kind : `${kind} · ${address}`);
            const access = "Guests get full server access and can run commands.";
            const network = choices[await show("Host a room", [...labels, "Cancel"], access)];
            if (!network)
              return;
            if (network.kind === "LAN" && await show("Trust this LAN?", ["Host on LAN", "Cancel"], warning) !== 0)
              return;
            const share = network.kind === funnelLabel;
            if (share && await show("Make this server public?", ["Enable Funnel", "Cancel"], publicWarning) !== 0)
              return;
            const hosted = await startHost(network.address, directory, ctx.cli.command, share);
            if (caller.signal.aborted)
              return hosted.stop();
            room = hosted;
            await showInvite("Room hosted. Invite copied.", room.line);
          } catch (error) {
            await show(error instanceof FunnelError ? error.message : "Could not host a room.", ["OK"]);
          } finally {
            busy = false;
          }
        }
      });
      return () => room?.stop();
    }
  };
}

// src/desktop/panel.js
init_reports();

// src/tui/address.ts
var CGNAT = 0x64400000n;
var V4 = [
  ["loopback", 0x7f000000n, 8],
  ["unknown", 0n, 8],
  ["private", 0x0a000000n, 8],
  ["private", 0xac100000n, 12],
  ["private", 0xc0a80000n, 16],
  ["private", 0xa9fe0000n, 16],
  ["private", CGNAT, 10]
];
var V6 = [
  ["loopback", 1n, 128],
  ["unknown", 0n, 128],
  ["unknown", 0xfe80n << 112n, 10],
  ["private", 0xfc00n << 112n, 7]
];
var lookup = (ranges, width, ip) => ranges.find(([, base, bits]) => ip >> width - BigInt(bits) === base >> width - BigInt(bits))?.[0] ?? "public";
var OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
var DOTTED = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
var parseV4 = (text) => {
  const parts = DOTTED.exec(text)?.slice(1);
  return parts?.reduce((ip, part) => ip << 8n | BigInt(part), 0n);
};
var parseV6 = (text) => {
  if (!/^[\da-f:.]+$/i.test(text))
    return;
  const groups = (side) => side === "" ? [] : side.split(":").flatMap((group) => {
    if (!group.includes("."))
      return [BigInt(`0x${group}`)];
    const v4 = parseV4(group);
    return v4 === undefined ? [-1n] : [v4 >> 16n, v4 & 0xffffn];
  });
  const [head = "", tail] = text.split("::");
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const all = [...left, ...Array(8 - left.length - right.length).fill(0n), ...right];
  return all.includes(-1n) ? undefined : all.reduce((ip, group) => ip << 16n | group, 0n);
};
var TAILNET = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+ts\.net$/;
var host = (name) => {
  if (name === "localhost")
    return "loopback";
  if (name.startsWith("[")) {
    const ip = parseV6(name.slice(1, -1));
    if (ip === undefined)
      return "unknown";
    return ip >> 32n === 0xffffn ? lookup(V4, 32n, ip & 0xffffffffn) : lookup(V6, 128n, ip);
  }
  const ip = parseV4(name);
  if (ip !== undefined)
    return lookup(V4, 32n, ip);
  return TAILNET.test(name) ? "private" : "unknown";
};
var AUTHORITY = /^(https?):\/\/(\[[^\]]*\]|[^/?#:@[\]]*)(?::\d*)?(?:[/?#]|$)/i;
function classify(url) {
  const match = AUTHORITY.exec(url);
  if (!match || !URL.canParse(url))
    return "unknown";
  const [, scheme = "", name = ""] = match;
  const address = host(name.toLowerCase());
  if (address === "loopback")
    return address;
  return scheme.toLowerCase() === "https" ? "https" : address;
}
function isTailnet(origin) {
  const name = new URL(origin).hostname;
  const ip = parseV4(name);
  if (ip !== undefined)
    return ip >> 22n === CGNAT >> 22n;
  return TAILNET.test(name) || name.startsWith("[fd7a:115c:a1e0:");
}

// src/tui/invite.ts
var LAN_WARNING = "Plain HTTP can expose full server access. Only use your tailnet or a trusted LAN.";
var REFUSED = "Use a Tailscale address, a trusted LAN, or an HTTPS proxy to invite someone.";
var BAD_PUBLIC_URL = "Use an HTTP or HTTPS server address without credentials, a path, a query or a fragment.";
var INVITE_LINK_START = "--- invite link ---";
var INVITE_LINK_END = "--- end invite link ---";
function formatInviteLink(line) {
  return `${INVITE_LINK_START}
${line}
${INVITE_LINK_END}`;
}
function formatInviteMessage(made, copyNote) {
  const head = copyNote ? `${made.summary}

${copyNote}` : made.summary;
  return `${head}

Desktop link
${formatInviteLink(made.line)}

Terminal (copy as one line)
${made.terminal}`;
}
function invite({ urls, publicUrl, code, expiresInSeconds, sessionID, insecure }) {
  if (!sessionID)
    return { kind: "refused", message: "Open a session before you invite someone." };
  const wanted = publicUrl?.trim();
  const origins = (wanted ? [wanted] : urls).map(inviteOrigin).filter((url) => url !== undefined);
  if (wanted && !origins.length)
    return { kind: "refused", message: BAD_PUBLIC_URL };
  const local = origins.every((url) => classify(url) === "loopback");
  const origin = local ? origins[0] : origins.find(isTailnet) ?? origins.find((url) => classify(url) === "https") ?? origins.find((url) => classify(url) === "private");
  if (!origin)
    return { kind: "refused", message: REFUSED };
  if (!insecure && classify(origin) === "private")
    return { kind: "lan", message: LAN_WARNING };
  const line = inviteLink({ origin, code, sessionID });
  if (!line)
    return { kind: "refused", message: "Invalid pairing code or session ID. Request a new invite." };
  const minutes = Math.max(1, Math.round(expiresInSeconds / 60));
  const scope = local ? " This link works only on this machine." : "";
  const summary = `Share privately. This link works once within ${minutes} minutes. The guest gets full server access, including files and commands.${scope}`;
  const terminal = [
    `(link='${line}'; t=$(curl -qgfsS -H 'Accept: application/json' "\${link#*#}") &&`,
    `t=$(printf '%s' "$t" | jq -er '.token | strings') && [ -n "$t" ] ||`,
    `{ echo 'Pairing failed. Check curl and jq and ask for a new invite.' >&2; exit 1; };`,
    `OPENCODE_PASSWORD="$t" opencode --server '${origin}' --session '${sessionID}')`
  ].join(" ");
  const message = formatInviteMessage({ summary, line, terminal });
  return { kind: "line", line, terminal, summary, message };
}

// src/diff-files.ts
var empty = "No changes to show";
function diffRows(files) {
  const totals = new Map;
  for (const change of files) {
    const { file, additions, deletions, patch } = change;
    const total = totals.get(file) ?? { additions: 0, deletions: 0, patches: [] };
    total.additions += additions;
    total.deletions += deletions;
    if (patch !== undefined)
      total.patches.push(change);
    totals.set(file, total);
  }
  return Array.from(totals, ([file, { additions, deletions, patches }]) => ({
    file,
    patches,
    label: `+${additions} -${deletions}  ${file}`
  }));
}
var added = { light: "#116329", dark: "#7ee787" };
var removed = { light: "#b42318", dark: "#ffa198" };
function hunks(patches) {
  const blocks = [];
  for (const { patch, additions, deletions } of patches) {
    const start = patch.search(/^@@/m);
    if (start < 0) {
      const binary = !patch && !additions && !deletions || /^(Binary files |GIT binary patch)/m.test(patch);
      blocks.push({ text: binary ? "binary file" : "No hunks available" });
      continue;
    }
    for (const line of patch.slice(start).replace(/\r?\n$/, "").split(/\r?\n/)) {
      const color = line[0] === "+" ? added : line[0] === "-" ? removed : undefined;
      const last = blocks.at(-1);
      if (last && last.color === color)
        last.text += `
${line}`;
      else
        blocks.push({ text: line, color });
    }
  }
  return blocks;
}
function watchDiff(client, sessionID, draw, cache) {
  const controller = new AbortController;
  const { signal } = controller;
  let latest = 0;
  const failed = "Could not load changes.";
  let selected;
  let open = false;
  function show(data) {
    if (typeof data === "string")
      return draw({ notice: data, rows: [] });
    if (!data.some((row) => row.patches.length))
      return draw({ notice: data.map((row) => row.label).join(`
`) || empty, rows: [] });
    const rows = data;
    const row = rows.find((row) => row.file === selected) ?? rows[0];
    if (row.file !== selected)
      open = false;
    selected = row.file;
    function pick(file) {
      selected = file ?? row.file;
      open = file !== undefined;
      show(rows);
    }
    function key(key) {
      if (open && key === "left")
        pick();
      else if (!open && key === "return")
        pick(row.file);
      else if (!open && (key === "up" || key === "down")) {
        selected = rows[rows.indexOf(row) + (key === "up" ? -1 : 1)]?.file ?? row.file;
        show(rows);
      } else
        return false;
      return true;
    }
    draw(open ? { rows: [], title: `← Files  ${row.file}`, blocks: hunks(row.patches), pick, key } : { rows, selected, pick, key });
  }
  async function refresh() {
    const request = ++latest;
    let result;
    try {
      const ranges = [];
      let range;
      let cursor;
      do {
        const page = await client.message.list({ sessionID, ...cursor ? { cursor } : { order: "asc" } }, { signal });
        if (signal.aborted || request !== latest)
          return;
        for (const message of page.data) {
          if (message.type === "location-switched")
            range = undefined;
          if (message.type !== "user")
            continue;
          if (range)
            range.to = message.id;
          else {
            range = { from: message.id, to: message.id };
            ranges.push(range);
          }
        }
        cursor = page.cursor.next ?? undefined;
      } while (cursor);
      const files = await Promise.all(ranges.map(({ from, to }) => client.session.diff({ sessionID, from, to, context: 0 }, { signal })));
      result = diffRows(files.flat());
    } catch (error) {
      result = error instanceof Error && error.message === "Turn range spans a location change" ? "Can't compare changes across worktrees." : failed;
    }
    if (!signal.aborted && request === latest)
      show(result);
  }
  async function listen() {
    const events = client.event.subscribe({ types: ["session.step.ended", "session.execution.succeeded"], signal });
    for await (const event of events) {
      if (event.type !== "server.connected" && event.data.sessionID === sessionID)
        refresh();
    }
  }
  const messages = cache?.session.message.list(sessionID);
  show(messages?.length && messages.every((m) => m.type !== "user" && m.type !== "assistant") ? empty : "Loading changes…");
  listen().catch(() => {
    if (!signal.aborted)
      show(failed);
  });
  refresh();
  return () => controller.abort();
}

// src/desktop/diff.js
init_dom();
function diffPage(session, onCleanup) {
  const page = el("div", "page log");
  page.style.whiteSpace = "pre-wrap";
  page.style.overflowWrap = "anywhere";
  page.style.fontFamily = "monospace";
  let stop, title, tab;
  function fromTab(event) {
    if (!event.defaultPrevented)
      page.onkeydown(event);
  }
  function close() {
    tab?.removeEventListener("keydown", fromTab);
    stop?.();
    stop = undefined;
  }
  function draw(view) {
    page.onkeydown = (event) => {
      const key = { ArrowUp: "up", ArrowDown: "down", Enter: "return", ArrowLeft: "left" }[event.key];
      if (key && view.key?.(key)) {
        event.preventDefault();
        event.stopPropagation();
        page.focus();
      }
    };
    const scrollTop = title === view.title ? page.scrollTop : 0;
    page.textContent = view.notice ?? "";
    title = view.title;
    function button(label, file) {
      const node = el("button", "", label);
      node.tabIndex = -1;
      node.style.cssText = "flex:none;text-align:left;white-space:pre-wrap";
      node.onclick = () => {
        page.focus();
        view.pick(file);
      };
      page.append(node);
      if (file === view.selected) {
        node.style.color = "var(--accent)";
        node.style.fontWeight = "bold";
        node.scrollIntoView({ block: "nearest" });
      }
      return node;
    }
    for (const row of view.rows)
      button(row.label, row.file);
    if (!title)
      return;
    const back = button(title);
    back.style.cssText += ";position:sticky;top:-14px;border-radius:0;background:var(--v2-background-bg-layer-01,var(--background-base))";
    for (const { text, color } of view.blocks) {
      const block = el("div", "", text);
      block.style.flex = "none";
      if (color)
        block.style.color = `light-dark(${color.light},${color.dark})`;
      page.append(block);
    }
    page.scrollTop = scrollTop;
  }
  page.addEventListener("together-diff", () => {
    if (page.hidden)
      return close();
    if (stop)
      return;
    tab = document.activeElement;
    tab?.addEventListener("keydown", fromTab);
    stop = watchDiff(session.server.client, session.id, draw);
  });
  onCleanup(close);
  return page;
}

// src/desktop/panel.js
init_dom();

// src/plan-todos.ts
var labels = { completed: "Completed", in_progress: "In progress", pending: "Pending", cancelled: "Cancelled" };
var loading = { notice: "Loading plan…" };
var statusLabel = (todo) => labels[todo.status];
function isTodo(item) {
  return !!item && typeof item === "object" && !Array.isArray(item) && typeof item.content === "string" && typeof item.status === "string" && Object.hasOwn(labels, item.status);
}
function latestTodos(messages) {
  for (const message of messages) {
    if (message.type !== "assistant")
      continue;
    for (const part of message.content.toReversed()) {
      if (part.type !== "tool" || part.name !== "todowrite" || part.state.status !== "completed")
        continue;
      const todos = part.state.input.todos;
      if (Array.isArray(todos) && todos.every(isTodo))
        return todos;
    }
  }
}
async function readPlan(client, sessionID, signal) {
  let cursor;
  const limit = 50;
  do {
    const page = await client.message.list({ sessionID, limit, type: "assistant", ...cursor ? { cursor } : { order: "desc" } }, { signal });
    const todos = latestTodos(page.data);
    if (todos)
      return todos;
    cursor = page.data.length === limit ? page.cursor.next ?? undefined : undefined;
  } while (cursor && !signal.aborted);
  return [];
}
function watchPlan({ client, data }, sessionID, draw) {
  let request;
  const refresh = async () => {
    request?.abort();
    request = new AbortController;
    const { signal } = request;
    try {
      const todos = await readPlan(client, sessionID, signal);
      if (!signal.aborted)
        draw(todos.length ? { todos } : { notice: "No plan to show" });
    } catch {
      if (!signal.aborted)
        draw({ notice: "Could not load the plan. Reopen Plan to try again." });
    }
  };
  const offWrite = data.on("session.tool.success", ({ data }) => {
    if (data.sessionID === sessionID && Array.isArray(data.metadata?.todos))
      refresh();
  });
  const offRevert = data.on("session.revert.committed", ({ data }) => {
    if (data.sessionID === sessionID)
      refresh();
  });
  const offConnect = data.on("server.connected", refresh);
  refresh();
  return () => {
    request.abort();
    offWrite();
    offRevert();
    offConnect();
  };
}

// src/desktop/plan.js
init_dom();
function planPage(session, onCleanup) {
  const page = el("div", "page log");
  page.style.overflowWrap = "anywhere";
  let stop;
  onCleanup(() => stop?.());
  return {
    page,
    show(visible) {
      if (!visible || page.hidden) {
        stop?.();
        stop = undefined;
      } else if (!stop) {
        page.replaceChildren(loading.notice);
        stop = watchPlan(session.server, session.id, (plan) => {
          if (plan.notice)
            return page.replaceChildren(plan.notice);
          page.replaceChildren(...plan.todos.map((todo) => {
            const row = el("p", "", el("b", "", statusLabel(todo)), " · ", todo.content);
            row.style.marginBottom = "12px";
            return row;
          }));
        });
      }
    }
  };
}

// src/desktop/tabs.js
init_dom();
function tabStrip(pages, onSelect) {
  const tabs = el("div", "views");
  tabs.role = "tablist";
  tabs.ariaLabel = "Room views";
  const buttons = Object.keys(pages).map((name, index) => {
    const button = el("button", "", name);
    button.role = "tab";
    button.title = `${name} · Alt+${index + 1}`;
    button.setAttribute("aria-keyshortcuts", `Alt+${index + 1}`);
    button.id = `view-${crypto.randomUUID()}`;
    const page = pages[name];
    page.role = "tabpanel";
    page.id = `${button.id}-page`;
    page.tabIndex = 0;
    button.setAttribute("aria-controls", page.id);
    page.setAttribute("aria-labelledby", button.id);
    button.onclick = () => select(index);
    button.onkeydown = (event) => {
      const last = buttons.length - 1;
      const next = {
        ArrowLeft: index ? index - 1 : last,
        ArrowRight: index === last ? 0 : index + 1,
        Home: 0,
        End: last
      }[event.key];
      if (next === undefined)
        return;
      event.preventDefault();
      event.stopPropagation();
      select(next);
    };
    tabs.append(button);
    return button;
  });
  function select(index, focus = true) {
    buttons.forEach((button, i) => {
      button.ariaSelected = String(i === index);
      button.tabIndex = i === index ? 0 : -1;
      Object.values(pages)[i].hidden = i !== index;
    });
    if (focus)
      buttons[index].focus();
    if (!pages.Summary.hidden)
      pages.Summary.dispatchEvent(new Event("together-summary", { bubbles: true }));
    pages.Diff.dispatchEvent(new Event("together-diff"));
    onSelect(index);
  }
  return { tabs, select };
}

// src/desktop/panel.js
function desktopLayout(width, preferred = 360) {
  const chat = width < 800 ? width : Math.max(320, Math.min(preferred, width - 480, 420));
  return { session: width - chat, chat, divider: 0 };
}
function roster(members, me, expanded = false) {
  const people = [...members].sort((a, b) => Number(b.memberID === me) - Number(a.memberID === me));
  return expanded ? { people, more: 0 } : { people: people.slice(0, 6), more: Math.max(0, people.length - 6) };
}
var waiting = {
  connecting: "Connecting to the room…",
  offline: "Can't reach the room. Trying again…",
  unavailable: "This server has no room yet. OpenCode Together needs to be installed on the host."
};
function statusText(state) {
  if (state.status === "joined")
    return;
  return state.unavailable ? waiting.unavailable : waiting[state.status];
}
async function desktopInvite(session, confirm) {
  const { client, url } = session.server;
  const [{ urls }, { code, expires_in }] = await Promise.all([client.server.info(), client.server.pair()]);
  const publicUrl = /^https:\/\//i.test(url) ? url : undefined;
  const input = { urls, publicUrl, code, expiresInSeconds: expires_in, sessionID: session.id };
  const made = invite(input);
  if (made.kind !== "lan")
    return made;
  return await confirm() ? invite({ ...input, insecure: true }) : undefined;
}
function createView({ ctx, seat, root, panel, back, divider, setCount, createEffect, onCleanup }) {
  const { room, drafts, key } = seat;
  const mobile = panel.placement() === "mobile";
  const icon = (name) => ctx.ui.Icon({ name });
  const empty = el("div", "empty", icon("speech-bubble"), el("p", "", "Only you are here. Select Invite to share this room."));
  const share = el("button", "more", "Invite");
  share.onclick = async () => {
    const session = ctx.sessions.current();
    if (session?.key !== key)
      return;
    share.disabled = true;
    try {
      const made = await desktopInvite(session, () => ctx.dialogs.confirm({ title: "Do you trust this network?", description: LAN_WARNING, confirm: "Copy link" }));
      if (!made || ctx.sessions.current()?.key !== key)
        return;
      if (made.kind !== "line")
        return ctx.toast.show({ title: made.message, variant: "error" });
      await ctx.system.copy(made.line);
      const terminal = await ctx.dialogs.confirm({
        title: "Invite link copied",
        description: made.summary,
        cancel: "Done",
        confirm: "Copy terminal command"
      });
      if (terminal) {
        await ctx.system.copy(made.terminal);
        ctx.toast.show({ title: "Terminal command copied", variant: "success" });
      }
    } catch {
      ctx.toast.show({ title: "Could not copy an invite. Check the server and clipboard access.", variant: "error" });
    } finally {
      share.disabled = false;
    }
  };
  const exit = el("button", "back", icon("arrow-left"), "Back to session");
  exit.ariaLabel = "Back to session";
  const close = el("button", "close", icon("chevron-right"));
  close.title = close.ariaLabel = "Collapse room chat";
  close.onclick = exit.onclick = back;
  const note = el("p", "note", "The window is narrow, so Room opens on its own screen.");
  const count = el("small");
  const list = el("ul");
  list.ariaLabel = "People in the room";
  const log = el("div", "log");
  log.role = "region";
  log.ariaLabel = "Room messages";
  log.tabIndex = 0;
  const input = el("textarea");
  input.placeholder = input.ariaLabel = "Message the room";
  const send = el("button", "send", "Send");
  const error = el("div");
  error.role = "alert";
  const hint = el("div", "hint");
  const help = el("p", "", "Only people in this room see this. The agent doesn't.");
  input.ariaDescribedByElements = [hint, help];
  const footer = el("footer", "", error, el("div", "field", input, send), hint, help);
  const chat = el("div", "page", list, log, footer);
  const notice = (title, body) => el("div", "page", el("div", "notice", el("b", "", title), el("p", "", body)));
  const plan = planPage(ctx.sessions.current(), onCleanup);
  const pages = {
    Chat: chat,
    Summary: notice("Room summary", "Run /summary in the terminal to review a draft and send it to the agent."),
    Plan: plan.page,
    Diff: diffPage(seat.session, onCleanup)
  };
  let expanded = false;
  let pinned = true;
  const show = () => {
    plan.show(panel.visible());
    if (panel.visible() && !chat.hidden && pinned) {
      setCount(0);
      requestAnimationFrame(bottom);
    }
  };
  const { tabs, select } = tabStrip(pages, show);
  const header = el("header", "", el("b", "", "Room"), count, share, close);
  root.replaceChildren(exit, note, header, tabs, ...Object.values(pages));
  const shortcut = (event) => {
    if (!panel.visible() || !event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || event.isComposing)
      return;
    const index = ["Digit1", "Digit2", "Digit3", "Digit4"].indexOf(event.code);
    if (index < 0)
      return;
    event.preventDefault();
    event.stopPropagation();
    select(index);
  };
  window.addEventListener("keydown", shortcut, true);
  onCleanup(() => window.removeEventListener("keydown", shortcut, true));
  function sync() {
    const n = Array.from(draftText(input.value)).length;
    send.disabled = !n || n > 2000 || room.state.status !== "joined";
    hint.replaceChildren();
    if (n)
      hint.append("Enter sends · Shift+Enter new line");
    if (n >= 1800)
      hint.append(el("b", "", n > 2000 ? problemText({ type: "invalid_text" }) : `${2000 - n} characters left`));
  }
  createEffect(() => {
    if (!drafts.value)
      return;
    const text = drafts.value[key] ?? "";
    if (input.value !== text) {
      input.value = text;
      sync();
      input.scrollTop = input.scrollHeight;
    }
  });
  input.oninput = () => {
    sync();
    const text = input.value;
    drafts.update((values) => {
      if (text)
        values[key] = text;
      else
        delete values[key];
    });
  };
  send.onclick = async () => {
    const pending = submitDraft(input, room.say, seat);
    sync();
    input.focus();
    const problem = await pending;
    error.textContent = problem ? problemText(problem) : "";
    if (problem)
      sync();
  };
  root.onkeydown = (event) => {
    if (event.isComposing)
      return;
    if (event.key === "Escape") {
      event.stopPropagation();
      if (root.classList.contains("single"))
        back();
      else
        ctx.screen.current()?.composer.focus();
    }
    if (event.target === input && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      send.click();
    }
  };
  const bottom = () => {
    log.scrollTop = log.scrollHeight;
  };
  log.onscroll = () => {
    if (!panel.visible() || chat.hidden)
      return;
    pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
    if (pinned)
      setCount(0);
  };
  select(0, false);
  const observer = new ResizeObserver(() => {
    if (pinned)
      bottom();
  });
  observer.observe(log);
  onCleanup(() => observer.disconnect());
  function who(node, member, message = false) {
    const self = member.memberID === room.me;
    const name = el(message ? "b" : "span", "name", self && message ? "You" : member.name);
    name.title = member.name;
    node.style.setProperty("--person", member.colour[ctx.appearance.mode()]);
    node.append(el("span", "icon", member.icon), el("span", "identity-ring", member.initial), name);
    if (!message && self)
      node.append(el("small", "", "(you)"));
    return node;
  }
  function draw({ members, messages }) {
    const { people, more } = roster(members, room.me, expanded);
    const summary = members.length === 1 ? "Just you" : `${members.length} in the room`;
    count.textContent = `· ${statusText(room.state) ?? summary}`;
    list.replaceChildren(...people.map((member) => who(el("li"), member)));
    if (more) {
      const button = el("button", "more", `+${more} more`);
      button.title = button.ariaLabel = "Show everyone in the room";
      button.onclick = () => {
        expanded = true;
        draw(room.state);
        list.tabIndex = 0;
        list.focus();
        list.scrollTop = list.children[5].offsetHeight * 5;
      };
      list.append(el("li", "", button));
    }
    const content = document.createDocumentFragment();
    if (!messages.length && members.length === 1)
      content.append(empty);
    let prev;
    let group;
    for (const m of messages) {
      const title = m.reportTitle;
      const divider = m.id === seat.first;
      if (divider)
        content.append(el("div", "divider", "New messages"));
      if (title || divider || prev?.from.memberID !== m.from.memberID || m.at - prev.at > 120000) {
        const head = title ? el("div", "who", el("b", "name", reportByline(m.from))) : who(el("div", "who"), m.from, true);
        head.append(el("time", "", new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })));
        group = el("article", m.from.memberID === room.me ? "mine" : "", head);
        group.style.setProperty("--person", m.from.colour[ctx.appearance.mode()]);
        content.append(group);
      }
      if (title)
        group.append(el("p", "", el("b", "", title)));
      group.append(el("p", "", m.text));
      prev = m;
    }
    log.replaceChildren(content);
    if (pinned)
      bottom();
    sync();
  }
  createEffect(() => draw(room.state));
  onCleanup(room.subscribe(draw));
  root.classList.toggle("single", mobile);
  createEffect(() => {
    if (!panel.visible() || mobile)
      return root.classList.remove("solo");
    const row = root.closest("[data-pane-row]");
    if (!row)
      return;
    const stored = ctx.layout.side.width("room") ?? 360;
    if (stored !== divider.applied)
      divider.preferred = stored;
    const resize = () => {
      const width = row.clientWidth - parseFloat(getComputedStyle(row).columnGap);
      const { session, chat } = desktopLayout(width, divider.preferred);
      root.classList.toggle("solo", !session);
      root.classList.toggle("single", !session);
      if (!session)
        return;
      divider.applied = chat;
      if (stored !== chat)
        ctx.layout.side.resize("room", chat);
    };
    const sizes = new ResizeObserver(resize);
    sizes.observe(row);
    onCleanup(() => sizes.disconnect());
  });
  return {
    reading: () => !chat.hidden && pinned,
    show,
    compose() {
      select(0, false);
      input.focus();
    }
  };
}

// src/desktop/plugin.js
init_room();

// src/desktop/style.js
var css = `
.together-room,.together-tab{--accent:#0550ae;--ink:white;--tint:#eef3fb;--edge:#767676}
[data-color-scheme=dark] :is(.together-room,.together-tab){--accent:#79c0ff;--ink:#0b1220;--tint:#2b3445;--edge:#8b929e}
.together-label{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.together-tab.new,.together-room .send:enabled{background:var(--accent);color:var(--ink);border-color:var(--accent)}
.together-tab.new{padding:2px 8px;border-radius:99px;font-weight:600}
[data-pane-row]:has(.together-room.solo) > [data-slot=session-chat-panel]{display:none}
[data-slot=session-review-content]:has(.together-room.solo){width:100%!important}
.together-room{
 display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;line-height:1.5;
 background:var(--v2-background-bg-layer-01,var(--background-base));color:var(--text-strong);--line:1px solid var(--border-weak-base);
 & :is(header,li,.who,.field,.hint,.divider){display:flex;align-items:center;gap:8px}
 & :is(time,small,footer p,.hint,.divider){font-size:12px;color:color-mix(in srgb,var(--text-base),var(--text-strong) 25%)}
 & button{min-height:24px;cursor:pointer;border-radius:4px}
 & button:enabled:hover{background:var(--surface-base-hover)}
 & :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
 & .back,& .close{display:flex;align-items:center;gap:8px;justify-content:center}
 & .back{justify-content:start;padding:10px 16px;text-align:left}
 & .note{background:var(--tint);padding:8px 16px;font-size:12px}
 &:not(.single) :is(.back,.note),&.single .close{display:none}
 & header{padding:12px 16px 8px}
 & .views{display:flex;flex:none;gap:4px;border-bottom:var(--line);padding:0 12px}
 & .views button{flex:1;padding:6px 4px 8px;border-radius:4px 4px 0 0;border-bottom:2px solid transparent}
 & .views [aria-selected=true]{color:var(--accent);border-color:currentColor;font-weight:600}
 & .page:not([hidden]){display:flex;flex:1;min-height:0;flex-direction:column}
 & .page[hidden]{display:none}
 & .page ul{padding-top:12px}
 & .page .notice{padding:20px 16px;display:grid;gap:6px}
 & .close{width:24px;margin-left:auto;font-size:18px}
 & ul{padding:0 16px 12px;overflow:auto;max-height:min(216px,32%);border-bottom:var(--line)}
 & li{padding:2px 0}
 & .more{color:var(--accent);text-decoration:underline;text-underline-offset:2px}
 & .icon{width:20px;font-size:16px;text-align:center}
 & .identity-ring{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;border:2px solid var(--person);font-size:12px;font-weight:600;flex:none}
 & .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
 & .log{flex:1;overflow:auto;min-height:0;padding:16px;outline-offset:-2px}
 & .empty{display:grid;place-content:center;justify-items:center;gap:12px;height:100%;text-align:center;color:var(--text-base)}
 & article{border-left:3px solid var(--person);padding:4px 8px 4px 12px;border-radius:0 4px 4px 0}
 & article+article{margin-top:12px}
 & article p{margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere}
 & .mine{background:var(--tint)}
 & .divider{color:var(--accent);margin:12px 0;font-weight:600}
 & .divider:before,& .divider:after{content:"";border-top:1px solid;flex:1}
 & footer{padding:16px;border-top:var(--line)}
 & .field{align-items:end;gap:12px}
 & textarea,& .send{padding:8px;border:1px solid var(--edge);border-radius:4px;background:var(--background-base)}
 & textarea{flex:1;min-width:0;resize:none;line-height:1.5;field-sizing:content;min-height:calc(2lh + 18px);max-height:calc(6lh + 18px)}
 & .send{padding-inline:12px}
 & .send:disabled{cursor:default;color:var(--text-base)}
 & .hint{flex-wrap:wrap;gap:4px}
 & time,& .hint b{margin-left:auto;white-space:nowrap}
 & footer p,& .hint:not(:empty){margin-top:8px}
}
`;

// src/summary.ts
function summaryPrompt(lines) {
  return [
    "Summarize this chat between people working together on a coding task.",
    "Write a short, neutral summary in plain text, at most 8 lines, with three parts:",
    "Decisions, Open questions, and Next step (the one they agreed on, or none).",
    "Use only what the messages say. Do not add advice. Do not use tools.",
    "",
    "Chat:",
    ...lines.map((line) => `${line.name}: ${line.text}`)
  ].join(`
`);
}
function parseModel(value) {
  if (typeof value !== "string")
    return;
  const cut = value.indexOf("/");
  return cut > 0 && cut < value.length - 1 ? { providerID: value.slice(0, cut), id: value.slice(cut + 1) } : undefined;
}
function pickModel(option, small, session) {
  if (option === undefined)
    return small ?? session;
  const model = parseModel(option);
  if (!model)
    throw new Error("Set summaryModel as provider/model, for example ollama/llama3.2.");
  return model;
}

// src/summary-edits.ts
function diff(before, after) {
  const a = [...before];
  const b = [...after];
  let left = 0;
  while (left < a.length && a[left] === b[left])
    left++;
  let right = 0;
  while (right < Math.min(a.length, b.length) - left && a.at(-1 - right) === b.at(-1 - right))
    right++;
  return {
    start: a.slice(0, left).join("").length,
    remove: a.slice(left, a.length - right).join("").length,
    insert: b.slice(left, b.length - right).join("")
  };
}
function applyRanges(text, edits) {
  let end = 0;
  let result = "";
  for (const { start, remove, insert } of edits) {
    if (start + remove > text.length)
      return;
    if ((text.codePointAt(start - 1) ?? 0) > 65535 || (text.codePointAt(start + remove - 1) ?? 0) > 65535)
      return;
    result += text.slice(end, start) + insert;
    end = start + remove;
  }
  return result + text.slice(end);
}
function transform(edits, over, afterTies) {
  const result = [];
  let index = 0;
  let shift = 0;
  let removedThrough = 0;
  function project(position, includeTies) {
    while (index < over.length) {
      const { start, remove, insert } = over[index];
      if (start > position || start === position && !includeTies)
        break;
      shift += insert.length - remove;
      removedThrough = start + remove;
      index++;
    }
    return Math.max(position, removedThrough) + shift;
  }
  for (const { start, remove, insert } of edits) {
    if (insert)
      result.push({ start: project(start, afterTies), remove: 0, insert });
    const end = start + remove;
    let position = start;
    while (position < end) {
      const from = project(position, true);
      position = Math.min(end, over[index]?.start ?? end);
      const to = project(position, false);
      if (to > from)
        result.push({ start: from, remove: to - from, insert: "" });
    }
  }
  return result;
}
function residual(length, batches) {
  let pieces = [{ start: 0, length }];
  for (const batch of batches) {
    const next = [];
    let index = 0;
    let base = 0;
    let position = 0;
    const advance = (end, keep) => {
      while (position < end && index < pieces.length) {
        const piece = pieces[index];
        const from = position - base;
        const to = Math.min(piece.length, end - base);
        if (keep)
          next.push(typeof piece === "string" ? piece.slice(from, to) : { start: piece.start + from, length: to - from });
        position = base + to;
        if (to === piece.length) {
          base = position;
          index++;
        }
      }
    };
    for (const { start, remove, insert } of batch) {
      advance(start, true);
      advance(start + remove, false);
      const last = next.at(-1);
      if (typeof last === "string")
        next[next.length - 1] = last + insert;
      else if (insert)
        next.push(insert);
    }
    advance(Infinity, true);
    pieces = next;
  }
  const edits = [];
  let start = 0;
  let insert = "";
  for (const piece of [...pieces, { start: length, length: 0 }]) {
    if (typeof piece === "string") {
      insert += piece;
      continue;
    }
    if (insert || piece.start > start)
      edits.push({ start, remove: piece.start - start, insert });
    start = piece.start + piece.length;
    insert = "";
  }
  return edits;
}
function splitBatches(edits, limit = 65536) {
  const batches = [[]];
  let batch = batches[0];
  let remaining = limit;
  let shift = 0;
  let delta = 0;
  for (const edit of edits) {
    const points = [...edit.insert];
    let remove = edit.remove;
    let offset = 0;
    do {
      if (!remaining) {
        shift += delta;
        delta = 0;
        remaining = limit;
        batch = [];
        batches.push(batch);
      }
      const insert = points.slice(offset, offset + remaining).join("");
      batch.push({ start: edit.start + shift + edit.remove - remove, remove, insert });
      delta += insert.length - remove;
      remove = 0;
      const used = Math.min(remaining, points.length - offset);
      offset += used;
      remaining -= used;
    } while (offset < points.length);
  }
  return batches;
}

// src/summary-input.ts
function inputRange(before, after, caret, selection) {
  const delta = after.length - before.length;
  const candidates = [];
  if (selection)
    candidates.push(selection);
  if (caret !== undefined)
    candidates.push({ start: caret - Math.max(delta, 0), remove: Math.max(-delta, 0) });
  for (const { start, remove } of candidates) {
    if (start < 0 || remove < 0 || remove + delta < 0)
      continue;
    const insert = after.slice(start, start + remove + delta);
    const edit = { start, remove, insert };
    if (insert.isWellFormed() && applyRanges(before, [edit]) === after)
      return edit;
  }
  return diff(before, after);
}
function words(text) {
  const found = new Map;
  for (const { 0: word, index } of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu))
    found.set(word, found.has(word) ? -1 : index);
  return found;
}
function snapshotEdits(before, after) {
  if (before === after)
    return [];
  const edits = [];
  let left = 0;
  let right = 0;
  function gap(a, b) {
    const edit = diff(before.slice(left, a), after.slice(right, b));
    const start = left + edit.start;
    const middle = before.slice(start, start + edit.remove);
    const inside = middle && edit.insert.indexOf(middle);
    if (inside && inside > 0 && edit.insert.lastIndexOf(middle) === inside) {
      edits.push({ start, remove: 0, insert: edit.insert.slice(0, inside) });
      const suffix = edit.insert.slice(inside + middle.length);
      if (suffix)
        edits.push({ start: start + middle.length, remove: 0, insert: suffix });
    } else if (edit.remove || edit.insert)
      edits.push({ ...edit, start });
  }
  const target = words(after);
  for (const [word, from] of words(before)) {
    const to = target.get(word);
    if (from < left || to === undefined || to < right)
      continue;
    gap(from, to);
    left = from + word.length;
    right = to + word.length;
  }
  gap(before.length, after.length);
  return edits;
}
function moveThrough(edits, offset, right = false) {
  let shift = 0;
  for (const { start, remove, insert } of edits) {
    if (offset < start || offset === start && !right)
      break;
    if (offset < start + remove)
      return start + shift + insert.length;
    shift += insert.length - remove;
  }
  return offset + shift;
}
function endpoints(edits) {
  return edits.flatMap(({ start, remove, insert }) => remove && insert ? [
    { start, remove, insert: "" },
    { start: start + remove, remove: 0, insert }
  ] : [{ start, remove, insert }]);
}
function rebaseEdits(before, after, batches, peer = snapshotEdits(before, after)) {
  let remote = endpoints(peer);
  let text = after;
  const local = [];
  for (const batch of batches) {
    const changes = endpoints(batch);
    const merged = transform(changes, remote, true);
    remote = transform(remote, changes, false);
    const edits = residual(text.length, [merged]);
    local.push(edits);
    const next = applyRanges(text, edits);
    if (next === undefined)
      throw new Error("Invalid summary edit");
    text = next;
  }
  const length = text.length - remote.reduce((total, r) => total + r.insert.length - r.remove, 0);
  const applied = residual(length, [remote]);
  return { text, local, move: (offset, right) => moveThrough(applied, offset, right) };
}
function peerEdits(before, after, ops) {
  let at = after.version;
  const changes = [];
  while (at !== before.version) {
    const op = ops.get(at);
    if (!op || changes.length >= ops.size)
      return;
    changes.unshift(op.ranges);
    at = op.previousVersion;
  }
  let text = before.text;
  for (const ranges of changes) {
    const next = applyRanges(text, ranges);
    if (next === undefined)
      return;
    text = next;
  }
  if (text !== after.text)
    return;
  const edits = residual(before.text.length, changes);
  if (edits.length === 1 && edits[0].remove && edits[0].insert && edits[0].remove >= before.text.length - 1)
    return snapshotEdits(before.text, after.text);
  return edits;
}
function originalRanges(queue) {
  const ranges = [];
  for (const batch of queue) {
    if (batch.length !== 1 || !batch[0].insert)
      break;
    const range = { ...batch[0] };
    for (let i = ranges.length - 1;i >= 0; i--) {
      const { start, remove, insert } = queue[i][0];
      if (range.start + range.remove < start)
        continue;
      if (range.start <= start + insert.length)
        return ranges;
      range.start += remove - insert.length;
    }
    ranges.push(range);
  }
  return ranges;
}
function throughReply(before, guard, next, target, first, ops) {
  const peer = peerEdits(before, guard, ops);
  if (peer) {
    const projected = transform(endpoints(peer), endpoints([first]), false);
    if (applyRanges(target, projected) === next.text)
      return projected;
  }
  const { start, insert } = first;
  const actual = ops.get(next.version)?.ranges[0] ?? diff(guard.text, next.text);
  if (actual.insert !== insert || applyRanges(guard.text, [actual]) !== next.text)
    return;
  const end = start + insert.length;
  const left = snapshotEdits(target.slice(0, start), next.text.slice(0, actual.start));
  const right = snapshotEdits(target.slice(end), next.text.slice(actual.start + insert.length));
  return [...left, ...right.map((e) => ({ ...e, start: e.start + end }))];
}
function visibleEdits(base, queue) {
  return residual(base.length, queue).flatMap(({ start, remove, insert }) => {
    if (!remove || !insert)
      return [{ start, remove, insert }];
    return snapshotEdits(base.slice(start, start + remove), insert).map((e) => ({ ...e, start: start + e.start }));
  });
}
function rollover(base, receipt, queue, text, ops) {
  if (base.text === text)
    return { kind: "receipt" };
  const edits = visibleEdits(base.text, queue);
  if (!edits.length)
    return { kind: "receipt" };
  if (!text)
    return { kind: "append", text: "" };
  if (!edits.some((edit) => edit.remove))
    return { kind: "append", text: edits.map((edit) => edit.insert).join("") };
  if (receipt.draftID !== base.draftID || !receipt.sentBy)
    return { kind: "recover", text };
  const revised = rebaseEdits(base.text, receipt.text, [edits], peerEdits(base, receipt, ops));
  return { kind: "append", text: revised.text === receipt.text ? "" : revised.text };
}

// src/tui/summary-diff.ts
function recoveryNote(copy) {
  const notes = [];
  for (let entry = copy;entry; entry = entry.earlier)
    notes.push(`Could not confirm this earlier edit. Copy what you need: ${entry.text}`);
  return notes.join(`
`) || undefined;
}
function errorType(error) {
  if (typeof error === "object" && error !== null && "type" in error)
    return error.type;
}
function rejected(error) {
  const type = errorType(error);
  return type === "rpc.invalid_input" || type === "invalid_update";
}
function request(summary, edits, memberID, seq) {
  const target = applyRanges(summary.text, edits);
  if (target === undefined)
    throw new Error("Invalid summary edit");
  const change = { version: summary.version, diff: edits.length === 1 ? edits[0] : edits };
  if (memberID && !summary.logged) {
    change.seq = seq;
    change.expectedVersion = summary.version;
  }
  return { memberID, change, target };
}
function visitDraft(saved, key, seat, initial, render, error) {
  const local = saved.get(key);
  saved.delete(key);
  const editor = createDraft(seat, initial, render, error, local);
  let closing;
  async function close() {
    await editor.stop();
    const copy = editor.unsaved();
    if (!copy)
      return;
    const other = saved.get(key);
    if (other) {
      copy.copyOnly = true;
      let tail = copy;
      while (tail.earlier)
        tail = tail.earlier;
      tail.earlier = other;
    }
    saved.set(key, copy);
  }
  return { ...editor, stop: () => closing ??= close() };
}
function createDraft(seat, initial, render, error, recovery) {
  let summary = initial;
  let text = initial.text;
  let note;
  let submitted;
  let sent;
  let pending;
  let queue = [];
  let seq = 0;
  let committed = initial.version ? undefined : 0;
  let minimum = initial.version ? 1 : 0;
  const retired = new Set;
  let refused = false;
  let rejoined = false;
  let refresh = false;
  let busy = false;
  let saving;
  let stopped = false;
  const ops = new Map;
  const locked = () => stopped || summary.sentBy || summary.sendUncertain;
  const show = (move) => {
    if (!stopped)
      render({ summary, text, note, move });
  };
  let copy = recovery;
  if (recovery && !locked() && !initial.logged) {
    if (!recovery.copyOnly && recovery.draftID === initial.draftID && recovery.version === initial.version) {
      copy = recovery.earlier;
      if (recovery.text !== initial.text) {
        text = recovery.text;
        queue = splitBatches([inputRange(initial.text, text)]);
      }
    }
    note = recoveryNote(copy);
  }
  show();
  function review() {
    submitted = undefined;
    note = "The draft changed. Review it before sending.";
  }
  function advance(next) {
    if (next.draftID !== summary.draftID) {
      retired.clear();
      minimum = next.version ? 1 : 0;
      committed = next.version ? undefined : 0;
    } else if (next.version !== summary.version) {
      if (retired.size >= 64)
        retired.delete(retired.values().next().value);
      retired.add(summary.version);
      minimum++;
      committed = undefined;
    }
  }
  function merge(next, base = summary.text, anchored) {
    const ranges = anchored ?? (base === summary.text ? peerEdits(summary, next, ops) : undefined);
    advance(next);
    const result = rebaseEdits(base, next.text, queue, ranges);
    if (submitted)
      submitted.remaining = result.local.slice(0, submitted.remaining).filter((batch) => batch.length).length;
    queue = result.local.filter((batch) => batch.length);
    text = result.text;
    summary = next;
    show(result.move);
  }
  async function afterSend() {
    const receipt = sent && !pending?.uncertain ? sent : (await seat.snapshot()).summary;
    if (locked())
      return;
    if (!receipt)
      throw new Error("Could not find the shared draft.");
    submitted = undefined;
    if (pending?.uncertain && receipt.draftID !== summary.draftID)
      throw new Error("Could not confirm the previous draft. Copy your edits before leaving.");
    pending = undefined;
    sent = undefined;
    if (receipt.sendUncertain)
      return merge(receipt);
    let result = rollover(summary, receipt, queue, text, ops);
    if (result.kind === "receipt") {
      queue = [];
      note = recoveryNote(copy);
      return merge(receipt);
    }
    const before = text;
    const next = await seat.open();
    if (locked())
      return;
    if (text !== before)
      result = rollover(summary, receipt, queue, text, ops);
    moveToSuccessor(next, receipt, result);
  }
  function moveToSuccessor(next, receipt, result) {
    if (result.kind === "recover")
      copy = { draftID: summary.draftID, version: summary.version, text: result.text, earlier: copy, copyOnly: true };
    const late = result.kind === "append" ? result.text : "";
    const insert = next.text && late ? `
${late}` : late;
    const who = receipt.sentBy ? `Sent by ${receipt.sentBy.name}. ` : "";
    note = late ? `${who}Your edit moved to a new draft.` : recoveryNote(copy);
    advance(next);
    summary = next;
    ops.clear();
    queue = insert ? splitBatches([{ start: next.text.length, remove: 0, insert }], 32768) : [];
    text = next.text + insert;
    refresh = true;
    show(() => text.length);
  }
  function hold() {
    if (pending?.expired || summary.logged && !seat.memberID)
      return false;
    pending ??= request(summary, queue[0], seat.memberID, seq++);
    if (pending.memberID === seat.memberID)
      return true;
    note = "Seat changed. Copy your edits before reopening the room.";
    show();
    return false;
  }
  function confirms(work, first) {
    return first?.previousVersion === summary.version && first.writer.memberID === work.memberID && first.seq === work.change.seq && applyRanges(summary.text, first.ranges) === work.target;
  }
  async function confirmed(work, cause) {
    if (work.seen)
      return work.seen;
    if (!seat.catchUp || !work.memberID || work.change.expectedVersion !== summary.version)
      throw cause;
    const replay = await seat.catchUp(summary.draftID, summary.version);
    if (!("ops" in replay) || replay.draftID !== summary.draftID)
      throw cause;
    const first = replay.ops[0];
    if (!confirms(work, first))
      throw cause;
    const saved = (await seat.snapshot()).summary;
    if (!saved || saved.draftID !== summary.draftID || saved.version !== first.version || saved.text !== work.target)
      throw cause;
    if (saved.sentBy && !saved.sendUncertain) {
      sent = saved;
      work.seen = { ...saved, sentBy: undefined };
    } else
      work.seen = saved;
    return work.seen;
  }
  async function write(work) {
    const { draftID } = summary;
    const send = () => seat.update(draftID, structuredClone(work.change), work.memberID);
    if (work.seen)
      return work.seen;
    try {
      return await send();
    } catch (cause) {
      if (summary.logged || rejected(cause) || errorType(cause) === "draft_sent")
        throw cause;
      if (work.seen)
        return work.seen;
      const type = errorType(cause);
      if (type && type !== "rpc.internal" && type !== "rpc.unavailable" && type !== "offline")
        throw cause;
      work.uncertain = true;
      if (!work.memberID || seat.memberID !== work.memberID)
        return confirmed(work, cause);
      return send().catch((failure) => confirmed(work, failure));
    }
  }
  function reject(work, cause) {
    pending = undefined;
    const edits = Array.isArray(work.change.diff) ? work.change.diff : [work.change.diff];
    const [edit] = edits;
    const count = submitted?.remaining ?? queue.length;
    const corrected = count > 1 && edit.insert.length > 0 && residual(work.target.length, queue.slice(1, count)).some((range) => range.start <= edit.start && range.start + range.remove >= edit.start + edit.insert.length);
    if (corrected || summary.logged || !submitted && !queue[1] && [...edit.insert].length > 65536) {
      combine();
      if (corrected)
        return;
      refused = true;
      throw cause;
    }
    if (submitted !== undefined)
      review();
    else
      note = "The edit was rejected. Review the restored text.";
    queue.shift();
    merge(summary, work.target);
  }
  function acknowledge(work, next) {
    if (next.draftID !== summary.draftID || typeof next.version !== "string")
      throw new Error("Unexpected summary draft");
    if (work.change.seq === undefined)
      return;
    if (!("seq" in next) && work.seen && peerEdits(work.seen, next, ops))
      return;
    if (!("seq" in next) || next.seq !== work.change.seq || !("memberID" in next) || next.memberID !== work.memberID)
      throw new Error("Unexpected summary reply");
    if (!("committedVersion" in next) || next.committedVersion === undefined)
      throw new Error("Missing summary commit");
    return next.committedVersion;
  }
  function validCommit(work, next, count) {
    if (count === undefined)
      return true;
    if (retired.has(next.version))
      return false;
    if (count === null)
      return next.version !== summary.version;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 4294967295)
      return false;
    if (work.change.expectedVersion === work.change.version && next.text !== work.target)
      return false;
    const prior = count - Number(next.version !== summary.version);
    return committed === undefined ? prior >= minimum : prior === committed;
  }
  async function catchUp(next) {
    if (!seat.catchUp || summary.logged || peerEdits(summary, next, ops))
      return;
    const replay = await seat.catchUp(summary.draftID, summary.version);
    if ("ops" in replay && replay.draftID === summary.draftID)
      for (const op of replay.ops)
        ops.set(op.version, op);
  }
  function originalGaps(work, next) {
    if (work.retry) {
      if (submitted)
        review();
      pending = {
        memberID: seat.memberID,
        target: work.target,
        change: { ...work.change, seq: seq++, expectedVersion: next.version },
        retry: { ...work.retry, guard: next }
      };
      committed = undefined;
      return true;
    }
    const ranges = peerEdits(summary, next, ops);
    const edits = residual(summary.text.length, queue);
    if (!edits.length)
      return false;
    if (ranges && !edits.some(({ start, remove, insert }) => {
      const gap = start + remove;
      return insert && ranges.some((r) => r.start < gap && gap < r.start + r.remove);
    }))
      return false;
    if (submitted !== undefined)
      review();
    const size = edits.reduce((total, edit) => total + [...edit.insert].length, 0);
    if (size <= 65536)
      queue = [edits];
    pending = request(summary, queue[0], seat.memberID, seq++);
    if (queue.length > 1)
      pending.retry = { guard: next, original: originalRanges(queue) };
    pending.change.expectedVersion = next.version;
    committed = undefined;
    return true;
  }
  function mergeReply(work, next, first) {
    const batch = work.retry;
    const ranges = first && batch?.original.length ? throughReply(summary, batch.guard, next, work.target, first, ops) : undefined;
    merge(next, work.target, ranges);
    if (!batch?.original[1] || sent || !queue.length || submitted?.remaining === 0)
      return;
    pending = request(summary, queue[0], seat.memberID, seq++);
    pending.change.version = work.change.version;
    pending.change.diff = batch.original[1];
    pending.retry = { guard: next, original: batch.original.slice(1) };
  }
  async function accept(work, next) {
    const count = acknowledge(work, next);
    if (!validCommit(work, next, count))
      throw new Error("Unexpected summary commit");
    if (count === null)
      await catchUp(next);
    if (locked())
      return;
    if (count === null && originalGaps(work, next))
      return;
    pending = undefined;
    rejoined = false;
    if (summary.logged || work.uncertain)
      note = undefined;
    if (submitted !== undefined && (count === null || next.text !== work.target))
      review();
    if (count === null)
      merge(next);
    else {
      if (submitted)
        submitted.remaining--;
      mergeReply(work, next, queue.shift()?.[0]);
    }
    if (typeof count === "number") {
      committed = count;
      minimum = count;
    }
  }
  function combine(limit = Infinity) {
    const count = submitted?.remaining ?? queue.length;
    const edits = residual(summary.text.length, queue.slice(0, count));
    if (edits.reduce((size, edit) => size + edit.insert.length, 0) > limit)
      return;
    queue.splice(0, count, ...edits.length ? [edits] : []);
    if (submitted)
      submitted.remaining = edits.length ? 1 : 0;
    refused = false;
  }
  async function rebaseRefusal(cause) {
    const latest = (await seat.snapshot()).summary;
    if (!latest || latest.draftID !== summary.draftID || latest.sentBy || latest.sendUncertain)
      throw cause;
    if (latest.version === summary.version || latest.logged)
      throw cause;
    await catchUp(latest);
    if (!peerEdits(summary, latest, ops))
      throw cause;
    pending = undefined;
    if (submitted)
      review();
    merge(latest);
    return true;
  }
  async function saveEdit() {
    if (!hold() || !pending)
      return false;
    const work = pending;
    try {
      const next = await write(work);
      if (!locked())
        await accept(work, next);
    } catch (cause) {
      if (locked())
        return false;
      if (errorType(cause) === "stale_base" && !summary.logged)
        return rebaseRefusal(cause);
      if (errorType(cause) === "not_member" && !work.uncertain && !rejoined && !summary.logged) {
        rejoined = true;
        await seat.snapshot();
        if (seat.memberID === work.memberID)
          throw cause;
        pending = undefined;
        refresh = true;
        return true;
      }
      if (!rejected(cause))
        throw cause;
      reject(work, cause);
    }
    return true;
  }
  async function read() {
    refresh = false;
    const latest = (await seat.snapshot()).summary;
    if (locked() || !latest || sent)
      return;
    if (latest.sentBy || latest.draftID !== summary.draftID) {
      sent = latest;
      return;
    }
    if (queue.length && !latest.sendUncertain && submitted?.remaining !== 0)
      return;
    if (submitted !== undefined && (latest.logged || latest.text !== submitted.text))
      review();
    merge(latest);
  }
  async function send() {
    const result = await seat.send(summary.draftID, summary.version).catch((cause) => {
      if (errorType(cause) !== "empty_draft" || !queue.length)
        throw cause;
      submitted = undefined;
      error(cause);
    });
    if (!result)
      return;
    if (locked())
      return;
    if (result.sentBy)
      sent = result;
    else {
      review();
      merge(result);
    }
  }
  async function step() {
    if (sent && !pending)
      await afterSend();
    else if (queue.length && submitted?.remaining !== 0) {
      if (!pending && queue.length > 1)
        combine(65536);
      if (queue.length && submitted?.remaining !== 0)
        return saveEdit();
    } else if (refresh)
      await read();
    else if (submitted !== undefined)
      await send();
    else
      return false;
    return true;
  }
  async function save() {
    busy = true;
    try {
      while (!locked() && (sent || queue.length || refresh || submitted !== undefined)) {
        try {
          if (!await step())
            break;
        } catch (cause) {
          if (errorType(cause) !== "draft_sent")
            throw cause;
          await afterSend();
        }
      }
    } catch (cause) {
      submitted = undefined;
      if (pending) {
        pending.uncertain = true;
        pending.expired = !summary.logged && errorType(cause) === "request_expired";
        note = summary.logged ? "Save unconfirmed. Ctrl+R to retry." : "Save unconfirmed. Reopen Summary to retry.";
        if (pending.expired)
          note = "Save unconfirmed. Retry expired. Copy your edits before leaving.";
        show();
      }
      if (!stopped)
        error(cause);
    } finally {
      busy = false;
    }
  }
  function flush(retry = false) {
    if (!refused && (!pending || retry || !summary.logged) && !busy && !locked())
      saving = save();
  }
  const resync = () => {
    refresh = true;
    flush();
  };
  return {
    change(next, caret, selection) {
      if (locked() || text === next && !selection?.remove)
        return;
      const edit = inputRange(text, next, caret, selection);
      if (!edit.insert && !edit.remove)
        return;
      queue.push([edit]);
      text = next;
      if (refused)
        combine();
      show();
      flush();
    },
    retryOrRefresh() {
      refresh = true;
      flush(true);
    },
    send() {
      if (pending?.expired)
        return show();
      if (summary.logged || refused || submitted !== undefined || locked() || sent)
        return;
      submitted = { text, remaining: queue.length };
      resync();
    },
    receive(next, op) {
      if (next.draftID !== summary.draftID)
        return;
      if (next.sentBy)
        sent = next;
      if (op && op.version === next.version) {
        if (ops.size >= 64)
          ops.clear();
        ops.set(op.version, op);
        if (pending && pending.change.seq !== undefined && op.writer.memberID === pending.memberID && op.seq === pending.change.seq && op.previousVersion === pending.change.expectedVersion && (op.previousVersion !== summary.version || next.text === pending.target))
          pending.seen = next;
      }
      resync();
    },
    apply(next) {
      if (stopped || next.draftID !== summary.draftID)
        return;
      if (next.sendUncertain) {
        submitted = undefined;
        sent = undefined;
        pending = undefined;
        note = undefined;
        return merge(next);
      }
      if (next.sentBy)
        sent = next;
      else if (!locked() && !busy && !queue.length && next.version === summary.version)
        merge(next);
      resync();
    },
    resync,
    unsaved() {
      if (summary.logged || !pending?.uncertain)
        return copy;
      return { draftID: summary.draftID, version: summary.version, text, earlier: copy };
    },
    async stop() {
      await saving;
      stopped = true;
    }
  };
}

// src/desktop/summary.js
init_dom();
init_room();
async function summarize({ server, id, location }, option, messages) {
  const { client } = server;
  const config = await client.config.get({ location });
  const small = config.map((entry) => entry.info?.agents?.title?.model).filter(Boolean).at(-1);
  const model = pickModel(option, typeof small === "object" ? { providerID: small.providerID, id: small.model, variant: small.variant } : parseModel(small), server.data.session.get(id)?.model);
  const { id: sessionID } = await client.session.create({
    location: { directory: location.directory },
    title: "Room summary (temporary)",
    model,
    permissions: [{ action: "*", resource: "*", effect: "deny" }]
  });
  try {
    const text = summaryPrompt(messages.map(({ from, text }) => ({ name: from.name, text })));
    await client.session.prompt({ sessionID, text });
    await client.experimental.session.wait({ sessionID });
    const { data } = await client.message.list({ sessionID, type: "assistant", order: "desc", limit: 1 });
    const result = data[0]?.content.filter((part) => part.type === "text").map((part) => part.text).join("").trim();
    if (!result)
      throw new Error("The model sent back no summary.");
    return result;
  } finally {
    await client.session.remove({ sessionID }).catch(() => {});
  }
}
function summaryRoom(session, option, servers = new WeakMap) {
  const saved = servers.get(session.server) ?? new Map;
  servers.set(session.server, saved);
  const { id: room, location } = session;
  const key = JSON.stringify([session.key, room, location]);
  const method = Together.methods.say;
  const client = session.server.client.rpc({
    ...Together,
    methods: { ...Together.methods, open: method, catchUp: method, update: method, send: method },
    events: { ...Together.events, summary: Together.events.chat }
  });
  const heading = el("b", "", "Opening summary…");
  const note = el("p");
  note.role = "status";
  const input = el("textarea");
  input.ariaLabel = "Room summary";
  input.style.maxHeight = "none";
  const send = el("button", "send", "Send");
  const hint = el("div", "hint");
  const help = el("p", "", "Type together or let a separate model summarize the room chat.");
  const write = el("button", "more", "Summarize chat · Enter");
  let seat, draft, editor, opening, selection, sending, visibleText;
  const locked = (value = draft) => !!(value?.sentBy || value?.sendUncertain);
  const call = (name, data) => client[name]({ ...seat, ...data }, { location });
  function draw() {
    const sender = draft?.sentBy;
    const fixed = locked();
    if (draft)
      heading.textContent = draft.sendUncertain ? "Earlier Send unconfirmed. Check the session. Read only." : sender ? `Sent by ${sender.name}` : `Editing · ${draft.editors.map((m) => m.name).join(", ")}`;
    note.hidden = !note.textContent;
    input.readOnly = !draft || fixed || !!sending;
    send.hidden = !input.value || fixed || !!draft?.logged;
    send.disabled = input.readOnly || !!draft?.logged || !input.value.trim();
    help.hidden = write.hidden = !draft || fixed || !!input.value;
    hint.textContent = fixed ? "" : `${draft?.logged ? "Edit log · Send off · " : input.value ? "Enter sends · " : ""}Shift+Enter new line · Esc leaves`;
  }
  const owner = {
    get memberID() {
      return seat?.memberID;
    },
    open: () => call("open"),
    catchUp: client.catchUp && ((draftID, version) => call("catchUp", { draftID, version })),
    snapshot: () => call("snapshot"),
    update(draftID, change, memberID) {
      if (memberID !== seat?.memberID)
        throw new Error("Your seat changed.");
      return call("update", { draftID, ...change });
    },
    send: (draftID, expectedVersion) => call("send", { draftID, expectedVersion })
  };
  function display({ summary, text, note: message, move }) {
    draft = summary;
    visibleText = text;
    if (input.value !== text) {
      const { selectionStart: start, selectionEnd: end, selectionDirection } = input;
      input.value = text;
      if (move)
        input.setSelectionRange(move(start, start !== end), move(end), selectionDirection);
    }
    if (message || locked())
      sending = false;
    note.textContent = message ?? "";
    draw();
  }
  function report(cause) {
    sending = false;
    if (cause?.type === "request_expired")
      return draw();
    note.textContent = "Could not sync the summary. Select Summary to retry.";
    draw();
  }
  let ready = Promise.resolve();
  function flush() {
    draw();
    if (!seat)
      return;
    if (!opening)
      return editor?.resync();
    opening = false;
    const ownerID = seat.memberID;
    ready = ready.then(async () => {
      const next = await call("open");
      if (ownerID !== seat?.memberID)
        return;
      if (editor && !locked()) {
        if (next.draftID === draft.draftID)
          editor.apply(next);
        else
          editor.resync();
        return;
      }
      await editor?.stop();
      editor = visitDraft(saved, key, owner, next, display, report);
      editor.resync();
    }).catch(report);
  }
  write.onclick = async () => {
    const { draftID, version } = draft;
    note.textContent = "";
    write.disabled = true;
    write.textContent = "Writing a summary…";
    try {
      const { messages } = await call("snapshot");
      if (!messages.length) {
        note.textContent = "No room chat to summarize yet.";
        return;
      }
      const insert = await summarize(session, option, messages);
      if (seat && !locked() && draft.draftID === draftID && !input.value) {
        await call("update", { draftID, version, expectedVersion: version, diff: { start: 0, remove: 0, insert } });
        flush();
      }
    } catch {
      note.textContent = "Couldn't write a summary, so nothing was sent.";
    } finally {
      draw();
      write.disabled = false;
      write.textContent = "Summarize chat · Enter";
    }
  };
  input.onbeforeinput = (event) => {
    if (event.inputType === "insertFromPaste" && event.data && [...event.data].length > 65536) {
      event.preventDefault();
      note.textContent = "Paste up to 65,536 characters at a time.";
      return draw();
    }
    const { selectionStart, selectionEnd } = input;
    selection = { start: selectionStart, remove: selectionEnd - selectionStart };
  };
  input.oninput = () => {
    const range = selection;
    selection = undefined;
    if (range && input.value.length - visibleText.length + range.remove > 65536 && [...input.value.slice(range.start, input.selectionStart)].length > 65536) {
      input.value = visibleText;
      input.setSelectionRange(range.start, range.start + range.remove);
      note.textContent = "Paste up to 65,536 characters at a time.";
      return draw();
    }
    editor?.change(input.value, input.selectionStart, range);
  };
  send.onclick = () => {
    if (!editor || draft.logged || locked())
      return;
    sending = true;
    draw();
    editor.send();
  };
  input.onkeydown = (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || input.readOnly)
      return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat)
      return;
    if (input.value)
      send.click();
    else
      write.click();
  };
  const off = client.events.on("summary", ({ data }) => {
    if (data.room !== room || data.summary.draftID !== draft?.draftID || locked())
      return;
    editor?.receive(data.summary, data.op);
  });
  return {
    rpc: {
      ...client,
      async join(...args) {
        const joined = await client.join(...args);
        seat = { room, memberID: joined.memberID, secret: joined.secret };
        if (draft && !locked())
          opening = true;
        if (opening)
          flush();
        return joined;
      },
      snapshot(...args) {
        flush();
        return client.snapshot(...args);
      }
    },
    visible: () => input.parentElement?.hidden === false,
    visit(page) {
      if (!input.parentElement || input.parentElement === page) {
        opening = !draft || !!draft.sentBy;
        note.textContent = "";
        if (draft?.logged && !locked())
          editor?.retryOrRefresh();
      }
      page.style.cssText = "padding:16px;gap:12px;overflow:auto;overflow-wrap:anywhere";
      page.replaceChildren(heading, note, help, write, input, hint, send);
      flush();
      if (!document.activeElement?.matches(":focus-visible"))
        input.focus();
    },
    async stop() {
      off();
      await ready;
      await editor?.stop();
      seat = undefined;
    }
  };
}

// src/summary-ot.ts
var import_node_crypto2 = require("node:crypto");
function shape(fields, valid) {
  return (v) => {
    if (!v || typeof v !== "object" || Array.isArray(v))
      return false;
    if (Object.keys(v).some((k) => !Object.hasOwn(fields, k)))
      return false;
    for (const key in fields)
      if (!fields[key](Reflect.get(v, key)))
        return false;
    return !valid || valid(v);
  };
}
function either(...checks) {
  return (v) => checks.some((check) => check(v));
}
function one(...values) {
  return (v) => values.some((x) => v === x);
}
function list(check) {
  return (v) => Array.isArray(v) && Array.from(v).every(check);
}
var optional = (check) => either(one(undefined), check);
var nullable = (check) => either(one(null), check);
var unicode = (v) => typeof v === "string" && v.isWellFormed();
var id = (v) => unicode(v) && v.length > 0;
var nat = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
var count = (v) => nat(v) && v <= 4294967295;
var label = (v) => id(v) && [...v].length <= 128;
var hex = (v) => id(v) && /^#[0-9a-f]{6}$/i.test(v);
var colour = shape({ dark: hex, light: hex });
var member = shape({ memberID: id, name: id, initial: id, icon: id, colour });
var members = list(member);
var message = shape({ id, at: nat, from: member, text: unicode, reportTitle: optional(id) });
var content = { draftID: id, version: unicode, text: unicode, update: id };
var draft = { ...content, editors: members, sentBy: optional(member) };
var summary = shape(draft);
var range = shape({ start: nat, remove: nat, insert: unicode });
function ranges(v) {
  if (!list(range)(v))
    return false;
  let end = 0;
  let size = 0;
  for (const { start, remove, insert } of v) {
    if (start < end)
      return false;
    end = start + remove;
    size += [...insert].length;
    if (!nat(end) || size > 65536)
      return false;
  }
  return true;
}
var legacy = { seq: optional(nat), requestID: optional(label) };
var op = shape({ writer: member, ...legacy, previousVersion: unicode, version: id, ranges }, (v) => v.requestID === undefined || v.seq !== undefined);
var status = one("frozen", "attempted", "delivered", "delivery_unknown");
var position = { streamID: id, offset: nat, order: nat };
var cursor = shape({ ...position, draftID: nullable(id), version: nullable(unicode), count, sendStatus: nullable(status) }, (v) => v.order <= v.offset && (v.draftID === null ? v.version === null && !v.count && !v.sendStatus : v.version !== null));
var committedVersion = nullable(count);
var result = either(shape({ committedVersion }), one("invalid_update", "empty_draft", "stale_base", "fenced"));
var v2 = one("v2");
var ack = { ...draft, memberID: id, seq: nat, replayed: one(true, false), committedVersion };
var delta = shape({ version: id, update: id, request: optional(id) });
var decision = one("edit", "noop", "reject", "condition", "fence", "freeze");
function canonical(v, seat) {
  return v.seq !== null && v.requestID === JSON.stringify(["v2", v.draftID, seat, v.seq]);
}
var action = { method: one("update", "send"), kind: decision, fingerprint: id, result };
var delivery = { sendID: nullable(id), sendStatus: optional(status) };
var state = { draftID: id, version: unicode, count };
var decisionFields = { ...action, ...delivery, ...state };
function matches({ kind, result: value, count, method, sendID, sendStatus, draftID }) {
  if (kind !== "freeze" && (sendID !== null || sendStatus !== undefined))
    return false;
  if (kind === "freeze" && (method !== "send" || sendID !== `msg_${draftID}`))
    return false;
  if ((kind === "edit" || kind === "noop") && method !== "update")
    return false;
  if (kind === "fence")
    return value === "fenced";
  if (kind === "reject")
    return method === "send" ? value === "empty_draft" : value === "invalid_update" || value === "stale_base";
  return typeof value === "object" && value.committedVersion === (kind === "condition" ? null : count);
}
function methods(expected) {
  const room = one(expected);
  const live = { room, lifetime: id, order: nat };
  const read = { room, protocol: v2, lifetime: id, members, summary: nullable(summary), cursor, floor: cursor };
  const snapshot = { ...read, messages: list(message) };
  const botGrant = shape({ room, memberID: id, botKey: id });
  function consistent({ cursor, floor, summary }) {
    if (floor.streamID !== cursor.streamID || floor.offset > cursor.offset || floor.order > cursor.order)
      return false;
    return summary ? summary.draftID === cursor.draftID && summary.version === cursor.version : cursor.draftID === null;
  }
  const proof = { ...position, room, protocol: v2, ...decisionFields };
  const key = { seq: nat, requestID: id };
  const evidence = { ...proof, ...key, seat: id };
  const prior = { previousDraftID: nullable(id), previousVersion: nullable(unicode) };
  const input = { base: nullable(unicode), condition: nullable(unicode), fingerprint: nullable(id) };
  const author = { lifetime: id, seat: id, writer: member, protocol: one("v1", "v2") };
  const change = { seq: nullable(nat), requestID: nullable(id), delta: nullable(delta), ranges };
  const fields = { ...position, room, ...state, ...delivery, ...author, ...prior, ...input, ...change };
  const recordFields = {
    ...fields,
    method: one("open", "update", "send", "resolve"),
    kind: either(decision, one("create", "attempt", "close")),
    result: either(result, one(null, "delivered", "delivery_unknown"))
  };
  function valid(v) {
    const { kind, method, seq, requestID, fingerprint, base, delta, version } = v;
    if (!v.offset || v.order > v.offset)
      return false;
    if (kind !== "fence" && v.writer.memberID !== v.seat)
      return false;
    if (kind !== "edit" && (delta || v.ranges.length))
      return false;
    if (kind === "create") {
      if (seq !== null || requestID || v.result || fingerprint || base !== null || v.condition !== null)
        return false;
      return method === "open" && !v.sendID && !v.sendStatus && !version && !v.count;
    }
    if (!fingerprint || v.previousVersion === null || v.previousDraftID !== null)
      return false;
    if (v.protocol === "v2") {
      if (!canonical(v, v.seat))
        return false;
    } else if (method !== "update" || requestID && (!label(requestID) || seq === null))
      return false;
    if (kind === "edit") {
      if (delta?.version !== version || version === v.previousVersion || !v.count)
        return false;
    } else if (v.previousVersion !== version)
      return false;
    if (kind === "fence" !== (method === "resolve") || method === "open")
      return false;
    if (method !== "resolve" && method === "send" !== (base === null))
      return false;
    if ((kind === "attempt" || kind === "close") && v.sendID !== `msg_${v.draftID}`)
      return false;
    if (kind === "attempt")
      return method === "send" && v.result === null;
    if (kind === "close")
      return method === "send" && (v.result === "delivered" || v.result === "delivery_unknown");
    return result(v.result) && matches({ ...v, kind, method: base === null ? "send" : "update", fingerprint, result: v.result });
  }
  const original = shape(recordFields, valid);
  const record = shape({ ...recordFields, freeze: optional(original) }, (v) => valid(v) && (!v.freeze || v.kind === "close" && v.freeze.kind === "freeze" && v.freeze.sendID === v.sendID));
  const known = shape(evidence, (v) => canonical(v, v.seat) && matches(v));
  const full = (v) => original(v) && v.protocol === "v2" && decision(v.kind);
  const found = either(shape({ status: one("record"), proof: full }), shape({ status: one("historical"), proof: either(known, full) }));
  function mutation(method) {
    const reply = shape({ ...ack, ...proof, ...key }, (v) => v.method === method && canonical(v, v.memberID) && matches(v) && v.committedVersion === (typeof v.result === "object" ? v.result.committedVersion : null));
    return either(reply, shape({ historical: full }, ({ historical: v }) => v.method === method || v.kind === "fence" && v.base === null === (method === "send")));
  }
  const reason = one("expired", "future", "foreign_stream", "mismatch", "empty");
  const replay = shape({ ...read, kind: one("replay"), records: list(record) }, (v) => consistent(v) && v.records.every((r) => r.streamID === v.cursor.streamID));
  return {
    join: shape({ ...snapshot, memberID: id, secret: id }, (v) => consistent(v)),
    snapshot: shape({ ...snapshot, botGrant: optional(botGrant) }, (v) => consistent(v) && (!v.botGrant || v.members.some((m) => m.memberID === v.botGrant?.memberID))),
    open: shape({ ...read, summary, nextSeq: nullable(nat) }, (v) => consistent(v)),
    catchUp: either(replay, shape({ ...read, kind: one("snapshot"), reason }, (v) => consistent(v))),
    presence: shape({ ...live, members }),
    chat: shape({ room, message }),
    summary: shape({ ...live, summary, op: optional(op) }, (v) => !v.op || v.op.version === v.summary.version),
    record,
    update: either(mutation("update"), shape({ ...ack, requestID: optional(label) })),
    send: mutation("send"),
    outcome: either(found, shape({ status: one("unknown") })),
    resolve: either(found, shape({ status: one("unknown"), admission: one("impossible"), barrier: shape(position) }))
  };
}
function decodeSummary(method, room, value) {
  if (!label(room))
    return;
  const checks = methods(room);
  if (Object.hasOwn(checks, method) && checks[method](value))
    return structuredClone(value);
}
function prepare({ room, memberID }, at, seq, diff) {
  if (!cursor(at) || !at.draftID || at.version === null || at.sendStatus || !nat(seq))
    throw new Error("Invalid summary request");
  const { draftID, version } = at;
  const protocol = "v2";
  const requestID = JSON.stringify([protocol, draftID, memberID, seq]);
  const key = { protocol, room, draftID, memberID, seq, requestID, expectedVersion: version };
  const changes = diff === undefined ? [] : Array.isArray(diff) ? diff : [diff];
  if (!ranges(changes) || diff !== undefined && !changes.length)
    throw new Error("Invalid summary ranges");
  const request = diff === undefined ? Object.freeze({ ...key, method: "send" }) : Object.freeze({
    ...key,
    method: "update",
    version,
    diff: Object.freeze(changes.map((range) => Object.freeze({ ...range })))
  });
  const base = request.method === "update" ? version : null;
  const edits = changes.map(({ start, remove, insert }) => [start, remove, insert]);
  const tuple = [protocol, room, request.method, draftID, memberID, seq, base, version, edits];
  const fingerprint = import_node_crypto2.createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
  return { request, cursor: Object.freeze({ ...at }), fingerprint };
}
function belongs({ request, cursor, fingerprint }, proof) {
  const seat = "seat" in proof ? proof.seat : proof.memberID;
  if ("base" in proof) {
    const base = request.method === "update" ? request.version : null;
    if (proof.base !== base || proof.condition !== request.expectedVersion)
      return false;
  }
  return proof.streamID === cursor.streamID && proof.draftID === request.draftID && seat === request.memberID && proof.seq === request.seq && proof.requestID === request.requestID && proof.fingerprint === fingerprint && (proof.method === request.method || proof.kind === "fence" && proof.method === "resolve");
}
function summarySeat({ room, memberID, secret }) {
  if (!label(room) || !id(memberID) || !id(secret))
    throw new Error("Invalid summary credentials");
  return { room, memberID, secret, protocol: "v2" };
}
function bindSummary(credentials, call) {
  const seat = summarySeat(credentials);
  const { room, secret } = seat;
  async function submit(pending) {
    const { method, ...input } = structuredClone(pending.request);
    const value = decodeSummary(method, room, await call(method, { ...input, secret }));
    if (!value)
      return;
    if ("historical" in value)
      return belongs(pending, value.historical) ? value : undefined;
    if ("protocol" in value && belongs(pending, value))
      return value;
  }
  return {
    dispatch(at, seq, diff) {
      const pending = prepare(seat, at, seq, diff);
      return Object.freeze({ ...pending, reply: submit(pending) });
    },
    async outcome(pending) {
      if (pending.request.room !== room)
        return;
      const value = decodeSummary("outcome", room, await call("outcome", { ...seat, key: pending.request.requestID }));
      if (value && (value.status === "unknown" || belongs(pending, value.proof)))
        return value;
    },
    async resolve(pending) {
      if (pending.request.room !== room)
        return;
      const request = structuredClone(pending.request);
      const value = decodeSummary("resolve", room, await call("resolve", { ...seat, request }));
      if (!value)
        return;
      if (value.status !== "unknown")
        return belongs(pending, value.proof) ? value : undefined;
      const { streamID, offset, order } = pending.cursor;
      const barrier = value.barrier;
      if (barrier.streamID === streamID && barrier.offset >= offset && barrier.order >= order && barrier.order <= barrier.offset)
        return value;
    }
  };
}
function schedule(ms, run) {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}
function afterRecord({ streamID, offset, order, draftID, version, count, kind, result }) {
  let sendStatus = null;
  if (kind === "freeze")
    sendStatus = "frozen";
  if (kind === "attempt")
    sendStatus = "attempted";
  if (kind === "close" && (result === "delivered" || result === "delivery_unknown"))
    sendStatus = result;
  return { streamID, offset, order, draftID, version, count, sendStatus };
}
function sameCursor(a, b) {
  return a.streamID === b.streamID && a.offset === b.offset && a.order === b.order && a.draftID === b.draftID && a.version === b.version && a.count === b.count && a.sendStatus === b.sendStatus;
}
function closed(at) {
  return at.sendStatus === "delivered" || at.sendStatus === "delivery_unknown";
}
function follows(at, r) {
  if (r.offset !== at.offset + 1 || r.previousVersion !== at.version)
    return false;
  const edits = r.kind === "edit" ? 1 : 0;
  if (r.order !== at.order + edits)
    return false;
  if (r.kind === "create")
    return (!at.draftID || closed(at)) && r.previousDraftID === at.draftID && r.draftID !== at.draftID;
  if (r.draftID !== at.draftID || r.count !== at.count + edits)
    return false;
  if (r.kind === "attempt")
    return at.sendStatus === "frozen";
  if (r.kind === "close")
    return at.sendStatus === "attempted";
  return at.sendStatus === null;
}
function transformSummary(text, peer, local) {
  if (!unicode(text) || !ranges(peer) || applyRanges(text, peer) === undefined)
    return;
  let remote = peer.filter((edit) => edit.remove || edit.insert).map((edit) => ({ ...edit }));
  const batches = [];
  for (const batch of local) {
    if (!ranges(batch))
      return;
    const next = applyRanges(text, batch);
    if (next === undefined)
      return;
    batches.push(transform(batch, remote, true));
    remote = transform(remote, batch, false);
    text = next;
  }
  return { peer: remote, local: batches };
}
function catchesUp(current, next) {
  let at = current.cursor;
  if (next.kind === "snapshot") {
    if (!next.members.length)
      return next.reason === "empty";
    return next.reason === (at.offset < next.floor.offset ? "expired" : "mismatch");
  }
  if (at.offset < next.floor.offset || !next.members.length)
    return false;
  let text = current.summary?.text ?? "";
  for (const record of next.records) {
    if (!follows(at, record))
      return false;
    at = afterRecord(record);
    if (record.kind === "create")
      text = "";
    if (record.kind !== "edit")
      continue;
    const result = applyRanges(text, record.ranges);
    if (result === undefined)
      return false;
    text = result;
  }
  return sameCursor(at, next.cursor) && text === next.summary?.text;
}
function advances(current, next) {
  const a = current.cursor;
  const b = next.cursor;
  if (a.streamID !== b.streamID || b.offset < a.offset || b.order < a.order)
    return false;
  const edits = b.order - a.order;
  if (edits > b.offset - a.offset || next.floor.offset < current.floor.offset)
    return false;
  if (next.floor.offset === current.floor.offset && !sameCursor(current.floor, next.floor))
    return false;
  if (next.floor.offset === a.offset && !sameCursor(a, next.floor))
    return false;
  if (a.offset === b.offset && !sameCursor(a, b))
    return false;
  if (a.draftID === b.draftID) {
    if (b.count !== a.count + edits || a.version === b.version !== (edits === 0))
      return false;
    if (!edits && current.summary?.text !== next.summary?.text)
      return false;
  }
  return !("kind" in next) || catchesUp(current, next);
}
function verifiedCounts() {
  const drafts = new Map;
  return (points) => {
    const batch = new Map;
    for (const { draftID, version, order, count } of points) {
      if (draftID === null || version === null)
        continue;
      if (count === 0 !== (version === ""))
        return false;
      const known = drafts.get(draftID);
      let added = batch.get(draftID);
      if (!added) {
        added = { orderMinusCount: known?.orderMinusCount ?? order - count, counts: new Map, versions: new Map };
        batch.set(draftID, added);
      }
      if (added.orderMinusCount !== order - count)
        return false;
      const priorCount = known?.counts.get(version) ?? added.counts.get(version);
      const priorVersion = known?.versions.get(count) ?? added.versions.get(count);
      if (priorCount !== undefined && priorCount !== count)
        return false;
      if (priorVersion !== undefined && priorVersion !== version)
        return false;
      added.counts.set(version, count);
      added.versions.set(count, version);
    }
    for (const [id, added] of batch) {
      const known = drafts.get(id);
      if (!known) {
        drafts.set(id, added);
        continue;
      }
      for (const [version, count] of added.counts) {
        known.counts.set(version, count);
        known.versions.set(count, version);
      }
    }
    return true;
  };
}
function followSummary(credentials, transport) {
  const seat = summarySeat(credentials);
  const { room, protocol } = seat;
  const remember = verifiedCounts();
  const listeners = new Set;
  const hints = new Map;
  let current;
  let phase = "reading";
  let generation = 0;
  let readID = 0;
  let backoff = 250;
  let cancel;
  let unsubscribe;
  let nextSeq = 0;
  let waiting;
  let gap = false;
  let visible;
  let local = [];
  let outcome;
  function writable() {
    if (waiting || !nat(nextSeq) || phase !== "idle" || !current?.summary || current.cursor.sendStatus || current.summary.sentBy)
      return;
    if (current.members.some((m) => m.memberID === seat.memberID))
      return { ...current.cursor };
  }
  function type(diff) {
    const batch = Array.isArray(diff) ? diff : [diff];
    if (phase === "disposed" || visible === undefined || !ranges(batch) || !batch.length)
      return false;
    const next = applyRanges(visible, batch);
    if (next === undefined)
      return false;
    visible = next;
    local.push(structuredClone(batch));
    for (const listener of listeners)
      listener();
    return true;
  }
  function update(diff) {
    const at = writable();
    if (!at || !current?.summary)
      return false;
    const base = current.summary.text;
    const edits = residual(base.length, local);
    const changes = diff === undefined ? edits : Array.isArray(diff) ? diff : [diff];
    if (!changes.length)
      return false;
    if (diff !== undefined) {
      if (!ranges(changes) || applyRanges(base, changes) === undefined)
        return false;
      if (edits.length && (edits.length !== changes.length || edits.some(({ start, remove, insert }, i) => start !== changes[i].start || remove !== changes[i].remove || insert !== changes[i].insert)))
        return false;
    }
    const batches = diff === undefined ? splitBatches(edits) : [structuredClone(changes)];
    const client = bindSummary(seat, async (method, input) => {
      const value = await transport.call(method, input).catch((error) => error);
      if (waiting === work && value && typeof value === "object" && "type" in value && value.type === "not_member")
        dispose();
      return value;
    });
    const pending = client.dispatch(at, nextSeq++, batches[0]);
    if (!edits.length) {
      local = batches;
      visible = applyRanges(base, batches[0]);
    }
    const work = { pending, covered: local.length, tail: batches.slice(1) };
    waiting = work;
    outcome = "pending";
    let delay = 250;
    let alarm;
    function after(ms, run) {
      work.cancel?.();
      function fire() {
        if (waiting === work && alarm === fire && !work.result)
          run();
      }
      alarm = fire;
      work.cancel = (transport.schedule ?? schedule)(ms, fire);
      return fire;
    }
    async function resolve() {
      const retry = after(1e4, () => {
        after(delay, resolve);
        delay = Math.min(delay * 2, 5000);
      });
      const result = await client.resolve(pending).catch(() => {
        return;
      });
      if (waiting !== work || alarm !== retry)
        return;
      if (!result || result.status !== "unknown" && !verify(pending, result))
        return retry();
      work.cancel?.();
      work.result = result;
      if (result.status !== "unknown")
        outcome = result.proof.kind;
      rebase();
      for (const listener of listeners)
        listener();
    }
    const check = after(1e4, resolve);
    pending.reply.then(check, check);
    for (const listener of listeners)
      listener();
    return true;
  }
  function replay(work, records, head) {
    const { pending, result } = work;
    const matches = records.filter((r) => r.protocol === "v2" && r.requestID === pending.request.requestID);
    const [own] = matches;
    const known = result?.status === "unknown" ? undefined : result?.proof;
    if (own) {
      if (known && (own.offset !== known.offset || own.kind !== known.kind || own.version !== known.version || typeof own.result === "string" && own.result !== known.result))
        return false;
      if (matches.length !== 1 || !compatible(pending, own))
        return false;
      return own.kind;
    }
    if (known)
      return known.offset <= head.offset ? false : undefined;
    if (result?.status === "unknown") {
      const { offset, order } = result.barrier;
      if (head.offset < offset)
        return;
      const through = records.find((r) => r.offset === offset) ?? current?.cursor;
      return through?.order === order ? "excluded" : false;
    }
    if (head.order > pending.cursor.order || head.sendStatus || head.draftID !== pending.cursor.draftID)
      return "excluded";
  }
  function arm(ms, run) {
    const attempt = ++readID;
    cancel?.();
    cancel = (transport.schedule ?? schedule)(ms, () => {
      if (attempt === readID)
        run();
    });
    return attempt;
  }
  const open = () => void read("open");
  const catchUp = () => void read(current ? "catchUp" : "open");
  function rebase() {
    if (phase === "idle")
      catchUp();
    else if (phase === "reading")
      phase = "followUp";
  }
  function retry(method) {
    arm(backoff, () => void read(method));
    backoff = Math.min(backoff * 2, 5000);
  }
  function verify(pending, outcome) {
    if (phase === "disposed" || pending.request.room !== room)
      return false;
    const value = decodeSummary("outcome", room, outcome);
    if (!value || value.status === "unknown")
      return false;
    return compatible(pending, value.proof) && remember([pending.cursor, value.proof]);
  }
  function compatible(pending, proof) {
    const head = current?.cursor;
    if (!head || proof.streamID !== head.streamID || !belongs(pending, proof))
      return false;
    const ahead = proof.offset > head.offset;
    const orderGap = ahead ? proof.order - head.order : head.order - proof.order;
    const offsetGap = Math.abs(proof.offset - head.offset);
    if (orderGap < 0 || orderGap > offsetGap)
      return false;
    if (ahead && (proof.kind === "edit" ? orderGap === 0 : orderGap === offsetGap))
      return false;
    if (proof.draftID !== head.draftID && (ahead || orderGap === offsetGap || orderGap < head.count))
      return false;
    const { cursor, request } = pending;
    const edits = proof.order - cursor.order;
    const offsets = proof.offset - cursor.offset;
    if (edits < 0 || edits > offsets)
      return false;
    if (proof.kind === "edit") {
      if (edits !== 1 || "previousVersion" in proof && proof.previousVersion !== request.expectedVersion)
        return false;
    } else {
      if (edits === offsets)
        return false;
      if ((proof.kind === "noop" || proof.kind === "freeze") && edits !== 0)
        return false;
      if (proof.kind === "condition" && edits === 0)
        return false;
    }
    return true;
  }
  function rebaseLocal(records) {
    let base = current?.summary?.text ?? "";
    let batches = local;
    for (const r of records) {
      if (!batches.length)
        break;
      if (r.kind !== "edit" && r.kind !== "noop")
        continue;
      const next = applyRanges(base, r.ranges);
      if (next === undefined)
        return;
      if (waiting && r.protocol === "v2" && r.requestID === waiting.pending.request.requestID) {
        const { request } = waiting.pending;
        if (request.method !== "update" || applyRanges(base, request.diff) !== next)
          return;
        batches = [...waiting.tail, ...batches.slice(waiting.covered)];
      } else if (r.kind === "edit") {
        const merged = transformSummary(base, r.ranges, batches);
        if (!merged)
          return;
        batches = merged.local;
      }
      base = next;
    }
    return batches;
  }
  async function read(method) {
    if (phase === "disposed")
      return;
    phase = "reading";
    const attempt = arm(1e4, () => retry(method));
    const input = method === "catchUp" ? { ...seat, after: { ...current?.cursor } } : { ...seat };
    let value;
    try {
      value = await transport.call(method, input);
    } catch (error) {
      value = error;
    }
    if (attempt !== readID)
      return;
    if (value && typeof value === "object" && "type" in value) {
      if (value.type === "not_member")
        return dispose();
      if (value.type === "draft_sent" && method !== "open")
        return open();
    }
    const next = decodeSummary(method, room, value);
    if (!next || current && !advances(current, next))
      return retry(method);
    const { lifetime, members, summary, cursor, floor } = next;
    const records = "records" in next ? next.records : [];
    const canRebase = records.length > 0 && cursor.draftID === current?.cursor.draftID;
    if (!canRebase && !waiting && current?.summary && !residual(current.summary.text.length, local).length)
      local = [];
    if (local.length && cursor.offset !== current?.cursor.offset && !canRebase) {
      if (method !== "catchUp")
        return catchUp();
      retry(method);
      if (!gap) {
        gap = true;
        for (const listener of listeners)
          listener();
      }
      return;
    }
    const decision = waiting && replay(waiting, records, cursor);
    if (decision === false)
      return retry("catchUp");
    const batches = rebaseLocal(records);
    if (!batches)
      return retry("catchUp");
    if (!remember([floor, ...records, cursor]))
      return retry(method);
    if (!summary || closed(cursor)) {
      return method === "open" ? retry(method) : open();
    }
    if (decision) {
      waiting?.cancel?.();
      waiting = undefined;
      outcome = decision;
    }
    gap = false;
    const edits = residual(summary.text.length, batches);
    local = waiting || edits.length ? batches : [];
    visible = applyRanges(summary.text, edits);
    if (cursor.draftID !== current?.cursor.draftID)
      nextSeq = 0;
    if ("nextSeq" in next)
      nextSeq = Math.max(nextSeq, next.nextSeq ?? Infinity);
    for (const r of records) {
      if (r.protocol === "v2" && r.seat === seat.memberID && r.draftID === cursor.draftID && r.seq !== null)
        nextSeq = Math.max(nextSeq, r.seq + 1);
    }
    current = { room, protocol, lifetime, members, summary, cursor, floor };
    backoff = 250;
    settled(cursor);
    for (const listener of listeners)
      listener();
  }
  function settled(head) {
    let again = phase === "followUp";
    for (const { cursor, readID: seen } of hints.values()) {
      if (cursor.streamID !== head.streamID || cursor.offset < head.offset || sameCursor(cursor, head))
        hints.delete(cursor.offset);
      else if (seen === readID)
        again = true;
    }
    if (again)
      return catchUp();
    hints.clear();
    phase = "idle";
    arm(5000, rebase);
  }
  function watch(method) {
    if (phase === "disposed")
      return;
    const active = ++generation;
    unsubscribe?.();
    hints.clear();
    phase = "reading";
    unsubscribe = transport.subscribe((name, data) => {
      if (active !== generation)
        return;
      const event = decodeSummary(name, room, data);
      if (!event)
        return;
      const at = current?.cursor;
      if (!("offset" in event))
        return rebase();
      if (at && (event.streamID !== at.streamID || event.offset < at.offset))
        return;
      const cursor = afterRecord(event);
      if (at && sameCursor(cursor, at))
        return;
      const previous = hints.get(cursor.offset);
      if (!previous || !sameCursor(previous.cursor, cursor))
        hints.set(cursor.offset, { cursor, readID });
      if (phase === "idle")
        catchUp();
    });
    read(method);
  }
  function dispose() {
    if (phase === "disposed")
      return;
    phase = "disposed";
    generation++;
    readID++;
    cancel?.();
    waiting?.cancel?.();
    waiting = undefined;
    unsubscribe?.();
    disconnect();
    hints.clear();
    listeners.clear();
  }
  const disconnect = transport.connected(() => watch(current ? "snapshot" : "open"));
  watch("open");
  return {
    state: () => structuredClone(current),
    verify,
    writable,
    type,
    text: () => visible,
    update,
    outcome: () => outcome,
    gap: () => gap,
    subscribe(listener) {
      if (phase !== "disposed")
        listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open,
    rebase,
    dispose
  };
}

// src/desktop/plugin.js
function unread(count, mine, visibleAtBottom) {
  return visibleAtBottom ? 0 : count + Number(!mine);
}
var plugin_default = withHost({
  setup(ctx) {
    const { Command, Panel, Style, createKeyed, usePanel } = require("@opencode/plugin/gui");
    const { createEffect, createSignal, onCleanup } = require("solid-js");
    const [active, setActive] = createSignal(undefined);
    const { Schema } = require("effect");
    const [count, setCount] = createSignal(0);
    const [size, setSize] = createSignal(0);
    const drafts = ctx.storage.store("drafts", { schema: Schema.Record(Schema.String, Schema.String), initial: {} });
    const summaries = new WeakMap;
    const divider = {};
    const key = "together:room";
    ctx.add(Style, css);
    (init_bots(), __toCommonJS(exports_bots)).registerBots(ctx);
    const back = () => {
      if (ctx.layout.narrow())
        document.querySelector('[data-slot="session-mobile-view-tabs"] [role="tab"]')?.click();
      else
        ctx.layout.hide(key, current());
      ctx.screen.current()?.composer.focus();
    };
    const current = () => {
      const session = ctx.sessions.current();
      return session && !session.pending && session.location ? session : undefined;
    };
    createKeyed(current, (session) => {
      const server = session.server;
      const summary = summaryRoom(session, ctx.options.summaryModel, summaries);
      const room = createRoom({ rpc: summary.rpc, room: session.id, location: { location: session.location } });
      const seat = { room, session, summary, drafts, key: session.key };
      let history;
      setCount(0);
      room.subscribe(({ messages, members, status }) => {
        setSize(members.length);
        if (status !== "joined" || history === messages)
          return;
        if (history) {
          const seen = new Set(history.map((m) => m.id));
          for (const m of messages) {
            if (seen.has(m.id))
              continue;
            const next = unread(count(), m.from.memberID === room.me, seat.view?.reading());
            if (next === 1 && !count())
              seat.first = m.id;
            setCount(next);
          }
        }
        history = messages;
      });
      setActive(seat);
      room.start();
      let connected = server.connected;
      const watch = setInterval(() => {
        if (server.connected && !connected)
          room.refresh();
        connected = server.connected;
      }, 1000);
      onCleanup(() => {
        clearInterval(watch);
        setActive(undefined);
        summary.stop().then(room.stop);
      });
    }, { equals: (a, b) => a.key === b.key });
    const tab = {
      id: "room",
      title: "Room",
      pinned: true,
      closable: false,
      label() {
        const badge = el("span", "together-tab");
        badge.role = "img";
        createEffect(() => {
          const n = count();
          badge.classList.toggle("new", n > 0);
          badge.textContent = n ? `Room · ${n > 99 ? "99+" : n}` : "Room";
          badge.ariaLabel = n ? `Open room chat, ${n} new, ${size()} in the room` : "Room";
        });
        return el("span", "together-label", ctx.ui.Icon({ name: "pin", size: "small" }), badge);
      }
    };
    ctx.add(Panel, {
      id: tab.id,
      region: "side",
      width: 360,
      list: () => current() ? [tab] : [],
      mobile: { title: "Room", kind: "tab", order: 20 },
      render() {
        const panel = usePanel();
        const root = el("aside", "together-room");
        root.ariaLabel = "Room chat";
        root.addEventListener("together-summary", (event) => active()?.summary.visit(event.target));
        createKeyed(active, (seat) => {
          const view = createView({ ctx, seat, root, panel, back, divider, setCount, createEffect, onCleanup });
          if (seat.summary.visible())
            root.querySelector('[aria-keyshortcuts="Alt+2"]').click();
          createKeyed(panel.visible, () => {
            seat.view = view;
            view.show();
            onCleanup(() => {
              if (seat.view === view)
                seat.view = undefined;
            });
          });
        });
        return root;
      }
    });
    for (const [id, title, bind] of [
      ["chat", "Room chat", "mod+alt+shift+r"],
      ["message", "Message the room", "mod+alt+m"]
    ]) {
      ctx.add(Command, {
        id,
        title,
        bind,
        section: "session",
        get enabled() {
          return !!active();
        },
        run() {
          if (id === "chat" && active()?.view)
            return back();
          const prompt = ctx.screen.current()?.composer;
          const restore = prompt?.focused();
          ctx.layout.open(key, current());
          requestAnimationFrame(() => {
            if (id === "message")
              active()?.view?.compose();
            else if (restore)
              prompt.focus();
          });
        }
      });
    }
  }
});
