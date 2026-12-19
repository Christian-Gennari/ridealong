// The viewer. noVNC's RFB class draws the display; this file is the UI around it.
import RFB from "/vendor/novnc/core/rfb.js";
import KeyTable from "/vendor/novnc/core/input/keysym.js";
import keysyms from "/vendor/novnc/core/input/keysymdef.js";
import {
  SCREEN_FIT_HEIGHT,
  SCREEN_FIT_WIDTH,
  centeredPan,
  clampPan,
  fillHeightScale,
  isDoubleTap,
  nextScreenFit,
  normalizeScreenFit,
} from "/screen-fit.js";

const $ = (id) => document.getElementById(id);
const SETTINGS_KEY = "ridealong-settings";
const DEFAULTS = { fit: true, dotCursor: true, quality: 6, compression: 2, panel: false, tab: "activity", filter: "all", appearance: "system", sound: true, notifications: false, screenFit: SCREEN_FIT_WIDTH };
const PRESETS = {
  sharp: { quality: 8, compression: 2 },
  balanced: { quality: 6, compression: 2 },
  fast: { quality: 3, compression: 6 },
};

const load = () => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY)) }; }
  catch { return { ...DEFAULTS }; }
};
const settings = load();
settings.screenFit = normalizeScreenFit(settings.screenFit);
const save = () => {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* optional */ }
};

let rfb = null;
let view = null;
let retry = 0;
let retryTimer;
let fillHeightActive = false;
let fillViewportWidth = 0;
let fillContentWidth = 0;
let panX = 0;
let resizeFrame = 0;
let resizeTimer = 0;
let touchState = null;
let lastTap = null;
let tapTrack = null;
const PORTRAIT_PHONE = window.matchMedia("(max-width: 700px) and (orientation: portrait)");
const portraitPhone = () => PORTRAIT_PHONE.matches;
// Keep in step with the matching media query in style.css.
const PIN_TOP = window.matchMedia("(max-width: 900px) and (orientation: portrait)");
const controlModeActive = () => view?.mode === "control";
const screenFitMode = () => (
  portraitPhone() ? normalizeScreenFit(settings.screenFit) : SCREEN_FIT_WIDTH
);

const notice = (text) => { $("notice").textContent = text; $("notice").hidden = !text; };
const post = (url, body) => fetch(url, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
});

// Locked unless the service has said otherwise: losing it must never unlock.
const applyLock = () => {
  const locked = view ? view.locked : true;
  if (rfb) rfb.viewOnly = locked;
  document.body.classList.toggle("locked", locked);
  document.querySelectorAll(".needs-control").forEach((b) => { b.disabled = locked; });
  document.querySelectorAll(".control-hint").forEach((h) => { h.hidden = !locked; });
};

const screenCanvas = () => $("screen")?.querySelector("canvas") ?? null;

const updateFitToggle = (mode) => {
  const button = $("fit-toggle");
  if (!button) return;
  const fill = mode === SCREEN_FIT_HEIGHT;
  const label = fill ? "Switch to fit-width view" : "Switch to fill-height view";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-pressed", String(fill));
};

const resetCanvasLayout = () => {
  const canvas = screenCanvas();
  if (!canvas) return;
  // In portrait the screen sits at the top, so the free space below it holds the controls.
  canvas.style.margin = PIN_TOP.matches ? "0 auto" : "auto";
  canvas.style.flex = "";
  canvas.style.transform = "";
};

const applyPanTransform = () => {
  const canvas = screenCanvas();
  if (!canvas) return;
  if (fillHeightActive) {
    canvas.style.margin = "0";
    canvas.style.flex = "0 0 auto";
    canvas.style.transform = `translateX(${Math.round(panX)}px)`;
  } else {
    resetCanvasLayout();
  }
};

const applyScreenFit = () => {
  const mode = screenFitMode();
  document.body.dataset.screenFit = mode;
  updateFitToggle(mode);
  const screen = $("screen");
  const canvas = screenCanvas();
  const display = rfb?._display;
  if (!screen || !canvas || !rfb) {
    fillHeightActive = false;
    return;
  }
  const rect = screen.getBoundingClientRect();
  const contentWidth = Number(display?.width) > 0 ? Number(display.width) : Number(canvas.width);
  const contentHeight = Number(display?.height) > 0 ? Number(display.height) : Number(canvas.height);
  if (
    mode === SCREEN_FIT_HEIGHT
    && rect.width > 0
    && rect.height > 0
    && contentWidth > 0
    && contentHeight > 0
  ) {
    const scale = fillHeightScale(rect.height, contentHeight);
    if (scale > 0) {
      if (rfb.scaleViewport) rfb.scaleViewport = false;
      if (rfb.clipViewport) rfb.clipViewport = false;
      if (display) display.scale = scale;
      else {
        canvas.style.width = `${contentWidth * scale}px`;
        canvas.style.height = `${rect.height}px`;
      }
      const scaledWidth = contentWidth * scale;
      const wasActive = fillHeightActive;
      const previousWidth = fillViewportWidth;
      fillHeightActive = true;
      fillViewportWidth = rect.width;
      fillContentWidth = scaledWidth;
      if (!wasActive || previousWidth <= 0) {
        panX = centeredPan(rect.width, scaledWidth);
      } else if (Math.abs(previousWidth - rect.width) > 1) {
        panX = clampPan((panX / previousWidth) * rect.width, rect.width, scaledWidth);
      } else {
        panX = clampPan(panX, rect.width, scaledWidth);
      }
      applyPanTransform();
      return;
    }
  }
  const wasActive = fillHeightActive;
  fillHeightActive = false;
  fillViewportWidth = rect.width;
  fillContentWidth = 0;
  panX = 0;
  if (wasActive && rfb && mode !== SCREEN_FIT_HEIGHT) {
    rfb.scaleViewport = true;
    rfb.clipViewport = false;
  }
  resetCanvasLayout();
};

const applyDisplay = () => {
  const mode = screenFitMode();
  if (rfb) {
    if (mode === SCREEN_FIT_HEIGHT) {
      rfb.scaleViewport = false;
      rfb.clipViewport = false;
    } else if (portraitPhone()) {
      rfb.scaleViewport = true;
      rfb.clipViewport = false;
    } else {
      rfb.scaleViewport = settings.fit;
      rfb.clipViewport = !settings.fit;
    }
    rfb.showDotCursor = settings.dotCursor;
    rfb.qualityLevel = settings.quality;
    rfb.compressionLevel = settings.compression;
  }
  applyScreenFit();
};

const scheduleApplyDisplay = () => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    applyDisplay();
    resizeFrame = requestAnimationFrame(applyScreenFit);
  });
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(applyScreenFit, 120);
};

const toggleScreenFit = () => {
  settings.screenFit = nextScreenFit(settings.screenFit);
  save();
  fillHeightActive = false;
  fillViewportWidth = 0;
  fillContentWidth = 0;
  panX = 0;
  touchState = null;
  tapTrack = null;
  lastTap = null;
  applyDisplay();
};

const setConnection = (up) => {
  $("connection").textContent = up ? "Connected" : "Reconnecting";
  $("connection-dot").className = `dot${up ? " live" : ""}`;
  $("reconnect").hidden = up;
};

const connect = () => {
  clearTimeout(retryTimer);
  if (rfb) { const old = rfb; rfb = null; old.disconnect(); }
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  rfb = new RFB($("screen"), `${scheme}://${location.host}/websockify`, { shared: true });
  rfb.background = "transparent";
  applyDisplay();
  applyLock();
  const current = rfb;
  rfb.addEventListener("connect", () => {
    retry = 0;
    const canvas = $("screen").querySelector("canvas");
    $("size").textContent = canvas ? `${canvas.width} × ${canvas.height}` : "";
    notice("");
    setConnection(true);
    applyDisplay();
    applyLock();
    scheduleApplyDisplay();
  });
  rfb.addEventListener("disconnect", () => {
    if (current !== rfb) return;
    rfb = null;
    setConnection(false);
    notice("Reconnecting");
    retry += 1;
    retryTimer = setTimeout(connect, Math.min(8000, 500 * 2 ** retry));
  });
  rfb.addEventListener("clipboard", (e) => { $("clipboard").value = e.detail.text; });
};

const ago = (at) => {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
};
const took = (ms) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
};

// Agents report steps as they start them ("Clicking Save"); the log reads them back as done.
const PAST = [["Opening", "Opened"], ["Going back", "Went back"], ["Clicking", "Clicked"], ["Pointing at", "Pointed at"],
  ["Typing in", "Typed in"], ["Filling in", "Filled in"], ["Pressing", "Pressed"], ["Choosing in", "Chose in"],
  ["Reading", "Read"], ["Searching", "Searched"], ["Uploading", "Uploaded"], ["Dragging", "Dragged"], ["Dropping", "Dropped"],
  ["Switching", "Switched"], ["Waiting", "Waited"], ["Working on", "Worked on"], ["Asking to act on", "Asked to act on"]];
const KEY_GLYPHS = { ArrowDown: "↓", ArrowUp: "↑", ArrowLeft: "←", ArrowRight: "→" };
// The part after the verb is the button, field or site, so it stands out from the verb.
const OBJECT = /^(Opening|Clicking|Pointing at|Typing in|Pressing|Choosing in|Asking to act on|Opened|Clicked|Pointed at|Typed in|Pressed|Chose in|Asked to act on|Wants to act on) (.+)$/;
const SITES = /^(Opening|Opened|Asking to act on|Asked to act on|Wants to act on)$/;
const phrase = (text, past = false) => {
  const frag = document.createDocumentFragment();
  let t = text;
  if (past) for (const [now, then] of PAST) if (t.startsWith(`${now} `) || t === now) { t = then + t.slice(now.length); break; }
  const m = t.match(OBJECT);
  if (!m) { frag.append(t); return frag; }
  const obj = document.createElement(SITES.test(m[1]) ? "span" : "b");
  if (SITES.test(m[1])) obj.className = "host";
  obj.textContent = m[2];
  frag.append(`${m[1]} `, obj);
  return frag;
};

const WORKING_MS = 30000;

const base = (name) => name.toLowerCase().replace(/ \d+$/, "");

const orbFor = (label, small = true) => {
  const orb = document.createElement("span");
  orb.className = small ? "orb small" : "orb";
  orb.dataset.agent = base(label);
  return orb;
};

const openPicker = (open) => {
  $("picker-list").hidden = !open;
  $("picker-button").setAttribute("aria-expanded", String(open));
  if (open) $("picker-list").querySelector("[aria-selected='true'], button")?.focus();
};

// With parallel sessions, pick whose tab the screen shows.
const renderPicker = () => {
  const list = view.sessions ?? [];
  const others = list.filter((x) => !x.followed);
  const show = others.length > 0;
  $("picker").hidden = !show;
  document.body.classList.toggle("someone-waiting", list.some((x) => x.needsYou && !x.followed));
  if (!show) return openPicker(false);
  $("picker-count").textContent = `${others.length} other ${others.length === 1 ? "tab" : "tabs"}`;
  $("picker-orbs").replaceChildren(...others.slice(0, 3).map((x) => orbFor(x.label)));
  const focused = document.activeElement?.dataset?.session;
  $("picker-list").replaceChildren(...list.map((x) => {
    const li = document.createElement("li");
    li.setAttribute("role", "presentation");
    const b = document.createElement("button");
    b.setAttribute("role", "option");
    b.setAttribute("aria-selected", String(x.followed));
    b.dataset.session = x.id;
    const copy = document.createElement("span");
    copy.className = "picker-copy";
    const name = document.createElement("span");
    name.textContent = x.label;
    const doing = document.createElement("span");
    doing.className = "picker-doing";
    doing.textContent = Date.now() - x.at < WORKING_MS || x.needsYou ? x.text : "Idle";
    copy.append(name, doing);
    b.append(orbFor(x.label), copy);
    if (x.needsYou) {
      const tag = document.createElement("span");
      tag.className = "picker-tag";
      tag.textContent = "Needs you";
      b.append(tag);
    }
    b.addEventListener("click", () => {
      openPicker(false);
      $("picker-button").focus();
      post("/api/follow", { id: x.id });
    });
    li.append(b);
    return li;
  }));
  if (focused) $("picker-list").querySelector(`[data-session="${focused}"]`)?.focus();
};

$("picker-button").addEventListener("click", () => openPicker($("picker-list").hidden));
$("picker-list").addEventListener("keydown", (e) => {
  const items = [...$("picker-list").querySelectorAll("button")];
  const at = items.indexOf(document.activeElement);
  if (e.key === "Escape") { openPicker(false); $("picker-button").focus(); }
  if (e.key === "ArrowDown") { e.preventDefault(); items[(at + 1) % items.length]?.focus(); }
  if (e.key === "ArrowUp") { e.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
});
// In the capture phase, because the screen keeps the clicks it gets.
document.addEventListener("pointerdown", (e) => {
  if (!$("picker").contains(e.target)) openPicker(false);
}, true);

const orbOf = (who) => orbFor(who === "You" ? "you" : who);
const el = (tag, cls, ...kids) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids);
  return e;
};
const expanded = new Set();
const SHOWN_STEPS = 5;

// What a human did about a request, said from where the card stands.
const answerLine = (a) => {
  const after = took(a.waited ?? 0);
  if (a.who !== "You") return [`${a.who} stopped waiting after `, el("b", "", after)];
  const verb = { "Handed back": "handed back", Declined: "declined" }[a.text] ?? (a.text.startsWith("Blocked") ? "blocked it" : "allowed it");
  return [`You ${verb} after `, el("b", "", after)];
};

const askCard = (ask, answer) => {
  const approval = ask.text.startsWith("Wants to act on");
  const body = approval ? phrase(ask.text) : ask.text.replace(/^Asked you: /, "");
  const card = el("li", "ask-card",
    el("div", "ask-head", orbOf(ask.who), el("span", "", el("b", "", ask.who), approval ? " asked for your OK" : " asked you"), el("time", "", ago(ask.at))),
    el("p", "", body));
  const open = view.turn?.id === ask.turn;
  if (answer) card.append(el("div", "ask-answer", orbOf(answer.who), el("span", "", ...answerLine(answer))));
  else if (open) card.append(el("div", "ask-answer", el("span", "", "Waiting for you")));
  return card;
};

// Runs of key presses read as one step: "Pressed Enter ↓ Enter".
const pressedKeys = (steps) => {
  const out = [];
  for (const s of steps) {
    const key = s.text.match(/^Pressing (.+)$/)?.[1];
    const prev = out.at(-1);
    if (key && prev?.keys) prev.keys.unshift(key);
    else out.push(key ? { ...s, keys: [key] } : s);
  }
  return out;
};

const stepRow = (s) => {
  const row = el("div", "step");
  if (s.keys) row.append("Pressed ", ...s.keys.flatMap((k, i) => [i ? " " : "", el("b", "", KEY_GLYPHS[k] ?? k)]));
  else row.append(phrase(s.text, true));
  return row;
};

// Runs of steps by the same actor in the same tab read as one group, newest first.
const renderActivity = () => {
  const here = view.sessions?.find((x) => x.followed)?.id;
  const filter = settings.filter;
  const all = view.activity;
  const asks = new Set(all.filter((a) => a.turn != null).map((a) => a.turn));
  const answers = new Map(all.filter((a) => asks.has(a.answers)).map((a) => [a.answers, a]));
  const items = [];
  for (const a of all) {
    if (filter === "tab" && a.session !== here) continue;
    if (a.turn != null) { items.push({ card: a }); continue; }
    if (asks.has(a.answers)) continue;
    if (filter === "asks") continue;
    const last = items.at(-1);
    if (last?.steps && last.who === a.who && last.session === a.session) last.steps.push(a);
    else items.push({ who: a.who, session: a.session, at: a.at, steps: [a] });
  }
  $("activity").replaceChildren(...items.map((g) => {
    if (g.card) return askCard(g.card, answers.get(g.card.turn));
    const n = g.steps.length;
    const where = g.who === "You" || g.session == null ? "" : g.session === here ? "This tab" : "Other tab";
    const sub = g.who === "You" ? "" : [where, `${n} ${n === 1 ? "step" : "steps"}`].filter(Boolean).join(" · ");
    const copy = el("div", "group-copy", el("span", "", g.who));
    if (sub) copy.append(el("span", "", sub));
    const li = el("li", "group", el("div", "group-head", orbOf(g.who), copy, el("time", "", ago(g.at))));
    const rows = pressedKeys(g.steps);
    const key = `${g.who}|${g.session}|${g.steps.at(-1).at}`;
    const fold = rows.length > SHOWN_STEPS + 1 && !expanded.has(key);
    li.append(...(fold ? rows.slice(0, SHOWN_STEPS) : rows).map(stepRow));
    if (fold) {
      const more = el("button", "", `Show ${rows.length - SHOWN_STEPS} earlier steps`);
      more.addEventListener("click", () => { expanded.add(key); renderActivity(); });
      li.append(el("div", "step more", more));
    }
    return li;
  }));
  const empty = !items.length;
  $("activity-empty").hidden = !empty;
  if (empty) {
    const [title, text] = filter === "asks" ? ["No asks yet", "When an agent needs you, it shows up here."]
      : filter === "tab" ? ["Nothing in this tab yet", "What the agent in this tab does will show up here."]
      : ["Nothing yet", "What your agents do will show up here."];
    $("empty-title").textContent = title;
    $("empty-text").textContent = text;
  }
  document.querySelectorAll("[data-filter]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.filter === filter)));
};
document.querySelectorAll("[data-filter]").forEach((b) => {
  b.addEventListener("click", () => {
    settings.filter = b.dataset.filter;
    save();
    if (view) renderActivity();
  });
});

const clock = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const saveRules = (hosts) => post("/api/rules", { hosts });
const renderRules = () => {
  $("rules").replaceChildren(...(view.rules ?? []).map((host) => {
    const li = document.createElement("li");
    const remove = document.createElement("button");
    remove.textContent = "Remove";
    remove.className = "link";
    remove.setAttribute("aria-label", `Remove ${host}`);
    remove.addEventListener("click", () => saveRules(view.rules.filter((h) => h !== host)));
    li.append(host, remove);
    return li;
  }));
};
$("rule-form").addEventListener("submit", (e) => {
  e.preventDefault();
  saveRules([...(view?.rules ?? []), $("rule-host").value]);
  $("rule-host").value = "";
});

// Skills, routines and memory management.
const apiGet = async (pathname) => {
  const res = await fetch(pathname, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};
const apiPut = (pathname, body) => fetch(pathname, {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body ?? {}),
});
const apiDelete = (pathname) => fetch(pathname, { method: "DELETE" });
const skillData = { skills: [], routines: [], notes: [] };
let editingSkill = null;

const setSkillsStatus = (text) => { $("skills-status").textContent = text || ""; };
const emptyRow = (text) => el("li", "empty-row", text);

const resetSkillForm = () => {
  editingSkill = null;
  $("skill-id").value = "";
  $("skill-name").value = "";
  $("skill-content").value = "";
  $("skill-save").textContent = "Save skill";
  $("skill-cancel").hidden = true;
};

const renderSkills = () => {
  const list = $("skills-list");
  if (!skillData.skills.length) {
    list.replaceChildren(emptyRow("No saved skills yet."));
    return;
  }
  list.replaceChildren(...skillData.skills.map((skill) => {
    const copy = el("div", "item-copy",
      el("span", "item-title", skill.name || skill.id),
      el("span", "item-sub", `${skill.id} · ${skill.mode || "container"} · ${skill.strictness || "standard"}`));
    const actions = el("div", "item-actions");
    const edit = el("button", "link", "Edit");
    edit.type = "button";
    edit.setAttribute("aria-label", `Edit ${skill.id}`);
    edit.addEventListener("click", async () => {
      try {
        const data = await apiGet(`/api/skills/${encodeURIComponent(skill.id)}`);
        if (!data.skill) return;
        editingSkill = { id: data.skill.id, version: data.skill.version };
        $("skill-id").value = data.skill.id;
        $("skill-name").value = data.skill.name || "";
        $("skill-content").value = data.skill.raw || "";
        $("skill-save").textContent = "Update skill";
        $("skill-cancel").hidden = false;
        setSkillsStatus("");
        $("skill-content").focus();
      } catch {
        setSkillsStatus("Couldn't load that skill.");
      }
    });
    const remove = el("button", "link", "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete ${skill.id}`);
    remove.addEventListener("click", async () => {
      try {
        const res = await apiDelete(`/api/skills/${encodeURIComponent(skill.id)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (editingSkill?.id === skill.id) resetSkillForm();
        await refreshSkillsPanel();
      } catch {
        setSkillsStatus("Couldn't delete that skill.");
      }
    });
    actions.append(edit, remove);
    return el("li", "item-row", copy, actions);
  }));
};

const renderRoutines = () => {
  const list = $("routines-list");
  if (!skillData.routines.length) {
    list.replaceChildren(emptyRow("No routines scheduled."));
    return;
  }
  list.replaceChildren(...skillData.routines.map((routine) => {
    const copy = el("div", "item-copy",
      el("span", "item-title", routine.name || routine.id),
      el("span", "item-sub", `${routine.schedule} · ${routine.mode || "container"} · ${routine.strictness || "standard"}${routine.enabled === false ? " · paused" : ""}`));
    const actions = el("div", "item-actions");
    const remove = el("button", "link", "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete routine ${routine.id}`);
    remove.addEventListener("click", async () => {
      try {
        const res = await apiDelete(`/api/routines/${encodeURIComponent(routine.id)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await refreshSkillsPanel();
      } catch {
        setSkillsStatus("Couldn't delete that routine.");
      }
    });
    actions.append(remove);
    return el("li", "item-row", copy, actions);
  }));
};

const renderMemory = () => {
  const list = $("memory-list");
  if (!skillData.notes.length) {
    list.replaceChildren(emptyRow("No memory notes yet."));
    return;
  }
  list.replaceChildren(...skillData.notes.map((note) => {
    const preview = el("pre", "note-preview");
    preview.hidden = true;
    const copy = el("div", "item-copy",
      el("span", "item-title", note.title || note.key),
      el("span", "item-sub", `${note.key} · ${note.size ?? 0} bytes`));
    copy.append(preview);
    const actions = el("div", "item-actions");
    const viewButton = el("button", "link", "View");
    viewButton.type = "button";
    viewButton.setAttribute("aria-label", `View memory note ${note.key}`);
    viewButton.addEventListener("click", async () => {
      if (!preview.hidden) {
        preview.hidden = true;
        viewButton.textContent = "View";
        return;
      }
      try {
        const data = await apiGet(`/api/memory/${encodeURIComponent(note.key)}`);
        if (!data.note) return;
        preview.textContent = data.note.content;
        preview.hidden = false;
        viewButton.textContent = "Hide";
      } catch {
        setSkillsStatus("Couldn't read that memory note.");
      }
    });
    const remove = el("button", "link", "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete memory note ${note.key}`);
    remove.addEventListener("click", async () => {
      try {
        const res = await apiDelete(`/api/memory/${encodeURIComponent(note.key)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await refreshSkillsPanel();
      } catch {
        setSkillsStatus("Couldn't delete that memory note.");
      }
    });
    actions.append(viewButton, remove);
    return el("li", "item-row", copy, actions);
  }));
};

const refreshSkillsPanel = async () => {
  try {
    const [skills, routines, memory] = await Promise.all([
      apiGet("/api/skills"),
      apiGet("/api/routines"),
      apiGet("/api/memory"),
    ]);
    skillData.skills = Array.isArray(skills.skills) ? skills.skills : [];
    skillData.routines = Array.isArray(routines.routines) ? routines.routines : [];
    skillData.notes = Array.isArray(memory.notes) ? memory.notes : [];
    renderSkills();
    renderRoutines();
    renderMemory();
  } catch {
    setSkillsStatus("Skills storage is unavailable.");
  }
};

$("skill-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = $("skill-id").value.trim();
  const name = $("skill-name").value.trim();
  let content = $("skill-content").value;
  if (!id) {
    setSkillsStatus("Add a skill id first.");
    return;
  }
  if (!content.trim() && name) content = `# ${name}\n\n`;
  if (!content.trim()) {
    setSkillsStatus("Add Markdown content or a name first.");
    return;
  }
  const body = { content };
  if (editingSkill && editingSkill.id === id && editingSkill.version) {
    body.expectedVersion = editingSkill.version;
  }
  try {
    const res = await apiPut(`/api/skills/${encodeURIComponent(id)}`, body);
    if (res.status === 409) {
      setSkillsStatus("This skill changed elsewhere. Load it again and retry.");
      return;
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setSkillsStatus(data.message || data.error || "Couldn't save that skill.");
      return;
    }
    resetSkillForm();
    setSkillsStatus("");
    await refreshSkillsPanel();
  } catch {
    setSkillsStatus("Couldn't save that skill.");
  }
});
$("skill-cancel").addEventListener("click", () => { resetSkillForm(); setSkillsStatus(""); });

const STRICTNESS_HINTS = {
  off: "No approval pauses. Site rules, Control mode, Tutoring and Stop still apply.",
  standard: "Pauses purchases, payments, destructive commands, security settings and host escalation.",
  careful: "Also pauses external sends, file deletes, package installs and privileged commands.",
  strict: "Pauses every consequential action, broad app launches and all host-mode mutations.",
};
const renderStrictness = () => {
  const current = view?.strictness ?? "off";
  document.querySelectorAll("[data-strictness]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.strictness === current));
  });
  $("strictness-hint").textContent = STRICTNESS_HINTS[current] ?? "";
};
document.querySelectorAll("[data-strictness]").forEach((b) => {
  b.addEventListener("click", () => {
    post("/api/strictness", { strictness: b.dataset.strictness }).catch(() => {});
  });
});

const actionClassLabel = (value) => String(value ?? "").replace(/_/g, " ");
const renderNeedsYou = () => {
  const items = view?.needsYou ?? [];
  $("needs-you-panel").hidden = items.length === 0;
  if (!items.length) {
    $("needs-you-list").replaceChildren();
    return;
  }
  $("needs-you-list").replaceChildren(...items.map((item) => {
    const card = el("li", "needs-you-card");
    card.append(el("div", "needs-you-head",
      orbFor(item.sessionLabel || "Agent"),
      el("span", "needs-you-who", item.sessionLabel || "Agent")));
    const meta = el("div", "needs-you-app");
    meta.append(el("b", "", item.app || (item.kind === "handover" || item.kind === "ask" ? "Handover" : "Desktop")));
    if (item.actionClass) meta.append(el("span", "badge action-class", actionClassLabel(item.actionClass)));
    card.append(meta);
    if (item.reason) card.append(el("p", "", item.reason));
    const answer = (decision) => post("/api/turn/answer", { id: item.id, decision }).catch(() => {});
    const actions = el("div", "needs-you-actions");
    const allow = el("button", "primary", "Allow");
    allow.type = "button";
    allow.addEventListener("click", () => answer("allow"));
    const allowSession = el("button", "ghost", "Allow for session");
    allowSession.type = "button";
    allowSession.addEventListener("click", () => answer("allow_session"));
    const block = el("button", "ghost", "Block");
    block.type = "button";
    block.addEventListener("click", () => answer("block"));
    actions.append(allow, allowSession, block);
    card.append(actions);
    return card;
  }));
};

const renderTutoring = () => {
  const followed = view?.sessions?.find((x) => x.followed);
  const active = Boolean(view?.tutoring ?? followed?.tutoring);
  const badge = $("tutoring-badge");
  badge.hidden = !active;
  const caption = view?.tutoringCaption ?? followed?.tutoringCaption ?? "";
  badge.title = caption ? `Tutoring mode: ${caption}` : "Tutoring mode";
};

 // Voice status, push-to-talk state, recording indicator and live captions.
let voiceState = {
  active: false,
  provider: "local",
  inputMode: "push_to_talk",
  capturing: false,
  speaking: false,
  cloudConsent: false,
  caption: "",
};
const currentVoice = () => ({ ...voiceState, ...(view?.voice ?? {}) });
const renderVoice = () => {
  const indicator = $("voice-indicator");
  const button = $("voice-btn");
  const captions = $("live-captions");
  if (!view) {
    indicator.hidden = true;
    captions.hidden = true;
    button.setAttribute("aria-pressed", "false");
    return;
  }
  const voice = currentVoice();
  const streaming = Boolean(voice.active || voice.capturing || voice.speaking);
  indicator.hidden = !streaming;
  indicator.textContent = voice.capturing ? "Recording" : voice.speaking ? "Speaking" : voice.active ? "Voice on" : "";
  indicator.dataset.active = String(Boolean(voice.capturing || voice.speaking));
  indicator.dataset.state = voice.capturing ? "capturing" : voice.speaking ? "speaking" : voice.active ? "active" : "idle";
  if (streaming) {
    indicator.title = voice.provider && voice.provider !== "local"
      ? `Voice provider: ${voice.provider}${voice.cloudConsent ? " (cloud consent on)" : ""}`
      : "On-device voice";
  }
  button.setAttribute("aria-pressed", String(Boolean(voice.capturing)));
  button.title = voice.capturing ? "Release to stop talking" : "Push to talk";
  const caption = String(voice.caption ?? "").trim();
  captions.hidden = !caption;
  captions.textContent = caption;
};
const updateVoice = (patch) => {
  voiceState = { ...currentVoice(), ...patch };
  renderVoice();
  return post("/api/voice", patch).catch(() => {});
};
const startTalking = () => {
  if (currentVoice().capturing) return;
  updateVoice({ active: true, capturing: true, speaking: false, inputMode: "push_to_talk" });
};
const stopTalking = () => {
  if (!currentVoice().capturing) return;
  updateVoice({ capturing: false, speaking: false });
};
$("voice-btn").addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  startTalking();
});
window.addEventListener("pointerup", stopTalking);
window.addEventListener("pointercancel", stopTalking);
$("voice-btn").addEventListener("keydown", (e) => {
  if (e.code !== "Space" && e.code !== "Enter") return;
  e.preventDefault();
  startTalking();
});
$("voice-btn").addEventListener("keyup", (e) => {
  if (e.code !== "Space" && e.code !== "Enter") return;
  e.preventDefault();
  stopTalking();
});
$("voice-btn").addEventListener("click", (e) => {
  if (e.detail !== 0) return;
  if (currentVoice().capturing) stopTalking();
  else startTalking();
});

$("steer-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("steer-input");
  const text = input.value.trim();
  if (!text) return;
  try {
    const res = await post("/api/steer", { text });
    if (res.ok) input.value = "";
  } catch { /* the next submit can try again */ }
});

// Optional host-mode frame stream: draw frames onto its own canvas and ack each
// one so the server can keep latest-frame-wins backpressure accurate. Container
// mode keeps noVNC and never connects here.
const FRAME_MAGIC = 0x52414631;
const FRAME_HEADER_BYTES = 24;
let hostStream = null;
let hostStreamRetry = null;
let hostFrameSeen = false;
const setStreamLatency = (latencyMs) => {
  const indicator = $("stream-latency");
  if (Number.isFinite(latencyMs) && latencyMs >= 0) {
    indicator.textContent = `${Math.round(latencyMs)} ms`;
    indicator.hidden = false;
  } else {
    indicator.textContent = "";
    indicator.hidden = true;
  }
};
const sendFrameAck = (ws, seq, latencyMs) => {
  if (!Number.isFinite(Number(seq)) || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify({
      type: "frame.ack",
      seq: Number(seq),
      receivedAtMs: Date.now(),
      ...(Number.isFinite(latencyMs) ? { latencyMs: Math.max(0, Math.round(latencyMs)) } : {}),
    }));
  } catch { /* socket closing */ }
};
const finishHostFrame = (ws, seq, timestampMs, startedAt) => {
  const latency = Number.isFinite(timestampMs) && timestampMs > 0
    ? Math.max(0, Date.now() - timestampMs)
    : Math.max(0, Date.now() - startedAt);
  setStreamLatency(latency);
  sendFrameAck(ws, seq, latency);
};
const drawHostBitmap = (canvas, ctx, source, width, height) => {
  if (width && height) {
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  } else {
    if (canvas.width !== source.width) canvas.width = source.width;
    if (canvas.height !== source.height) canvas.height = source.height;
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  if (!hostFrameSeen) {
    hostFrameSeen = true;
    canvas.hidden = false;
  }
};
const handleHostFrame = (ws, data) => {
  const startedAt = Date.now();
  let seq = null;
  let timestampMs = null;
  let width = 0;
  let height = 0;
  let payloadBytes = null;
  let json = null;
  if (data instanceof ArrayBuffer) {
    if (data.byteLength < FRAME_HEADER_BYTES) return;
    const header = new DataView(data);
    if (header.getUint32(0) !== FRAME_MAGIC) return;
    const kind = header.getUint8(4);
    if (kind === 3) return;
    width = header.getUint16(6);
    height = header.getUint16(8);
    seq = header.getUint32(12);
    const stamp = Number(header.getBigUint64(16));
    timestampMs = Number.isFinite(stamp) && stamp > 0 ? stamp : null;
    payloadBytes = new Uint8Array(data, FRAME_HEADER_BYTES);
    if (payloadBytes.length && payloadBytes[0] === 0x7b) {
      try { json = JSON.parse(new TextDecoder().decode(payloadBytes)); } catch { /* raw image bytes */ }
    }
  } else if (typeof data === "string") {
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    if (json?.type === "frame.ack") return;
    seq = Number(json?.seq);
    timestampMs = Number(json?.timestampMs);
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) timestampMs = null;
    width = Number(json?.width) || 0;
    height = Number(json?.height) || 0;
  } else {
    return;
  }
  if (!Number.isFinite(Number(seq))) return;
  const canvas = $("host-canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return finishHostFrame(ws, seq, timestampMs, startedAt);
  const drawSource = (image, sourceWidth, sourceHeight) => {
    drawHostBitmap(canvas, ctx, image, width || sourceWidth, height || sourceHeight);
    finishHostFrame(ws, seq, timestampMs, startedAt);
  };
  let imageBytes = payloadBytes && !json ? payloadBytes : null;
  if (json?.fullFrame) {
    const source = typeof json.fullFrame === "string"
      ? (json.fullFrame.startsWith("data:") ? json.fullFrame : `data:image/jpeg;base64,${json.fullFrame}`)
      : "";
    if (source) {
      const img = new Image();
      img.onload = () => drawSource(img, img.width, img.height);
      img.onerror = () => finishHostFrame(ws, seq, timestampMs, startedAt);
      img.src = source;
      return;
    }
  }
  if (imageBytes && imageBytes.length) {
    const type = imageBytes[0] === 0x89 ? "image/png" : imageBytes[0] === 0xff && imageBytes[1] === 0xd8 ? "image/jpeg" : "image/webp";
    const blob = new Blob([imageBytes], { type });
    if (typeof createImageBitmap === "function") {
      createImageBitmap(blob)
        .then((bitmap) => {
          drawSource(bitmap, bitmap.width, bitmap.height);
          bitmap.close?.();
        })
        .catch(() => finishHostFrame(ws, seq, timestampMs, startedAt));
    } else {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { drawSource(img, img.width, img.height); URL.revokeObjectURL(url); };
      img.onerror = () => { URL.revokeObjectURL(url); finishHostFrame(ws, seq, timestampMs, startedAt); };
      img.src = url;
    }
    return;
  }
  // Metadata-only frame: ack after processing so the host advances backpressure.
  finishHostFrame(ws, seq, timestampMs, startedAt);
};
const ensureHostStream = () => {
  if (hostStream || typeof WebSocket === "undefined") return;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  let ws;
  try {
    ws = new WebSocket(`${scheme}://${location.host}/host-stream`);
  } catch {
    return;
  }
  ws.binaryType = "arraybuffer";
  hostStream = ws;
  ws.onmessage = (event) => {
    try { handleHostFrame(ws, event.data); } catch { /* ignore malformed frames */ }
  };
  ws.onerror = () => { try { ws.close(); } catch { /* already closed */ } };
  ws.onclose = () => {
    if (hostStream === ws) hostStream = null;
    if (view?.hostMode) {
      clearTimeout(hostStreamRetry);
      hostStreamRetry = setTimeout(ensureHostStream, 1500);
    }
  };
};

const showControlBar = (open) => { $("control-bar").hidden = !open; };
const toggleControlBar = () => showControlBar($("control-bar").hidden);
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    toggleControlBar();
  }
});
$("control-takeover").addEventListener("click", () => {
  post("/api/mode", { mode: "control" }).catch(() => {});
});
$("control-handback").addEventListener("click", () => {
  post("/api/mode", { mode: "auto" }).catch(() => {});
});
$("control-stop").addEventListener("click", () => {
  post("/api/panic", { reason: "Stop button" }).catch(() => {});
});

const renderTurnClock = () => {
  const turn = view?.turn;
  if (!turn) return;
  const parts = [`${turn.agent} stops waiting in ${clock(turn.deadline - Date.now())}`];
  if (view.waiting) parts.push(`${view.waiting} more waiting`);
  $("turn-sub").textContent = parts.join(" · ");
};

const renderTurn = () => {
  const { turn, mode } = view;
  $("turn").hidden = !turn;
  document.body.classList.toggle("turn", Boolean(turn));
  if (turn) document.body.dataset.agent = base(turn.agent);
  else delete document.body.dataset.agent;
  $("theme-color").content = turn ? getComputedStyle(document.body).getPropertyValue("--c").trim() : "#cfeaf9";
  if (!turn) return;
  const approval = turn.kind === "approval" || turn.kind === "approve";
  const where = turn.app || turn.host || "the desktop";
  $("turn-orb").dataset.agent = base(turn.agent);
  $("turn-title").textContent = approval ? `Allow ${turn.agent}?` : "Your turn";
  $("done-label").textContent = approval
    ? (turn.scope === "session" ? "Allow for session" : "Allow for 10 minutes")
    : "Hand back";
  $("turn-block").hidden = !approval;
  $("turn-reason").textContent = approval ? `${turn.agent} wants to act in ${where}.` : `${turn.agent}: ${turn.reason}`;
  const fix = !view.turnHere ? `Go to ${turn.agent}'s tab` : mode === "watch" && !approval ? "Unlock the screen" : "";
  $("turn-fix").textContent = fix;
  $("turn-fix").hidden = !fix;
  renderTurnClock();
};

$("turn-fix").addEventListener("click", () => {
  if (!view.turnHere) post("/api/follow", { id: view.turn.session });
  else post("/api/mode", { mode: "auto" });
});

// Once per request: the moment it arrives is the moment to get noticed.
let chime = null;
const beep = () => {
  if (!settings.sound || !chime) return;
  [[660, 0], [880, 0.16]].forEach(([freq, delay]) => {
    const tone = chime.createOscillator();
    const gain = chime.createGain();
    const at = chime.currentTime + delay;
    tone.frequency.value = freq;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.12, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.5);
    tone.connect(gain).connect(chime.destination);
    tone.start(at);
    tone.stop(at + 0.5);
  });
};
// Browsers only allow sound after a click, so wake it on the first one.
document.addEventListener("pointerdown", () => {
  chime ??= new AudioContext();
  chime.resume();
}, { once: true, capture: true });

// Through the service worker where there is one, which is the only way on Android.
const worker = window.isSecureContext && "serviceWorker" in navigator
  ? navigator.serviceWorker.register("/sw.js").catch(() => null) : Promise.resolve(null);

// Push reaches this device even with the viewer closed. Not every browser has a
// push service (Brave keeps it off), so the page notifies by itself as well.
const urlKey = (base64) => Uint8Array.from(atob((base64 + "=".repeat((4 - base64.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
let pushing = false;
const subscribe = async () => {
  try {
    const registration = await worker;
    if (!registration?.pushManager) return false;
    const { key } = await (await fetch("/api/push")).json();
    const subscription = await registration.pushManager.getSubscription()
      ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlKey(key) });
    pushing = (await post("/api/push/subscribe", { subscription })).ok;
  } catch {
    pushing = false;
  }
  return pushing;
};
const unsubscribe = async () => {
  const subscription = await (await worker)?.pushManager?.getSubscription().catch(() => null);
  if (!subscription) return;
  await post("/api/push/unsubscribe", { endpoint: subscription.endpoint }).catch(() => {});
  await subscription.unsubscribe().catch(() => {});
  pushing = false;
};

const notifyDevice = async (turn) => {
  if (pushing || !settings.notifications || document.hasFocus() || window.Notification?.permission !== "granted") return;
  const approval = turn.kind === "approval" || turn.kind === "approve";
  const title = approval ? `Allow ${turn.agent}?` : `Your turn: ${turn.agent}`;
  const options = { body: approval ? `${turn.agent} wants to act in ${turn.app || turn.host || "the desktop"}.` : turn.reason, tag: "ridealong-turn", renotify: true, requireInteraction: true, icon: "/icon-192.png" };
  try {
    const registration = await worker;
    if (registration) return await registration.showNotification(title, options);
    const note = new Notification(title, options);
    note.onclick = () => { window.focus(); note.close(); };
  } catch { /* nothing more to try */ }
};

// Without this, a request waits unseen whenever the viewer isn't in front of you.
const nudge = () => {
  const show = Boolean(view?.turn) && NOTIFY_OK && Notification.permission === "default" && !settings.notifications && !settings.nudged;
  $("nudge").hidden = !show;
};
$("nudge-yes").addEventListener("click", async () => {
  settings.nudged = true;
  settings.notifications = (await Notification.requestPermission()) === "granted";
  save();
  refreshNotifications();
  nudge();
  if (settings.notifications) subscribe();
});
$("nudge-no").addEventListener("click", () => { settings.nudged = true; save(); nudge(); });

const flash = (turn) => {
  const approval = turn.kind === "approval" || turn.kind === "approve";
  $("turn-flash-title").textContent = approval ? `Allow ${turn.agent}?` : "Your turn";
  $("turn-flash-text").textContent = approval ? `${turn.agent} wants to act in ${turn.app || turn.host || "the desktop"}.` : `${turn.agent}: ${turn.reason}`;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  $("turn-flash").hidden = true;
  void $("turn-flash").offsetWidth; // so a second request plays it again
  $("turn-flash").hidden = false;
};
$("turn-flash").addEventListener("animationend", (e) => { if (e.target === $("turn-flash")) $("turn-flash").hidden = true; });

const favicon = $("favicon").href;
const turnIcon = (colour) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><circle cx='16' cy='16' r='14' fill='${colour}'/></svg>`)}`;

let seenTurn = null;
const announce = () => {
  const turn = view.turn;
  if (turn?.id === seenTurn) return;
  seenTurn = turn?.id ?? null;
  $("favicon").href = turn ? turnIcon(getComputedStyle(document.body).getPropertyValue("--c").trim()) : favicon;
  $("done").disabled = false;
  if (!turn) return;
  flash(turn);
  beep();
  notifyDevice(turn);
  // So the code can be typed straight away, without clicking the screen first.
  if (!view.locked) rfb?.focus({ preventScroll: true });
};

// With nobody at the wheel, the way in stays on screen.
const renderTakeover = (working, turn) => {
  // The turn banner owns the screen while it is up; the takeover capsule waits.
  if (turn) {
    $("takeover").hidden = true;
    return;
  }
  if (view.locked && !working && view.mode !== "control") {
    $("takeover-text").textContent = view.elsewhere ? "Nobody is using this tab" : "No agent is working right now";
    $("takeover").hidden = false;
  } else if (!poked) $("takeover").hidden = true;
};

const renderHumanBanner = () => {
  const paused = Boolean(view?.humanActive || view?.panicActive);
  $("human-banner").hidden = !paused;
  if (!paused) return;
  const panic = Boolean(view.panicActive);
  $("human-title").textContent = panic ? "Agent paused" : "Human active";
  const reason = panic
    ? (view.panicReason || "The agent was stopped. Hand back when you are ready.")
    : (view.humanReason || "The human took over. The agent waits until you hand back.");
  $("human-reason").textContent = reason;
  $("human-banner").dataset.kind = panic ? "panic" : "human";
};

const render = () => {
  if (!view) {
    $("who").textContent = "Reconnecting";
    $("who-note").textContent = "";
    $("what").replaceChildren();
    $("human-banner").hidden = true;
    $("panic-btn").hidden = true;
    $("needs-you-panel").hidden = true;
    $("tutoring-badge").hidden = true;
    renderVoice();
    return;
  }
  const { mode, turn, agent } = view;
  const working = agent && Date.now() - agent.at < WORKING_MS;
  const last = view.activity[0];
  const lastLine = () => {
    if (!last) return "";
    const frag = document.createDocumentFragment();
    frag.append(`Last: ${last.who} `);
    const said = phrase(last.text, true);
    if (said.firstChild?.nodeType === Node.TEXT_NODE) said.firstChild.textContent = said.firstChild.textContent.replace(/^\w/, (c) => c.toLowerCase());
    frag.append(said, `, ${ago(last.at).toLowerCase()}`);
    return frag;
  };
  const say = (who, note, what) => {
    $("who").textContent = who;
    $("who-note").textContent = note ? ` · ${note}` : "";
    $("what").replaceChildren(what || "");
  };
  const orb = $("avatar");
  orb.className = `orb${turn ? " turn" : working ? " live" : ""}`;
  orb.dataset.agent = mode === "control" && !turn ? "you" : base(turn ? turn.agent : working ? agent.name : "");
  const activeWindowTitle = view.sessions?.find((x) => x.followed)?.activeWindow?.title?.trim() ?? "";
  if (turn) say("Your turn");
  else if (mode === "control") say("You're driving", activeWindowTitle, view.sessions?.length ? "Agents wait until you release control" : "");
  else if (view.elsewhere) say("Your tab", "idle", lastLine());
  else if (working) say(agent.name, "", phrase(agent.text));
  else say("Standing by", activeWindowTitle, lastLine());
  const paused = Boolean(view.humanActive || view.panicActive);
  $("panic-btn").hidden = !(view.hostMode || working || paused);
  renderHumanBanner();
  nudge();
  renderTakeover(working, turn);
  renderTurn();
  announce();
  renderPicker();
  document.querySelectorAll("[data-mode]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.mode === mode));
  });
  document.body.classList.toggle("in-control", !view.locked);
  if (view.presence) document.body.dataset.presence = view.presence;
  $("brave-down").hidden = !view.braveDown;
  $("version").textContent = view.version;
  $("stale").hidden = !view.staleDays;
  $("stale").textContent = view.staleDays ? `· Brave is ${view.staleDays} days old. Run ridealong update` : "";
  renderActivity();
  renderRules();
  renderStrictness();
  renderNeedsYou();
  renderTutoring();
  renderVoice();
  if (view.hostMode) {
    ensureHostStream();
  } else {
    $("host-canvas").hidden = true;
    hostFrameSeen = false;
    if (hostStream) {
      const old = hostStream;
      hostStream = null;
      try { old.close(); } catch { /* already closed */ }
    }
  }
  if (!turn) document.title = "Ridealong";
};

// In a background tab, the title is the only thing left that can move.
setInterval(() => {
  if (!view?.turn) return;
  renderTurnClock();
  const blink = document.hidden && Math.floor(Date.now() / 1000) % 2;
  document.title = blink ? "● ● ● ● ●" : "Your turn · Ridealong";
}, 1000);

const listen = () => {
  const events = new EventSource("/api/events");
  events.onmessage = (e) => { view = JSON.parse(e.data); applyLock(); render(); };
  events.onerror = () => {
    view = null;
    applyLock();
    render();
    // It retries by itself, except after an error page from a proxy.
    if (events.readyState === EventSource.CLOSED) setTimeout(listen, 2000);
  };
};

const bind = (id, key, apply) => {
  const el = $(id);
  const isBox = el.type === "checkbox";
  const out = $(`${id}-out`);
  const show = () => {
    if (isBox) el.checked = settings[key]; else el.value = settings[key];
    if (out) out.textContent = settings[key];
    if (el.type === "range") {
      const min = Number(el.min || 0);
      const span = Number(el.max || 100) - min;
      el.style.setProperty("--fill", `${span > 0 ? ((Number(el.value) - min) / span) * 100 : 0}%`);
    }
  };
  show();
  el.addEventListener("input", () => {
    settings[key] = isBox ? el.checked : Number(el.value);
    show();
    save();
    apply();
  });
  return show;
};

const showPanel = (open) => {
  settings.panel = open;
  save();
  $("panel").hidden = !open;
  $("toggle-panel").setAttribute("aria-expanded", String(open));
  if (open && settings.tab === "skills") refreshSkillsPanel();
};
const showTab = (tab) => {
  settings.tab = tab;
  save();
  document.querySelectorAll("[data-tab]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  });
  $("pane-activity").hidden = tab !== "activity";
  $("pane-settings").hidden = tab !== "settings";
  $("pane-skills").hidden = tab !== "skills";
  if (tab === "skills") refreshSkillsPanel();
};

bind("fit", "fit", applyDisplay);
bind("dot-cursor", "dotCursor", applyDisplay);
const showPreset = () => {
  document.querySelectorAll("[data-preset]").forEach((b) => {
    const p = PRESETS[b.dataset.preset];
    b.setAttribute("aria-checked", String(p.quality === settings.quality && p.compression === settings.compression));
  });
};
const applyPicture = () => { applyDisplay(); showPreset(); };
const refreshQuality = bind("quality", "quality", applyPicture);
const refreshCompression = bind("compression", "compression", applyPicture);
showPreset();

document.querySelectorAll("[data-preset]").forEach((b) => {
  b.addEventListener("click", () => {
    Object.assign(settings, PRESETS[b.dataset.preset]);
    save();
    refreshQuality();
    refreshCompression();
    applyPicture();
  });
});

document.querySelectorAll("[data-mode]").forEach((b) => {
  b.addEventListener("click", () => post("/api/mode", { mode: b.dataset.mode }));
});
const answerTurn = (blocked) => {
  $("done").disabled = true;
  post("/api/done", { id: view?.turn?.id, blocked }).catch(() => { $("done").disabled = false; });
};
$("done").addEventListener("click", () => answerTurn(false));
$("turn-block").addEventListener("click", () => answerTurn(true));
$("panic-btn").addEventListener("click", async () => {
  if ($("panic-btn").disabled) return;
  $("panic-btn").disabled = true;
  try { await post("/api/panic", { reason: "Stop button" }); }
  catch { /* the next state update will restore the control */ }
  finally { $("panic-btn").disabled = false; }
});
$("resume-btn").addEventListener("click", async () => {
  if ($("resume-btn").disabled) return;
  $("resume-btn").disabled = true;
  try { await post("/api/human-active", { active: false, reason: "handed back" }); }
  catch { /* the next state update will restore the control */ }
  finally { $("resume-btn").disabled = false; }
});

// A click on a locked screen would otherwise do nothing and explain nothing.
let takeoverTimer;
let poked = false;
$("screen").addEventListener("pointerdown", () => {
  if (!document.body.classList.contains("locked")) return;
  const name = view?.agent && Date.now() - view.agent.at < WORKING_MS ? view.agent.name : "";
  $("takeover-text").textContent = name ? `${name} is working` : "The screen is locked";
  $("takeover").hidden = false;
  poked = true;
  clearTimeout(takeoverTimer);
  takeoverTimer = setTimeout(() => { poked = false; render(); }, 5000);
}, true);
$("take-control").addEventListener("click", () => {
  $("takeover").hidden = true;
  post("/api/mode", { mode: "control" });
});
$("toggle-panel").addEventListener("click", () => showPanel($("panel").hidden));
$("close-panel").addEventListener("click", () => showPanel(false));
document.querySelectorAll("[data-tab]").forEach((b) => {
  b.addEventListener("click", () => showTab(b.dataset.tab));
});
$("fullscreen").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen();
});
$("reconnect").addEventListener("click", connect);
$("restart-brave").addEventListener("click", () => post("/api/brave/restart"));
$("send-clipboard").addEventListener("click", () => rfb?.clipboardPasteFrom($("clipboard").value));

// Phones have no keyboard for a canvas, so a 2FA code goes in through a real field.
const typeInto = (text) => {
  if (!rfb || rfb.viewOnly) return;
  for (const c of text) rfb.sendKey(c === "\n" ? KeyTable.XK_Return : keysyms.lookup(c.codePointAt(0)), null);
};
$("type-clipboard").addEventListener("click", () => typeInto($("clipboard").value));
$("typer").addEventListener("submit", (e) => {
  e.preventDefault();
  typeInto($("typer-text").value);
  $("typer-text").value = "";
});
// Send only types, so a field that auto-submits (a 2FA code) isn't submitted twice. Enter types the text, then presses Return.
$("typer-enter").addEventListener("click", () => {
  typeInto($("typer-text").value + "\n");
  $("typer-text").value = "";
});

const NOTIFY_OK = "Notification" in window && window.isSecureContext;
const refreshNotifications = bind("notifications", "notifications", () => {
  if (!settings.notifications) return void unsubscribe();
  Notification.requestPermission().then((answer) => {
    if (answer !== "granted") { settings.notifications = false; save(); refreshNotifications(); }
    else subscribe();
    $("notifications-hint").hidden = answer === "granted";
    $("notifications-hint").textContent = "Your browser blocked notifications for this site.";
  });
});
bind("sound", "sound", () => {});
nudge();
// Keeps the server's copy current: browsers rotate subscriptions now and then.
if (NOTIFY_OK && settings.notifications && Notification.permission === "granted") subscribe();
if (!NOTIFY_OK) {
  $("notifications").disabled = true;
  $("notifications").checked = false;
  $("notifications-hint").hidden = false;
  $("notifications-hint").textContent = "Needs the HTTPS link, and a browser that supports them.";
}

const KEYS = { esc: [KeyTable.XK_Escape, "Escape"], tab: [KeyTable.XK_Tab, "Tab"] };
document.querySelectorAll("[data-key]").forEach((b) => {
  b.addEventListener("click", () => {
    if (!rfb || rfb.viewOnly) return;
    if (b.dataset.key === "ctrl-alt-del") return rfb.sendCtrlAltDel();
    rfb.sendKey(...KEYS[b.dataset.key]);
  });
});

const showAppearance = () => {
  const root = document.documentElement;
  if (settings.appearance === "system") delete root.dataset.theme;
  else root.dataset.theme = settings.appearance;
  document.querySelectorAll("[data-appearance]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.appearance === settings.appearance));
  });
};
document.querySelectorAll("[data-appearance]").forEach((b) => {
  b.addEventListener("click", () => {
    settings.appearance = b.dataset.appearance;
    save();
    showAppearance();
  });
});

showAppearance();
showPanel(settings.panel);
showTab(settings.tab);
setInterval(render, 5000);
const averageTouchX = (touches) => {
  let sum = 0;
  for (let index = 0; index < touches.length; index += 1) sum += touches[index].clientX;
  return touches.length ? sum / touches.length : 0;
};

const findTouchById = (touches, id) => {
  for (let index = 0; index < touches.length; index += 1) {
    if (touches[index].identifier === id) return touches[index];
  }
  return null;
};

const dispatchSyntheticMouse = (type, x, y, buttons) => {
  const canvas = screenCanvas();
  if (!canvas) return;
  try {
    canvas.dispatchEvent(new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons,
    }));
  } catch { /* synthetic mouse events are unavailable */ }
};

const releaseSyntheticDrag = (state, x, y) => {
  if (!state?.downSent) return;
  dispatchSyntheticMouse(
    "mouseup",
    Number.isFinite(x) ? x : state.lastX,
    Number.isFinite(y) ? y : state.lastY,
    0,
  );
};

const startPanGesture = (touches) => {
  if (touchState?.kind === "single") releaseSyntheticDrag(touchState, touchState.lastX, touchState.lastY);
  touchState = {
    kind: "pan",
    count: touches.length,
    startAvg: averageTouchX(touches),
    startPan: panX,
  };
};

const onFitTouchStart = (event) => {
  if (!portraitPhone()) return;
  if (screenFitMode() !== SCREEN_FIT_HEIGHT) {
    if (controlModeActive()) return;
    if (event.touches.length === 1) {
      const touch = event.touches[0];
      tapTrack = {
        id: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        at: performance.now(),
      };
    } else {
      tapTrack = null;
    }
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (touchState?.kind === "pan") {
    touchState.count = event.touches.length;
    touchState.startAvg = averageTouchX(event.touches);
    touchState.startPan = panX;
    return;
  }
  if (event.touches.length >= 2) {
    startPanGesture(event.touches);
    return;
  }
  if (!touchState && event.touches.length === 1) {
    const touch = event.touches[0];
    touchState = {
      kind: "single",
      id: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      moved: false,
      downSent: false,
      startPan: panX,
      control: controlModeActive(),
    };
  }
};

const onFitTouchMove = (event) => {
  if (!portraitPhone()) return;
  if (screenFitMode() !== SCREEN_FIT_HEIGHT) {
    if (!controlModeActive() && tapTrack) {
      const touch = findTouchById(event.touches, tapTrack.id);
      if (touch && Math.hypot(touch.clientX - tapTrack.x, touch.clientY - tapTrack.y) > 12) {
        tapTrack = null;
      }
    }
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (!touchState) return;
  if (touchState.kind === "pan") {
    if (event.touches.length === 0) {
      touchState = null;
      return;
    }
    if (event.touches.length !== touchState.count) {
      touchState.count = event.touches.length;
      touchState.startAvg = averageTouchX(event.touches);
      touchState.startPan = panX;
    }
    const average = averageTouchX(event.touches);
    panX = clampPan(
      touchState.startPan + (average - touchState.startAvg),
      fillViewportWidth,
      fillContentWidth,
    );
    applyPanTransform();
    return;
  }
  if (event.touches.length >= 2) {
    startPanGesture(event.touches);
    return;
  }
  const touch = findTouchById(event.touches, touchState.id) || event.touches[0];
  if (!touch) return;
  touchState.lastX = touch.clientX;
  touchState.lastY = touch.clientY;
  const dx = touch.clientX - touchState.startX;
  const dy = touch.clientY - touchState.startY;
  if (!touchState.moved && Math.hypot(dx, dy) > 6) {
    touchState.moved = true;
    if (touchState.control && !view?.locked && !touchState.downSent) {
      dispatchSyntheticMouse("mousedown", touchState.startX, touchState.startY, 1);
      touchState.downSent = true;
    }
  }
  if (!touchState.moved) return;
  if (touchState.control) {
    if (view && !view.locked && touchState.downSent) {
      dispatchSyntheticMouse("mousemove", touch.clientX, touch.clientY, 1);
    }
  } else {
    panX = clampPan(
      touchState.startPan + dx,
      fillViewportWidth,
      fillContentWidth,
    );
    applyPanTransform();
  }
};

const onFitTouchEnd = (event) => {
  if (!portraitPhone()) return;
  if (screenFitMode() !== SCREEN_FIT_HEIGHT) {
    if (controlModeActive()) return;
    if (event.type === "touchcancel") {
      tapTrack = null;
      return;
    }
    const changed = event.changedTouches && event.changedTouches[0];
    if (
      event.type === "touchend"
      && event.touches.length === 0
      && changed
      && tapTrack
      && changed.identifier === tapTrack.id
    ) {
      const started = tapTrack;
      tapTrack = null;
      const now = performance.now();
      if (
        now - started.at <= 350
        && Math.hypot(changed.clientX - started.x, changed.clientY - started.y) <= 14
      ) {
        if (isDoubleTap(lastTap, started.x, started.y, now, { timeoutMs: 320, distancePx: 28 })) {
          lastTap = null;
          toggleScreenFit();
        } else {
          lastTap = { x: started.x, y: started.y, at: now };
        }
      }
    }
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (!touchState) return;
  if (touchState.kind === "pan") {
    if (event.touches.length === 0 || event.type === "touchcancel") {
      touchState = null;
    } else if (event.touches.length !== touchState.count) {
      touchState.count = event.touches.length;
      touchState.startAvg = averageTouchX(event.touches);
      touchState.startPan = panX;
    }
    return;
  }
  if (event.touches.length > 0) return;
  const state = touchState;
  touchState = null;
  const changed = event.changedTouches && event.changedTouches[0];
  const endX = changed ? changed.clientX : state.lastX;
  const endY = changed ? changed.clientY : state.lastY;
  if (event.type === "touchcancel") {
    releaseSyntheticDrag(state, endX, endY);
    return;
  }
  if (state.moved) {
    releaseSyntheticDrag(state, endX, endY);
    return;
  }
  if (state.control) {
    if (view && !view.locked) {
      if (!state.downSent) dispatchSyntheticMouse("mousedown", state.startX, state.startY, 1);
      dispatchSyntheticMouse("mouseup", state.startX, state.startY, 0);
    }
    return;
  }
  const now = performance.now();
  if (isDoubleTap(lastTap, state.startX, state.startY, now, { timeoutMs: 320, distancePx: 28 })) {
    lastTap = null;
    toggleScreenFit();
  } else {
    lastTap = { x: state.startX, y: state.startY, at: now };
  }
};

const initScreenFit = () => {
  const screen = $("screen");
  if (!screen) return;
  screen.addEventListener("touchstart", onFitTouchStart, { capture: true, passive: false });
  screen.addEventListener("touchmove", onFitTouchMove, { capture: true, passive: false });
  screen.addEventListener("touchend", onFitTouchEnd, { capture: true, passive: false });
  screen.addEventListener("touchcancel", onFitTouchEnd, { capture: true, passive: false });
  $("fit-toggle")?.addEventListener("click", toggleScreenFit);
  window.addEventListener("resize", scheduleApplyDisplay);
  PORTRAIT_PHONE.addEventListener?.("change", scheduleApplyDisplay);
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(scheduleApplyDisplay).observe(screen);
  }
  applyScreenFit();
};

initScreenFit();

// The round trip to the server, so a slow picture can be told from a slow link.
const ping = async () => {
  if (document.hidden) return;
  const start = performance.now();
  try {
    await fetch("/api/health", { cache: "no-store" });
    $("ping").textContent = `${Math.round(performance.now() - start)} ms`;
  } catch { $("ping").textContent = ""; }
};
setInterval(ping, 10000);
ping();
listen();
connect();
