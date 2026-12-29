import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, Input, InputState, Slider, SliderTrack, SliderIndicator, SliderThumb, SliderState } from "gpui-base";
import { closeOverlay, exec, keys, machines, notify, openOverlay, panes, props, run, setShared, shared, spaces, theme, window } from "herdr";
import { coreMachines, DEFAULT_COLOR, PALETTE, markFill, place } from "./spaces.js";
import { addTailscalePeer, findTailscaleMatch, tailscalePeers } from "./tailscale.js";
import { addGroup, getGroupMap, getGroups, setProjectGroup } from "./groups.js";

const EXTRA_SWATCHES = [
  ["#ff6b35", "Orange"], ["#14b8a6", "Teal"], ["#6366f1", "Indigo"],
  ["#ec4899", "Pink"], ["#a3e635", "Lime"], ["#e5e5e5", "White"],
];
const ALL_SWATCHES = [...PALETTE, ...EXTRA_SWATCHES];
const HUE_STOPS = ["#ff0000", "#ff8000", "#ffff00", "#80ff00", "#00ff00", "#00ff80", "#00ffff", "#0080ff", "#0000ff", "#8000ff", "#ff00ff", "#ff0080"];

function normalizeHex(raw) {
  const s = (raw ?? "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/i.test(s)) return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  return null;
}

function hexToHsl(hex) {
  const clean = normalizeHex(hex) ?? "#57c7ff";
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [Math.round(h * 60) % 360, Math.round(s * 100), Math.round(l * 100)];
}

function hslToHex(h, s, l) {
  const hh = ((Number(h) % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(100, Number(s))) / 100;
  const ll = Math.max(0, Math.min(100, Number(l))) / 100;
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r = 0, g = 0, b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const byte = v => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

export function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export function icon(name, size) {
  return svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
}

export class SidebarMenu {
  constructor(options, cx) {
    this.options = options;
    this.at = 0;
    this.colors = false;
    this.groups = false;
    this.hexFocused = false;
    this.groupInputFocused = false;
    this.syncingInput = false;
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (options.menu !== "space") {
      this.scroll = ScrollHandle.new();
      cx.spawn(async cx => {
        try {
          const [core, peers] = await Promise.all([
            coreMachines().catch(() => []),
            tailscalePeers().catch(() => []),
          ]);
          this.coreMachines = core;
          this.tsPeers = peers;
          cx.notify();
        } catch {}
      });
      return;
    }
    const initialHex = normalizeHex(markFill(theme(), shared("space.colors")?.[options.space] ?? DEFAULT_COLOR)) ?? "#57c7ff";
    const [h, s, l] = hexToHsl(initialHex);
    this.customHex = initialHex;
    this.hue = SliderState.new({ min: 0, max: 359, step: 1, value: h });
    this.sat = SliderState.new({ min: 0, max: 100, step: 1, value: s });
    this.light = SliderState.new({ min: 10, max: 95, step: 1, value: Math.max(10, Math.min(95, l)) });
    this.hexInput = InputState.new({ placeholder: "#rrggbb", value: initialHex });

    const onSlider = (_v, cx) => {
      const hex = hslToHex(this.hue.value(), this.sat.value(), this.light.value());
      this.customHex = hex;
      this.syncingInput = true;
      this.hexInput.set_value(hex);
      this.syncingInput = false;
      this.applyColor(hex);
      cx.notify();
    };
    for (const slider of [this.hue, this.sat, this.light]) {
      slider.on("change", onSlider);
      slider.on("release", onSlider);
    }
    this.hexInput.on("focus", (_e, cx) => { this.hexFocused = true; cx.notify(); });
    this.hexInput.on("blur", (_e, cx) => { this.hexFocused = false; cx.notify(); });
    this.hexInput.on("change", (_e, cx) => {
      if (this.syncingInput) return;
      const hex = normalizeHex(this.hexInput.value());
      if (!hex) return;
      const [nh, ns, nl] = hexToHsl(hex);
      this.customHex = hex;
      this.hue.set_value(nh);
      this.sat.set_value(ns);
      this.light.set_value(Math.max(10, Math.min(95, nl)));
      this.applyColor(hex);
      cx.notify();
    });
    this.hexInput.on("submit", () => {
      const hex = normalizeHex(this.hexInput.value());
      if (hex) this.applyColor(hex);
      closeOverlay(props().overlay);
    });
    this.groupInput = InputState.new({ placeholder: "New space name…" });
    this.groupInput.on("focus", (_e, cx) => { this.groupInputFocused = true; cx.notify(); });
    this.groupInput.on("blur", (_e, cx) => { this.groupInputFocused = false; cx.notify(); });
    this.groupInput.on("submit", (_e, cx) => {
      const created = addGroup(this.groupInput.value());
      if (created) {
        setProjectGroup(this.options.space, created.id);
        closeOverlay(props().overlay);
      }
      cx.notify();
    });

    const space = spaces().find(s => s.id === options.space);
    const cwd = space && place(space, panes());
    if (!cwd) return;
    cx.spawn(async cx => {
      try {
        const on = space.machine;
        const [top, common] = await Promise.all([
          exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
          exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
        ]);
        if (top.code === 0 && common.code === 0) {
          this.git = common.stdout.replace(/\n$/, "") === `${top.stdout.replace(/\n$/, "")}/.git` ? "main" : "linked";
          cx.notify();
        }
      } catch {}
    });
  }

  machines() {
    const close = () => closeOverlay(props().overlay);
    const active = shared("active.machine") ?? null;
    const next = machinesFromSpaces();
    const names = new Set([...machines(), ...(this.coreMachines ?? [])].map(m => m.name).filter(Boolean));
    for (const remote of [...names].sort()) {
      if (!next.has(remote)) next.set(remote, null);
    }
    const tsExtra = (this.tsPeers ?? []).filter(p => !findTailscaleMatch(p, this.coreMachines) && !next.has(p.name));
    return [
      ...[...next].map(([name, space]) => ({
        label: name ?? "This computer", icon: name ? "server" : "monitor", checked: name === active,
        action: () => {
          close();
          setShared("active.machine", name);
          if (space) run("space.select", { id: space.id });
        },
      })),
      ...tsExtra.map(peer => ({
        label: peer.name, icon: "server", hint: peer.online ? "Tailscale" : "offline",
        action: () => {
          close();
          if (!peer.online) {
            notify({ title: `${peer.name} is offline`, body: "Turn it on or wake it up on Tailscale first.", level: "warning", timeout: 4000 });
            return;
          }
          notify({ title: `Connecting to ${peer.name}…`, level: "info", timeout: 4000 });
          addTailscalePeer(peer).then(r => {
            if (r.ok) {
              setShared("active.machine", peer.name);
              notify({ title: `Connected to ${peer.name}`, level: "success", timeout: 3000 });
            } else {
              notify({
                title: `Couldn't connect to ${peer.name}`,
                body: r.interactive
                  ? `Run \`sudo tailscale set --ssh\` on ${peer.name} (and turn Check mode off in Tailscale SSH rules), then try again.`
                  : r.message,
                level: "error",
                timeout: 8000,
              });
            }
          });
        },
      })),
      { label: "Add machine", icon: "plus", action: () => { close(); run("mod.open", { name: "machine-add" }); } },
      { label: "Manage machines", icon: "settings", action: () => { close(); run("app.settings", { section: "machines" }); } },
    ];
  }

  spaceItems() {
    const { space: id } = this.options;
    const command = (label, icon, name) => ({ label, icon, hint: formatShortcut(keys().find(b => b.section === "global"
      && (b.action === name || b.action === `${name}:${id}`))?.keys, window()?.platform === "macos"), action: () => {
      closeOverlay(props().overlay);
      run(name, { id });
    } });
    const worktree = (label, action) => ({ label, icon: "git-branch", action: () => {
      closeOverlay(props().overlay);
      openOverlay({ mod: "worktree", kind: "dialog",
        ...(action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
        props: { space: id, action } });
    } });
    return [
      { label: "Context", icon: "layers", action: () => {
        closeOverlay(props().overlay);
        openOverlay({ mod: "context", kind: "dialog", width: 700, height: 540, props: { space: id } });
      } },
      command("Rename", "square-pen", "space.rename"),
      ...(this.git ? [worktree("New worktree", "new"), worktree("Open worktree", "open")] : []),
      ...(this.git === "linked" ? [worktree("Remove worktree", "remove")] : []),
      { label: "Space", icon: "folder", action: () => { this.groups = !this.groups; if (this.groups) this.colors = false; } },
      { label: "Color", icon: "circle-check", action: () => { this.colors = !this.colors; if (this.colors) this.groups = false; this.colorAt = -1; } },
      { ...command("Close", "x", "space.close"), separated: true },
    ];
  }

  applyColor(token) {
    const id = this.options.space;
    if (spaces().some(s => s.id === id)) setShared("space.colors", { ...(shared("space.colors") ?? {}), [id]: token });
  }

  chooseColor(token) {
    this.applyColor(token);
    closeOverlay(props().overlay);
  }

  sliderRow(t, label, state, stops, thumbBg) {
    return h_flex().gap(8).items_center()
      .child(div().w(14).flex_none().text_size(11).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).child(
        Slider.new(state).child(
          SliderTrack.new(state).flex().items_center().h(20).w_full().cursor_pointer().child(
            SliderIndicator.new(state)
              .relative().w_full().h(8).rounded(4)
              .child(h_flex().absolute().inset_0().rounded(4).overflow_hidden().children(
                stops.map(color => div().flex_1().h_full().bg(color))
              ))
              .range_style(fill => fill.bg("#00000000"))
              .child(SliderThumb.new(state).size(14).rounded(7).bg(thumbBg).border(2).border_color("#ffffff").ml(-7)),
          ),
        ),
      ));
  }

  renderColorPicker(t, selected) {
    const h = Number(this.hue.value());
    const s = Number(this.sat.value());
    const l = Number(this.light.value());
    const currentHex = this.customHex ?? hslToHex(h, s, l);
    const satStops = [0, 20, 40, 60, 80, 100].map(v => hslToHex(h, v, l));
    const lightStops = [10, 27, 44, 61, 78, 95].map(v => hslToHex(h, s, v));
    const swatchRow = (items, offset) => h_flex().h(30).gap(4).items_center().justify_between().children(
      items.map(([token, name], j) => {
        const idx = offset + j;
        const fill = markFill(t, token);
        const active = token.toLowerCase() === String(selected).toLowerCase();
        return h_flex().id(`swatch-${token.replace("#", "hex-")}`).size(28).items_center().justify_center().rounded(6)
          .tooltip(name).cursor_pointer().hover(s => s.bg(t.hover))
          .when(idx === this.colorAt, el => el.bg(t.selected))
          .on_click(() => this.chooseColor(token))
          .child(h_flex().size(18).items_center().justify_center().rounded(5).bg(fill)
            .when(active, el => el.child(icon("check", 11).text_color(t.chrome))));
      })
    );
    return v_flex().px(6).pt(4).pb(6).gap(6)
      .child(swatchRow(PALETTE, 0))
      .child(swatchRow(EXTRA_SWATCHES, PALETTE.length))
      .child(div().my(2).h(1).bg(t.border))
      .child(this.sliderRow(t, "H", this.hue, HUE_STOPS, hslToHex(h, 100, 50)))
      .child(this.sliderRow(t, "S", this.sat, satStops, currentHex))
      .child(this.sliderRow(t, "L", this.light, lightStops, currentHex))
      .child(h_flex().pt(2).gap(6).items_center()
        .child(div().size(24).flex_none().rounded(6).bg(currentHex).border(1).border_color(t.border))
        .child(div().flex_1().min_w(0).h(26).px(6).rounded(6).bg(t.input).border(1).border_color(this.hexFocused ? t.accent : t.border)
          .flex().items_center().text_size(12).text_color(t.foreground)
          .child(Input.new(this.hexInput).size_full()))
        .child(h_flex().id("color-done").h(26).px(8).flex_none().items_center().justify_center().rounded(6)
          .bg(t.raised).text_size(11.5).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click(() => closeOverlay(props().overlay))
          .child("Done")));
  }

  renderGroupPicker(t) {
    const current = getGroupMap()[this.options.space] ?? null;
    const list = [...getGroups(), { id: null, name: "None (ungrouped)" }];
    return v_flex().px(6).pt(2).pb(6).gap(3)
      .children(list.map(g =>
        h_flex().id(`pick-group-${g.id ?? "none"}`).h(26).px(8).gap(8).rounded(6).items_center().cursor_pointer()
          .text_size(12).text_color(current === g.id ? t.foreground : t.muted)
          .when(current === g.id, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => {
            setProjectGroup(this.options.space, g.id);
            closeOverlay(props().overlay);
          })
          .child(div().flex_1().truncate().child(g.name))
          .when(current === g.id, el => el.child(icon("check", 12)))))
      .child(h_flex().pt(3).gap(5).items_center()
        .child(div().flex_1().min_w(0).h(26).px(6).rounded(6).bg(t.input)
          .border(1).border_color(this.groupInputFocused ? t.accent : t.border)
          .flex().items_center().text_size(12).text_color(t.foreground)
          .child(Input.new(this.groupInput).size_full()))
        .child(h_flex().id("group-add-btn").h(26).px(8).flex_none().items_center().justify_center().rounded(6)
          .bg(t.raised).text_size(11.5).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click(() => {
            const created = addGroup(this.groupInput.value());
            if (created) {
              setProjectGroup(this.options.space, created.id);
              closeOverlay(props().overlay);
            }
          })
          .child("Add")));
  }

  render(t) {
    const menu = this.options.menu === "space" ? this.spaceItems() : this.machines();
    const selected = shared("space.colors")?.[this.options.space] ?? DEFAULT_COLOR;
    const currentGroup = getGroups().find(g => g.id === getGroupMap()[this.options.space])?.name ?? null;
    return v_flex().id("sheet-side-menu").track_focus(this.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(Boolean(this.scroll) && menu.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll))
      .on_key_down((e, cx) => {
        if (this.hexFocused || this.groupInputFocused) {
          if (e.key === "escape") {
            if (this.hexFocused) this.hexInput.blur();
            if (this.groupInputFocused) this.groupInput.blur();
            this.focus.focus();
            cx.stop_propagation();
            cx.notify();
          }
          return;
        }
        if (e.key === "escape") {
          if (this.colors || this.groups) { this.colors = false; this.groups = false; this.colorAt = -1; }
          else closeOverlay(props().overlay);
        } else if (e.key === "up" || e.key === "down") {
          this.colorAt = -1;
          this.at = (this.at + (e.key === "down" ? 1 : menu.length - 1)) % menu.length;
          this.scroll?.scroll_to_item(this.at);
        } else if (this.colors && (e.key === "left" || e.key === "right")) {
          const count = ALL_SWATCHES.length;
          this.colorAt = this.colorAt < 0 ? (e.key === "right" ? 0 : count - 1)
            : (this.colorAt + (e.key === "right" ? 1 : count - 1)) % count;
        } else if (e.key === "enter") {
          if (this.colors && this.colorAt >= 0) this.chooseColor(ALL_SWATCHES[this.colorAt][0]);
          else menu[this.at]?.action();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(menu.flatMap((item, i) => {
        const color = item.label === "Color";
        const group = item.label === "Space";
        const row = h_flex().id(`menu-item-${i}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => {
            this.at = i;
            item.action();
            cx.notify();
          })
          .child(icon(item.icon, 14).text_color(t.muted))
          .child(div().flex_1().truncate().child(item.label))
          .when(Boolean(item.hint), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint)))
          .when(item.checked, el => el.child(icon("check", 14)))
          .when(group && Boolean(currentGroup), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(currentGroup)))
          .when(group, el => el.child(icon(`chevron-${this.groups ? "down" : "right"}`, 11).text_color(t.dim)))
          .when(color, el => el.child(div().size(12).rounded(4).bg(markFill(t, selected)).border(1).border_color(t.border)))
          .when(color, el => el.child(icon(`chevron-${this.colors ? "down" : "right"}`, 11).text_color(t.dim)));
        if (item.separated) return [v_flex().flex_none().child(div().mx(7).my(4).h(1).bg(t.border)).child(row)];
        if (group && this.groups) return [row, this.renderGroupPicker(t)];
        if (color && this.colors) return [row, this.renderColorPicker(t, selected)];
        return [row];
      }));
  }
}

function machinesFromSpaces() {
  const result = new Map([[null, null]]);
  for (const space of spaces()) {
    const name = space.machine ?? null;
    if (!result.get(name) || space.active) result.set(name, space);
  }
  return result;
}
