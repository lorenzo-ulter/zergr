// Zergr Project Context modal: inspect INDEX.md, distilled threads, and
// auto-harvested skills; trigger distillation, harvest skills, wire AGENTS.md,
// and send 1-click context handoffs to the active pane.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { checking, closeOverlay, focused, notify, panes, props, setShared, spaces, theme } from "herdr";
import {
  deleteContextItem,
  distillTurn,
  ensureWired,
  isAutoDistillEnabled,
  readContextState,
  rebuildIndex,
  resolveProjectRoot,
  sendHandoffToPane,
} from "./engine.js";

const I = name => `mods/workspace-chrome/${name}.svg`;

export default class ProjectContext extends View {
  init(initialProps, cx) {
    this.tab = "threads"; // "threads" | "skills" | "index"
    this.spaceId = initialProps?.space ?? spaces().find(s => s.active)?.id ?? spaces()[0]?.id ?? null;
    this.state = null;
    this.loading = true;
    this.busy = null; // null | "distill" | "skill" | "wire"
    this.selected = null; // slug of selected thread or skill
    this.error = null;
    this.listScroll = ScrollHandle.new();
    this.previewScroll = ScrollHandle.new();
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (!checking()) this.reload(cx);
  }

  space() {
    return spaces().find(s => s.id === this.spaceId) ?? spaces().find(s => s.active) ?? spaces()[0] ?? null;
  }

  activeTerminalAddress() {
    const f = focused();
    if (f?.terminal) return f.terminal;
    const sp = this.space();
    const activeTab = sp?.tabs?.find(t => t.active) ?? sp?.tabs?.[0];
    const p = activeTab && panes().find(x => x.tab === activeTab.id && x.terminal);
    return p?.terminal ?? null;
  }

  reload(cx) {
    const sp = this.space();
    if (!sp) {
      this.loading = false;
      this.error = "No active project.";
      cx.notify();
      return;
    }
    this.loading = true;
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const resolved = await resolveProjectRoot(sp);
        if (!resolved?.root) {
          this.error = "This project has no folder yet.";
          this.state = null;
        } else {
          this.state = await readContextState(resolved.root, resolved.on);
          this.ensureSelection();
        }
      } catch (e) {
        this.error = String(e?.message || e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  ensureSelection() {
    if (!this.state) { this.selected = null; return; }
    const list = this.tab === "skills" ? this.state.skills : this.state.threads;
    if (!list.length) { this.selected = null; return; }
    if (!list.some(item => item.slug === this.selected)) this.selected = list[0].slug;
  }

  runDistill(forceSkill, cx) {
    if (this.busy) return;
    const sp = this.space();
    if (!sp) return;
    this.busy = forceSkill ? "skill" : "distill";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await distillTurn({
          space: sp,
          address: this.activeTerminalAddress(),
          manual: true,
          forceSkill,
        });
        if (res.ok) {
          notify({
            title: forceSkill ? "Skill harvested" : "Context distilled",
            body: res.via ? `Updated INDEX.md via ${res.via}` : "Updated INDEX.md",
            level: "success",
            timeout: 3000,
          });
          if (forceSkill && res.skillSlug) {
            this.tab = "skills";
            this.selected = res.skillSlug;
          }
        }
      } finally {
        this.busy = null;
        this.reload(cx);
      }
    });
  }

  wireProject(cx) {
    if (this.busy || !this.state?.root) return;
    const sp = this.space();
    this.busy = "wire";
    cx.notify();
    cx.spawn(async cx => {
      try {
        await rebuildIndex(this.state.root, sp?.name, this.state.on);
        await ensureWired(this.state.root, this.state.on);
        notify({ title: "AGENTS.md wired", body: "Added Zergr context pointer & git exclude.", level: "success", timeout: 3000 });
      } catch (e) {
        notify({ title: "Could not wire AGENTS.md", body: String(e?.message || e), level: "error", timeout: 4500 });
      } finally {
        this.busy = null;
        this.reload(cx);
      }
    });
  }

  removeSelected(item, cx) {
    if (!this.state?.root || !item) return;
    const sp = this.space();
    cx.spawn(async cx => {
      await deleteContextItem(this.state.root, item.kind, item.slug, sp?.name, this.state.on);
      this.reload(cx);
    });
  }

  handoff(item, cx) {
    const addr = this.activeTerminalAddress();
    if (!addr) {
      notify({ title: "No terminal pane", body: "Focus a terminal pane first to send context.", level: "warning", timeout: 3500 });
      return;
    }
    cx.spawn(async () => {
      const ok = await sendHandoffToPane(addr, item.relPath, item.summary || item.title);
      if (ok) {
        notify({ title: "Sent to pane", body: item.relPath, level: "success", timeout: 2500 });
        closeOverlay(props().overlay);
      } else {
        notify({ title: "Failed to send to pane", level: "error", timeout: 3500 });
      }
    });
  }

  actionButton(t, id, label, iconName, primary, disabled, onClick) {
    return h_flex().id(id).h(26).px(9).gap(5).rounded(6).flex_none().items_center().cursor_pointer()
      .text_size(11.5).font_medium()
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .border(1).border_color(primary ? t.solid : t.border)
      .when(!disabled, el => el.hover(s => s.bg(primary ? t.accent : t.hover)))
      .when(disabled, el => el.opacity(0.55))
      .on_click((_e, cx) => { if (!disabled) onClick(cx); })
      .when(Boolean(iconName), el => el.child(svg(I(iconName)).size(12)))
      .child(label);
  }

  renderHeader(t, sp) {
    const auto = isAutoDistillEnabled();
    const tokens = this.state?.indexTokens ?? 0;
    return h_flex().h(46).px(14).gap(8).flex_none().items_center()
      .border_b(1).border_color(t.border)
      .child(svg(I("layers")).size(15).text_color(t.accent))
      .child(v_flex().flex_1().min_w(0)
        .child(h_flex().gap(7).items_center()
          .child(div().text_size(13.5).font_semibold().text_color(t.foreground).truncate().child(sp?.name || "Project Context"))
          .when(Boolean(this.state), el => el.child(
            div().px(6).py(1).rounded(5).bg(t.raised).border(1).border_color(t.border)
              .text_size(10.5).text_color(t.muted).child(`~${tokens} tok`)
          )))
        .when(Boolean(this.state?.root), el => el.child(
          div().text_size(10.5).text_color(t.dim).truncate().child(this.state.root)
        )))
      .child(h_flex().id("ctx-auto-toggle").h(26).px(8).gap(6).rounded(6).flex_none().items_center()
        .bg(t.raised).border(1).border_color(auto ? t.accent : t.border).cursor_pointer()
        .hover(s => s.bg(t.hover))
        .tooltip("Automatically distill context when an agent finishes a turn")
        .on_click((_e, cx) => { setShared("context.auto_distill", !auto); cx.notify(); })
        .child(div().size(7).rounded_full().bg(auto ? t.done : t.dim))
        .child(div().text_size(11.5).text_color(auto ? t.foreground : t.muted).child("Auto")))
      .child(this.actionButton(
        t, "ctx-distill-now",
        this.busy === "distill" ? "Distilling…" : "Distill now",
        this.busy === "distill" ? "spinner" : "terminal",
        true, Boolean(this.busy),
        cx => this.runDistill(false, cx),
      ))
      .child(h_flex().id("ctx-close").size(26).rounded(6).flex_none().items_center().justify_center()
        .text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => closeOverlay(props().overlay))
        .child(svg(I("x")).size(14)));
  }

  renderTabs(t) {
    const counts = {
      threads: this.state?.threads?.length ?? 0,
      skills: this.state?.skills?.length ?? 0,
      index: this.state?.wired ? "wired" : "unwired",
    };
    const tabs = [
      ["threads", "Threads", String(counts.threads)],
      ["skills", "Skills", String(counts.skills)],
      ["index", "Index", counts.index],
    ];
    return h_flex().h(36).px(14).gap(6).flex_none().items_center()
      .border_b(1).border_color(t.border)
      .children(tabs.map(([id, label, badge]) => {
        const active = this.tab === id;
        return h_flex().id(`ctx-tab-${id}`).h(24).px(9).gap(6).rounded(6).items_center().cursor_pointer()
          .text_size(12).font_medium()
          .bg(active ? t.selected : "#00000000")
          .text_color(active ? t.foreground : t.muted)
          .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.tab = id;
            this.ensureSelection();
            cx.notify();
          })
          .child(label)
          .child(div().text_size(10.5).text_color(active ? t.accent : t.dim).child(badge));
      }))
      .child(div().flex_1())
      .when(this.tab === "skills", el => el.child(this.actionButton(
        t, "ctx-harvest-skill",
        this.busy === "skill" ? "Harvesting…" : "+ Harvest from pane",
        null, false, Boolean(this.busy),
        cx => this.runDistill(true, cx),
      )))
      .when(this.tab === "index", el => el.child(this.actionButton(
        t, "ctx-wire-agents",
        this.busy === "wire" ? "Wiring…" : this.state?.wired ? "Re-wire AGENTS.md" : "Wire AGENTS.md",
        "check", !this.state?.wired, Boolean(this.busy),
        cx => this.wireProject(cx),
      )));
  }

  renderSplitList(t, items, emptyTitle, emptyHint) {
    if (!items.length) {
      return v_flex().flex_1().items_center().justify_center().gap(6).p(24)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child(emptyTitle))
        .child(div().text_size(12).text_color(t.muted).child(emptyHint));
    }
    const chosen = items.find(i => i.slug === this.selected) ?? items[0];
    return h_flex().flex_1().min_h(0)
      .child(v_flex().id("ctx-list").w(230).flex_none().min_h(0).p(8).gap(4)
        .border_r(1).border_color(t.border).overflow_y_scrollbar().mode("hover").track_scroll(this.listScroll)
        .children(items.map(item => {
          const active = item.slug === chosen.slug;
          return v_flex().id(`ctx-item-${item.slug}`).p(8).gap(2).rounded(7).cursor_pointer()
            .when(active, el => el.bg(t.selected))
            .hover(s => s.bg(active ? t.selected : t.hover))
            .on_click((_e, cx) => { this.selected = item.slug; cx.notify(); })
            .child(h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).truncate().text_size(12.2).font_medium().text_color(t.foreground).child(item.title))
              .when(Boolean(item.updated), el => el.child(div().flex_none().text_size(10).text_color(t.dim).child(item.updated.slice(5)))))
            .when(Boolean(item.summary), el => el.child(
              div().text_size(11).text_color(t.muted).truncate().child(item.summary)
            ));
        })))
      .child(v_flex().flex_1().min_w(0).min_h(0)
        .child(h_flex().h(38).px(12).gap(8).flex_none().items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(chosen.relPath))
          .child(this.actionButton(t, "ctx-send-pane", "Send to pane", "terminal", false, false, cx => this.handoff(chosen, cx)))
          .child(h_flex().id("ctx-delete-item").size(26).rounded(6).items_center().justify_center()
            .text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.blocked))
            .tooltip("Delete")
            .on_click((_e, cx) => this.removeSelected(chosen, cx))
            .child(svg(I("x")).size(13))))
        .child(v_flex().id("ctx-preview").flex_1().min_h(0).p(12).gap(6)
          .overflow_y_scrollbar().mode("hover").track_scroll(this.previewScroll)
          .children((chosen.body || chosen.raw || "").split("\n").map(line =>
            div().text_size(12).text_color(line.startsWith("#") ? t.foreground : t.muted)
              .when(line.startsWith("#"), el => el.font_semibold().pt(4))
              .child(line || " ")
          ))));
  }

  renderIndexTab(t) {
    const text = this.state?.indexText || "(INDEX.md not created yet — click Distill now or Wire AGENTS.md)";
    return v_flex().id("ctx-index-view").flex_1().min_h(0).p(14).gap(6)
      .overflow_y_scrollbar().mode("hover").track_scroll(this.previewScroll)
      .child(div().text_size(11).text_color(t.dim).child("Always-loaded Tier 0 map (.zergr/context/INDEX.md)"))
      .child(v_flex().p(12).rounded(8).bg(t.surface).border(1).border_color(t.border).gap(3)
        .children(text.split("\n").map(line =>
          div().text_size(12).text_color(line.startsWith("#") ? t.foreground : t.muted)
            .when(line.startsWith("#"), el => el.font_semibold().pt(2))
            .child(line || " ")
        )));
  }

  render() {
    const t = theme();
    const sp = this.space();
    return v_flex().id("zergr-context-modal").track_focus(this.focus).size_full()
      .bg(t.popover).text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
      })
      .child(this.renderHeader(t, sp))
      .child(this.renderTabs(t))
      .when(this.loading, el => el.child(
        h_flex().flex_1().items_center().justify_center().gap(8).text_color(t.muted)
          .child(svg(I("spinner")).size(14).spin(900))
          .child("Loading project context…")
      ))
      .when(!this.loading && Boolean(this.error), el => el.child(
        v_flex().flex_1().items_center().justify_center().p(24).text_color(t.muted).child(this.error)
      ))
      .when(!this.loading && !this.error && this.tab === "threads", el => el.child(
        this.renderSplitList(
          t,
          this.state?.threads ?? [],
          "No distilled threads yet",
          "Finish an agent turn with Auto on, or click Distill now to capture the current pane.",
        )
      ))
      .when(!this.loading && !this.error && this.tab === "skills", el => el.child(
        this.renderSplitList(
          t,
          this.state?.skills ?? [],
          "No project skills yet",
          "Zergr auto-extracts reusable workflows from turns, or click + Harvest from pane.",
        )
      ))
      .when(!this.loading && !this.error && this.tab === "index", el => el.child(
        this.renderIndexTab(t)
      ));
  }
}
