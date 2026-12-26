//! Drag a space from the sidebar and drop it onto the center terminal area to
//! open two spaces side-by-side (or stacked top/bottom).
use super::*;
use crate::layout::Edge;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SplitSpaces {
    pub first: String,
    pub second: String,
    pub axis: Axis,
}

impl SplitSpaces {
    pub fn contains(&self, space_id: &str) -> bool {
        self.first == space_id || self.second == space_id
    }

    pub fn tabs<'a>(&self, model: &'a Model) -> Option<(&'a Tab, &'a Tab)> {
        if self.first == self.second {
            return None;
        }
        let t1 = model.space(&self.first)?.active_tab()?;
        let t2 = model.space(&self.second)?.active_tab()?;
        Some((t1, t2))
    }
}

pub(super) struct SpaceDrag {
    space: String,
    target: Option<Edge>,
}

/// Outer quarters choose their edge; dropping in the middle splits to the right.
fn space_drop_edge(bounds: Bounds<Pixels>, at: Point<Pixels>) -> Option<Edge> {
    if !bounds.contains(&at) || bounds.size.width <= px(0.) || bounds.size.height <= px(0.) {
        return None;
    }
    let x = f32::from(at.x - bounds.origin.x) / f32::from(bounds.size.width);
    let y = f32::from(at.y - bounds.origin.y) / f32::from(bounds.size.height);
    if x < 0.25 {
        Some(Edge::Left)
    } else if y < 0.25 {
        Some(Edge::Top)
    } else if y > 0.75 {
        Some(Edge::Bottom)
    } else {
        Some(Edge::Right)
    }
}

impl AppWindow {
    /// Tabs currently rendered in the main tab area: two when spaces are split,
    /// else the active space's active tab.
    pub(super) fn shown_tabs(&self) -> Vec<&Tab> {
        if let Some(split) = &self.split_spaces
            && let Some((t1, t2)) = split.tabs(&self.model)
        {
            return vec![t1, t2];
        }
        self.model.active_tab().into_iter().collect()
    }

    fn context_block_bounds(&self) -> Option<Bounds<Pixels>> {
        let id = self
            .shown_chrome()
            .visible_blocks()
            .into_iter()
            .find(|n| matches!(n.content(), Some(Content::Context { .. })))
            .map(|n| n.id.clone())?;
        self.bounds.borrow().get(&id).copied()
    }

    pub(super) fn start_space_drag(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.model.space(id).is_some() {
            self.space_drag = Some(SpaceDrag { space: id.to_owned(), target: None });
            cx.notify();
        }
    }

    pub(super) fn cancel_space_drag(&mut self, cx: &mut Context<Self>) {
        if self.space_drag.take().is_some() {
            cx.notify();
        }
    }

    pub(super) fn space_drag_move(&mut self, at: Point<Pixels>, pressed: bool, cx: &mut Context<Self>) {
        let Some(drag) = self.space_drag.as_ref() else { return };
        if !pressed {
            self.cancel_space_drag(cx);
            return;
        }
        let target = self
            .context_block_bounds()
            .and_then(|b| space_drop_edge(b, at))
            .filter(|_| self.model.active.as_deref() != Some(drag.space.as_str()) || self.split_spaces.is_some());
        if self.space_drag.as_ref().map(|d| d.target) != Some(target) {
            if let Some(d) = self.space_drag.as_mut() {
                d.target = target;
            }
            cx.notify();
        }
    }

    pub(super) fn space_drag_release(&mut self, at: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(drag) = self.space_drag.take() else { return false };
        let Some(edge) = self.context_block_bounds().and_then(|b| space_drop_edge(b, at)) else {
            cx.notify();
            return false;
        };
        let Some(current) = self.model.active.clone() else {
            cx.notify();
            return true;
        };
        // Determine the partner space to keep alongside the dropped space.
        let other = if current != drag.space {
            current
        } else if let Some(split) = &self.split_spaces {
            if split.first == drag.space { split.second.clone() } else { split.first.clone() }
        } else {
            cx.notify();
            return true;
        };
        if other == drag.space || self.model.space(&drag.space).is_none() || self.model.space(&other).is_none() {
            cx.notify();
            return true;
        }
        let split = match edge {
            Edge::Right => SplitSpaces { first: other, second: drag.space.clone(), axis: Axis::Row },
            Edge::Left => SplitSpaces { first: drag.space.clone(), second: other, axis: Axis::Row },
            Edge::Bottom => SplitSpaces { first: other, second: drag.space.clone(), axis: Axis::Column },
            Edge::Top => SplitSpaces { first: drag.space.clone(), second: other, axis: Axis::Column },
        };
        self.split_spaces = Some(split);
        self.model.active = Some(drag.space);
        self.sync_split_shared();
        self.sync(window, cx);
        cx.defer_in(window, |this, window, cx| this.restore_focus(window, cx));
        true
    }

    pub(super) fn sync_split_shared(&self) {
        mods::set_shared("zergr.split_spaces".into(), json!(self.split_spaces.is_some()));
    }

    pub(super) fn unsplit_spaces(&mut self, keep: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        if self.split_spaces.take().is_some() {
            if let Some(id) = keep.filter(|id| self.model.space(id).is_some()) {
                self.model.active = Some(id.to_owned());
            }
            self.sync_split_shared();
            self.sync(window, cx);
        }
    }

    pub(super) fn space_drag_preview(&self) -> Option<AnyElement> {
        let drag = self.space_drag.as_ref()?;
        let edge = drag.target?;
        let mut b = self.context_block_bounds()?;
        match edge {
            Edge::Left => b.size.width /= 2.,
            Edge::Right => {
                b.size.width /= 2.;
                b.origin.x += b.size.width;
            }
            Edge::Top => b.size.height /= 2.,
            Edge::Bottom => {
                b.size.height /= 2.;
                b.origin.y += b.size.height;
            }
        }
        let name = self
            .model
            .space(&drag.space)
            .map(|s| if s.name.is_empty() { "Space".to_owned() } else { s.name.clone() })
            .unwrap_or_else(|| "Space".to_owned());
        Some(
            div()
                .absolute()
                .left(b.origin.x)
                .top(b.origin.y)
                .w(b.size.width)
                .h(b.size.height)
                .rounded(settings::z(9.))
                .bg(c("accent").opacity(0.16))
                .border_2()
                .border_color(c("accent"))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .px(settings::z(12.))
                        .py(settings::z(6.))
                        .rounded(settings::z(8.))
                        .bg(c("popover"))
                        .border_1()
                        .border_color(c("border"))
                        .text_size(settings::z(12.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(c("foreground"))
                        .child(format!("Drop to open {name}")),
                )
                .into_any_element(),
        )
    }

    /// Renders a space inside a TUI-style titled border:
    /// `╭─ ● project-name ────────────────────────────╮`
    /// with the space's tabs cleanly inside on their own row above the panes.
    pub(super) fn space_titled_box(
        &self,
        space_id: &str,
        keep_other: Option<&str>,
        tab_el: AnyElement,
        is_split: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let space = self.model.space(space_id);
        let home = std::env::var("HOME").unwrap_or_default();
        let label = space
            .map(|s| self.model.space_name(s, &home))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Space".to_owned());
        let active_space = self.model.active.as_deref() == Some(space_id);
        let dot_color = space_dot_color(space_id);
        let r = self.pane_style().and_then(|s| s.radius).unwrap_or(9.0);
        let border_col = if active_space && is_split { c("accent") } else { c("border") };

        let active_tab_id = space.and_then(|s| s.active_tab()).map(|t| t.id.clone());
        let tabs: Vec<(String, String, bool)> = space
            .map(|s| {
                s.tabs
                    .iter()
                    .filter(|t| t.settled.is_none())
                    .enumerate()
                    .map(|(i, t)| {
                        let is_active = active_tab_id.as_deref() == Some(t.id.as_str());
                        (t.id.clone(), format!("{}", i + 1), is_active)
                    })
                    .collect()
            })
            .unwrap_or_default();

        let focus_id = space_id.to_owned();
        let new_tab_space = space_id.to_owned();
        let _ = keep_other;
        let op = settings::get().terminal_opacity;
        // TerminalView composites terminal_opacity twice (outer div + paint_grid), so match that exact alpha.
        let pane_bg = crate::terminal::hsla(crate::vt::theme().bg).opacity(op + op * (1.0 - op));

        // Top border row: `╭─ ● project-name ─────────────────── 1 2 3 + ─╮`
        // Shoulder height/width must be >= 2*r so GPUI does not clamp the corner radius to h/2.
        let half_title = 9.0_f32;
        let shoulder = r * 2.0;
        let top_border = div()
            .id(SharedString::from(format!("space-title-{space_id}")))
            .flex_none()
            .h(settings::z(half_title + shoulder))
            .w_full()
            .flex()
            .items_end()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _, window, cx| {
                    if this.model.active.as_deref() != Some(focus_id.as_str()) {
                        this.model.active = Some(focus_id.clone());
                        this.sync(window, cx);
                    }
                }),
            )
            // Left rounded corner + short top border leading to the title.
            .child(
                div()
                    .flex_none()
                    .w(settings::z(shoulder + 2.))
                    .h(settings::z(shoulder))
                    .bg(pane_bg)
                    .border_t_1()
                    .border_l_1()
                    .rounded_tl(settings::z(r))
                    .border_color(border_col),
            )
            // Title legend sitting in the break of the top border line (centered on y = half_title).
            .child(
                div()
                    .relative()
                    .flex_none()
                    .h_full()
                    .px(settings::z(7.))
                    .flex()
                    .items_start()
                    .child(div().absolute().bottom_0().left_0().right_0().h(settings::z(shoulder)).bg(pane_bg))
                    .child(
                        div()
                            .relative()
                            .h(settings::z(half_title * 2.))
                            .flex()
                            .items_center()
                            .gap(settings::z(6.))
                            .child(div().size(settings::z(8.)).rounded_full().bg(dot_color).flex_none())
                            .child(
                                div()
                                    .max_w(settings::z(200.))
                                    .truncate()
                                    .text_size(settings::z(12.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(if active_space { c("foreground") } else { c("muted") })
                                    .child(label),
                            ),
                    ),
            )
            // Top border resuming between the space title and the numbered tabs.
            .child(div().flex_1().min_w(settings::z(8.)).h(settings::z(shoulder)).bg(pane_bg).border_t_1().border_color(border_col))
            // Numbered workspace-style tabs (1 2 3 +) sitting in the top-right break of the border.
            .child(
                div()
                    .relative()
                    .flex_none()
                    .h_full()
                    .px(settings::z(6.))
                    .flex()
                    .items_start()
                    .child(div().absolute().bottom_0().left_0().right_0().h(settings::z(shoulder)).bg(pane_bg))
                    .child(
                        div()
                            .relative()
                            .h(settings::z(half_title * 2.))
                            .flex()
                            .items_center()
                            .gap(settings::z(3.))
                            .children(tabs.into_iter().map(|(tab_id, num, is_active)| {
                                let select_tab_id = tab_id.clone();
                                let close_tab_id = tab_id.clone();
                                div()
                                    .id(SharedString::from(format!("space-tab-{tab_id}")))
                                    .flex_none()
                                    .min_w(settings::z(18.))
                                    .h(settings::z(18.))
                                    .px(settings::z(5.))
                                    .rounded(settings::z(5.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .text_size(settings::z(11.5))
                                    .when(is_active, |d| {
                                        d.bg(if active_space { c("hover") } else { c("hover").opacity(0.5) })
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(if active_space { c("foreground") } else { c("muted") })
                                    })
                                    .when(!is_active, |d| {
                                        d.text_color(c("dim")).hover(|s| s.text_color(c("foreground")))
                                    })
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_mouse_down(
                                        MouseButton::Middle,
                                        cx.listener(move |this, _, window, cx| {
                                            cx.stop_propagation();
                                            this.run("tab.close", json!({ "id": close_tab_id }), window, cx);
                                        }),
                                    )
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.model.select_tab(&select_tab_id);
                                        this.sync(window, cx);
                                    }))
                                    .child(num)
                            }))
                            .child(
                                div()
                                    .id(SharedString::from(format!("space-newtab-{space_id}")))
                                    .flex_none()
                                    .size(settings::z(18.))
                                    .rounded(settings::z(5.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .text_size(settings::z(12.5))
                                    .text_color(c("dim"))
                                    .hover(|s| s.text_color(c("foreground")))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.run("tab.new", json!({ "space": new_tab_space }), window, cx);
                                    }))
                                    .child("+"),
                            ),
                    ),
            )
            // Right rounded corner connecting down into the right border.
            .child(
                div()
                    .flex_none()
                    .w(settings::z(shoulder))
                    .h(settings::z(shoulder))
                    .bg(pane_bg)
                    .border_t_1()
                    .border_r_1()
                    .rounded_tr(settings::z(r))
                    .border_color(border_col),
            );

        // Main pane body below the top border row (continues left/right/bottom borders seamlessly).
        let body = div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .flex_col()
            .overflow_hidden()
            .border_l_1()
            .border_r_1()
            .border_b_1()
            .rounded_b(settings::z(r))
            .border_color(border_col)
            .child(div().flex_1().min_h_0().flex().child(tab_el));

        div()
            .relative()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .child(top_border)
            .child(body)
            .into_any_element()
    }
}

fn space_dot_color(space_id: &str) -> Hsla {
    let token = mods::shared("space.colors")
        .and_then(|v| v.get(space_id).and_then(Value::as_str).map(str::to_owned));
    match token.as_deref() {
        Some(hex) if hex.len() == 7 && hex.starts_with('#') => {
            u32::from_str_radix(&hex[1..], 16).map(|rgb| gpui::rgb(rgb).into()).unwrap_or_else(|_| c("ansi6"))
        }
        Some(name) => c(name),
        None => c("ansi6"),
    }
}
