# Zergr

Zergr is a desktop app for terminals and coding agents, forked from [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app). Keep work in spaces, see which agents need you, and leave terminals running when you close the window.

## What's different in Zergr

- **Zergr layout (default):** Sidebar-first window with rounded glass panes and no top tab bar. The original tabbed layout (`Herdr`), `Terminals`, and `Zergr 98` are still available in Settings → Look.
- **Native Omarchy theme sync:** Automatically watches `~/.local/state/omarchy/current` and updates Zergr's `omarchy` theme instantaneously whenever you switch Omarchy themes—matching your terminal background color, translucency (`alpha`), and palette.
- **Focus-follows-mouse** across split panes.
- **Drag-to-split spaces** directly from the sidebar.
- **Custom Zergr branding, icons, and prebuilt Linux packaging.**

## Install

### Linux (x86_64, prebuilt)

No Rust, Zig, or git clone required:

```sh
curl -fsSL https://raw.githubusercontent.com/lorenzo-ulter/zergr/zergr/scripts/install-bin.sh | bash
```

This downloads the latest prebuilt binary from [GitHub Releases](https://github.com/lorenzo-ulter/zergr/releases) into `~/.local/bin/zergr`, installs the Zergr icons and desktop entry, and copies the shipped extras. Linux needs a desktop session, a working Vulkan driver, and [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`).

### Arch Linux / Omarchy (`PKGBUILD`)

A `zergr-bin` PKGBUILD is included in [distribution/arch/zergr-bin/PKGBUILD](distribution/arch/zergr-bin/PKGBUILD):

```sh
cd distribution/arch/zergr-bin
makepkg -si
```

#### Omarchy tip: `Super+C` / `Super+V` copy & paste

To let Omarchy's universal `Super+C` / `Super+V` shortcuts send `Ctrl+Shift+C` / `Ctrl+Shift+V` inside Zergr (like other terminals), add this line to `~/.config/hypr/hyprland.lua`:

```lua
o.window("^zergr$", { tag = "+terminal" })
```

## Find your work

A **space** holds work on one machine, usually in one repo. Each space has **tabs**. Split a tab into **panes** to put terminals or mod panels beside each other.

An unnamed space follows its first terminal's folder. Name a space or tab when you want a label that stays.
New tabs start in the focused terminal's folder.

The agents sidebar brings agents from your spaces into one list, including workers started by another agent.
Agents that report status show as:

- **Working:** still busy.
- **Blocked:** waiting for you.
- **Done:** finished while you were looking elsewhere.
- **Idle:** not working, or a finished agent you have looked at.

Click an agent to see it. A worker without a pane opens in **peek**, over your tab. Keep it as a tab if you want it beside your other work.
Ctrl-click a live terminal address in terminal text to peek at it; use Cmd-click on macOS.
An address such as `t7` means a terminal on the same machine as the terminal showing it. `vps/t7` names one on another machine.

The window arranges terminals. The core (`herdr-core`) runs them.
Closing the window leaves them running; closing a pane or tab ends its terminals.
After a reboot or core crash, kept panes come back in their last folders.
A program that tells the terminal how to resume it ([OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume), `pi` does) starts again there; other panes get a fresh shell.

## Work on another machine

Add an SSH machine from Settings → Machines or the sidebar's Add machine action.
Pick a host from your SSH config or type how SSH reaches it.
Spaces on that machine run their terminals there, not on your computer.

Each machine keeps its spaces, tabs and splits in its core. Connected screens share that structure and the live terminals, but keep their own focus and zoom.
Remote work keeps running when your local window closes or your laptop sleeps, as long as the remote machine and core stay up.

## Make it yours

Open the command palette (`Ctrl+Shift+P`) to find an action by name, or open Settings to change fonts, colors, sounds and other preferences.
Built-in layouts include **Zergr** (default), **Herdr**, **Terminals**, and **Zergr 98**.
A **layout** arranges the window. **Mods** are small JavaScript programs that draw its panels, menus and dialogs.

User config lives in `~/.config/zergr` (override with `HERDR_APP_HOME`).
Duplicate a shipped layout or mod before changing its structure or code. Your copies stay yours; Zergr updates the shipped ones on start.
Save a personal layout, mod, theme, or key file and the window reloads it live.

Change any keybinding in `~/.config/zergr/keys.json`; see [the keys section](defaults/AGENTS.md#keys-keysjson) of the mod guide for the format.

[Layouts and mods](docs/mods.md) · [Commands](docs/commands.md)

## For agents

```sh
zergr --skill
```

This prints the agent guide for driving the window.

```sh
zergr ls
zergr status
zergr commands
```

The first two inspect the open window. The command list also works without one.
See the [command reference](docs/commands.md) for arguments.

## Build from source

Clone this repo with its submodules. Requires Rust 1.95.0 and Zig 0.16.0:

```sh
git clone --recurse-submodules https://github.com/lorenzo-ulter/zergr.git
cd zergr
cargo build --release
```

On Linux, you can symlink `~/.local/bin/zergr` to `target/release/zergr` (or run `scripts/install-linux`).

## License & Attribution

Zergr is licensed under the [Apache License 2.0](LICENSE) and is forked from [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app).
