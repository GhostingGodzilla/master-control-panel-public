# Guide

What each part of the panel does. Add-ons have their own README in `addons/<name>`.

## Your PC specs

The **Your PC** section on the Overview, also on **My PC → Overview** below Live PC health, shows, with brands:

- **Processor:** generation (10th gen Core, Ryzen 5000…) and whether it can be overclocked, cores, threads, base clock, socket, L2 and L3 cache, and whether virtualization (VT-x or AMD-V, which WSL 2, Docker and virtual machines need) is on in the BIOS.
- **Graphics:** the card's maker (EVGA, ASUS, MSI…), video memory, and the NVIDIA driver number and date. For NVIDIA cards also the PCIe link (and whether the card supports a newer PCIe than the PC runs it at), the power limit, and the card's BIOS version.
- **Memory:** sticks, model number, single or dual channel, slots used, and the speed and voltage it runs at.
- **Motherboard:** maker, chipset, BIOS version and date, and UEFI, Secure Boot and TPM.
- **Storage:** every drive with its drive letters and labels; the drive Windows is on is marked. Free space per drive is on **PC hardware**.
- **Displays:** each one's resolution, refresh rate, screen size, connection (DisplayPort, HDMI, DVI) and model year.
- **Mouse** and **Keyboard:** model, and whether wireless (through a USB receiver) or wired.
- **Audio:** microphones, headsets and amps, the motherboard's sound, and the graphics card's sound over HDMI or DisplayPort.
- **Cooling & lighting:** USB-connected coolers (such as liquid coolers) and RGB controllers.
- **Other devices:** webcams, game controllers, printers (USB, network or shared), scanners, a UPS battery backup, other USB devices, and Bluetooth devices. Software printers (Print to PDF, OneNote, Fax) are left out.
- **Network:** every network card, connected or not, plus the Bluetooth adapter; the local IP address, router, and DNS server (named when it is a well-known one such as Cloudflare or Google).
- **Windows:** version, build, install date, PC name, power plan, and the antivirus Windows Security reports.

Device names are the names the devices report about themselves. The brand comes from the USB maker ID, or for graphics cards the PCI maker ID. USB hubs are left out, and USB drives appear under Storage. The cards fill up to four columns and keep their own height, so short cards sit close together without gaps.

Windows activation is not shown: asking Windows about it takes over 30 seconds. The graphics card's temperature, fan and power are on **My PC → Performance**; CPU, motherboard, memory and drive temperatures and fan speeds need administrator rights, so they appear there only when LibreHardwareMonitor runs (see below).

Yellow text marks something worth a look: memory running slower than its rated speed (read from G.Skill part numbers), a display below the best refresh rate it supports at that resolution, a drive Windows reports as not healthy, or an antivirus Windows reports as turned off.

`scripts/pc-specs.ps1` reads it from Windows (read-only, no administrator prompt, about 15 seconds). The reading is kept for 6 hours, including across panel restarts (`.mcp-data/pc-specs.json`). A reading saved by an older version of the panel is read again on the next visit. **Refresh** reads again, for example after plugging in a new mouse or changing a driver.

## My PC

- **Quick switcher:** Ctrl+K (or **Jump to…** in the sidebar) opens any page, project or repo by typing part of its name.
- **My PC → Hardware.** The memory speed check (rated speed from G.Skill part numbers against the running speed, and the BIOS XMP setting), Windows' daily health verdict for each drive with free space per volume, and a change log of drives, drivers, BIOS, display modes and Windows builds. **Drivers** lists drivers more than 3 years old (the full list is folded away; Intel's and Windows' placeholder dates are not counted as old), and **Bluetooth batteries** shows the battery level of Bluetooth devices that report one.
- **My PC → Overview** shows the live graphics card (temperature, hot spot and memory temperature, load, video memory, power) and a **Temperatures** card with the hottest reading of each part (CPU, graphics card, motherboard, memory, drives) beside Live PC health, and the same **Your PC** specs as the panel Overview.
- **My PC → Performance.** Live CPU, memory and graphics card readings every 5 seconds, and a reading once a minute kept for 7 days (`.mcp-data/pc-performance.json`): load, temperatures, video memory and power, charted over 24 hours or 7 days, with each Turbo session's averages and peak temperatures. Weekly charts keep the hottest minute of each 10-minute block.
- **Temperatures and fans** (on Performance) needs [LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor), because Windows gives these sensors only to administrators and the panel never asks for administrator rights. It shows the CPU package, each core and the CPU's power; the graphics chip, its hot spot and its memory, and the graphics fans; every motherboard temperature and fan header; each memory stick; and each drive's temperature and wear. Two identical drives are numbered (1) and (2). Readings that are really limits (a drive's warning temperature, distance to TjMax, sensor resolution) are left out, and so are unconnected inputs (−128 °C and similar). Some boards don't name their sensors, so they keep LibreHardwareMonitor's numbers (Temperature #1, Fan #2).
  - **Setup:** `winget install LibreHardwareMonitor.LibreHardwareMonitor`, start it, then turn on **Options → Remote Web Server → Run** (port 8085). It needs administrator rights. Its web server answers on every network address, so leave Windows Firewall blocking incoming connections to it (the default); the panel reads it from this PC only.
  - **Alerts:** the graphics chip at 85 °C or more; its hot spot or memory at 100 °C or more; the CPU at 95 °C or more; a memory stick at 70 °C or more; a motherboard sensor at 90 °C or more (not counting the board's CPU input); a drive at its own warning limit when it reports one (NVMe does), otherwise 55 °C for hard drives, 75 °C for NVMe and 70 °C for other SSDs; or a drive with 90% of its rated wear used. Fan speeds are shown but raise no alert, because fan curves and graphics cards stop fans on purpose.
- **My PC → Stability & security.** Windows' own records for the last 30 or 90 days: bluescreens with the stop code in plain words, times the PC shut off without warning, hardware errors (memory, processor, PCI Express), programs that crashed or hung, and Windows Memory Diagnostic results, with a day strip that shows clusters and a plain verdict. Each bluescreen is counted once (Windows writes two records for it), and the boot records Hyper-V writes under the same event number are not counted. **Windows Security** shows the antivirus, real-time protection, last scans, virus definition age and the firewall for each network type. Checked every 6 hours; new bluescreens, sudden shutdowns and hardware errors go to **Alerts** and **Activity** (`.mcp-data/pc-stability.json`).
- **My PC → Network.** Once a minute, 4 pings to your router and 4 to the internet (1.1.1.1), and the data this PC sent and received (7 days kept, `.mcp-data/pc-network.json`). The page shows live download and upload speed, ping and lost pings over 24 hours or 7 days, outages with where the problem was (router or internet), and data used per day. **Ports in use** lists which program listens on which TCP or UDP port and whether it is open to your network or this PC only; type a port number to see who uses it, or that it is free. An internet outage of 3 minutes or more goes to **Alerts**.
- **My PC → Disk space.** Free space per drive; **Find big folders** walks a drive or folder in the background and lists what takes the space, one folder level at a time, with the largest files (the newest 6 scans are kept, `.mcp-data/pc-disk.json`). **Clean up** shows the size of caches that are rebuilt by themselves (temporary files unchanged for 7 days, NVIDIA and DirectX shader caches, program crash dumps, Windows error reports) and the Recycle Bin, and clears one after a second click, skipping files in use. The Downloads folder is shown but never cleared. Windows' own temporary files and Windows Update downloads need administrator rights, so the page opens Settings → Storage for them.

## Updates and maintenance

Open **My PC** (`/pc`) for the health overview. Its **Updates** (`/pc/updates`), **Backups** (`/pc/backups`), and **App cleanup** (`/pc/apps`) tabs keep each task on a separate page. The Updates page includes program updates from the WinGet community source, the newest official driver for your graphics card (looked up for any GeForce card; AMD and Intel cards get their download page), Windows Update results including optional drivers and restart state, CPU/RAM/GPU/disk health, backup reminders, and loaded Ollama models.

Daily maintenance checks and Windows notifications for new alerts are on; starting the panel silently at Windows sign-in is off until you turn it on. Change these preferences on My PC and press **Save preferences**. The sign-in entry is `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Master Control Panel.vbs`. It runs the existing launcher hidden without opening a browser. Closing the browser keeps checks running; **Stop panel** stops checks until you reopen it or sign in again. No scans run while the PC is off. The next startup catches up after 24 hours. Disk-space and GPU temperature alerts are checked every minute while running; health cards refresh every 15 seconds. Windows notifications may be hidden by Do Not Disturb or OS notification settings; alerts remain in the panel. **Test notification** submits a test banner.

On **My PC → Updates**, check the apps you want, then click **Update selected** and review the list. The table header checkbox selects all currently listed program updates; **Clear selection** resets your choices. Each row also retains its individual **Update** button. The panel runs `winget upgrade --id <catalog ID> --exact --source winget` using literal arguments for each selected app. The batch runs one installer at a time, continues past failed apps, shows per-app progress/results and installer output, and refreshes the available updates once the batch finishes. No unselected app is updated and nothing installs automatically. Installers may need apps closed, license acceptance, or Windows elevation; inspect installer output if an update fails. Windows and NVIDIA driver buttons open their official update/review destinations. Neither Windows updates nor drivers install automatically through this panel. Lookup failures remain visible as unavailable, not up to date. WinGet does not cover all installed software. NVIDIA lookup currently targets Game Ready rather than Studio drivers.

**Unload AI for gaming** unloads all currently loaded Ollama models and disables panel chat. Other programs can load them again, so pause their suggestions if you want VRAM to stay free. The context selector controls the panel chat. Data and preferences are stored in `.mcp-data/pc-monitor.json` and `.mcp-data/local-ai.json`.

### Remove pre-installed apps

On **My PC → App cleanup**, **Remove pre-installed apps** lists the Windows extras on this PC in dropdown groups, with each app's size and whether it is **Running now**. **Select recommended** picks the ads, promos and retired apps (Skype, People, Mail and Calendar, Dev Home and similar). Tick anything else you never use, press **Remove selected**, and check the list in the confirmation.

- Apps are removed for your Windows account only (`Remove-AppxPackage`), one at a time. No administrator prompt.
- Only apps on the list in `lib/pc-apps.js` can be removed. Never offered: the Microsoft Store, App Installer (winget), Windows Security, Photos, Calculator, Terminal, Notepad, Paint, Snipping Tool, codecs, Edge, OneDrive, Gaming Services, Xbox sign-in for games, and any app you installed yourself.
- **Removed by this panel** lists everything removed here. **Reinstall** opens its Microsoft Store page. The list is kept in `.mcp-data/pc-apps.json`.
- Big Windows updates sometimes bring a few back. They reappear marked **Came back**; remove them again the same way.

## Turbo (gaming mode)

Press **⚡ Turbo** in the sidebar before or after starting a game. Press it again to put everything back. While it is on, every 10 seconds:

- **Your game gets High priority** (or Above normal, in settings), whether it was already running or you start it after pressing Turbo. A game started later is noticed within 10 seconds and the sidebar changes from "On · waiting for a game" to the name of your game. Games are found by program name in your Steam libraries (read from Steam's `libraryfolders.vdf`), Epic, Xbox, EA, Riot, Ubisoft and GOG folders. Launchers, crash reporters, anti-cheat helpers, map tools and dedicated servers in those folders are skipped.
- **Discord keeps priority.** Discord, TeamSpeak and Mumble are never slowed. While Turbo is on they get Above normal: one step below the game, above everything else, so a busy game cannot crowd out voice or screen share (setting: **Keep voice chat smooth**). If voice still stutters, set the game to Above normal so they share the CPU equally, and consider **Pause the MystNodes node** to free upload bandwidth.
- **Listed background apps are slowed** to Below normal: VS Code, Claude, Codex / ChatGPT, Copilot, browsers, Spotify (keeps playing), other game launchers (never Steam), Phone Link, Widgets, Teams, Outlook, Ollama and a MystNodes node (keeps earning). Cloud sync (OneDrive, Dropbox, Google Drive) goes to Idle. New processes are caught on the next check.
- **Loaded Ollama models are unloaded** to free GPU memory. If panel Local AI was on, it is turned back on afterwards.
- **The fastest power plan** is used, but only if you are not already on High or Ultimate Performance. Windows **Game Mode** is turned on if it was off. The panel's own daily maintenance scan waits.
- With the MystNodes add-on, **Pause the MystNodes node completely** frees upload bandwidth for lower ping. It earns nothing while paused and starts again when Turbo turns off. The MystNodes page shows "Paused by Turbo" meanwhile.

The Turbo page's **Right now** card shows how busy the CPU is, how much RAM is in use, and the programs using the most CPU and memory (top 5 of each, plus your game and Discord), each with what Turbo does to it: *Your game · High*, *Voice chat · Above normal*, *Slowed · Below normal* or *Not touched*. While Turbo is off the column shows what it would do. The program readings are the ones **My PC → Resources & startup** uses, and they are only taken while the Turbo page is open and visible, so nothing extra runs while you play. Turbo frees CPU time, not memory: when RAM is 80% full or more, the card names the biggest slowed app you could close.

Newly started programs show **Waiting for next check** until Turbo's next 10-second check processes them. While Turbo is off, the column previews what it would do.

Turning Turbo off restores exactly what it changed. A program that changed its own priority since keeps its choice, and apps that were already low (Chrome's efficiency mode) are never touched. A game started through a launcher Turbo slowed (the EA app starts its games) inherits Below normal from it; if you turn Turbo off while still playing, the game gets Normal, never Below normal. Turbo turns itself off 15 minutes after your game closes, or after 2 hours if no game starts (setting). It keeps its state in `.mcp-data/turbo.json`, so after a panel restart it carries on and can still put everything back.

It needs no administrator rights. The only settings it changes are the power plan and Game Mode, only when they are not already the fast choice, and both are switched back. For programs it sets priority only, the same setting Task Manager changes, and never reads or changes a game's memory. Games protected by anti-cheat may refuse priority changes; the Turbo page says so, and the background apps are still slowed. Never touched: Steam, NVIDIA overlay and recording, Logitech G HUB, OBS, anti-cheat, Windows itself, and the servers and websites this panel runs. The lists are in `lib/turbo.js`.

- **Turbo.** **Turn Turbo on by itself** when a game from your libraries starts (one process list every 15 seconds while Turbo is off; if you turn Turbo off during a game it waits until that game closes). **Per-game profiles** set the game's priority and whether MystNodes pauses. **Recent sessions** lists each session. **Launch a game** lists your installed Steam games, most recently played first: **Play with Turbo** turns Turbo on and starts the game through Steam.

## GitLab & repos

- **GitLab & repos.** **Set up on GitLab** (on repos marked Not on GitLab yet or GitHub only) creates a private project on the GitLab address and group you choose, adds it as `origin` (or `gitlab` beside an existing origin), then asks before pushing. The token needs the `api` scope. The **Stale branch report** lists branches with no commit for 60 days (setting) or deleted on GitLab; nothing is deleted. **Repository sizes** (measured when you open it, kept 6 hours) shows each checkout's history (`.git`), files and dependency folders (`node_modules`, `vendor` and the like), and flags histories over 500 MB, histories larger than the files, and files of 100 MB or more.

- **Daily Hub.** Tasks can repeat every day, week or month: completing one adds the next. The **Notes archive** keeps the last save of each day for a year and searches it.

## GitLab colour code

The same colours appear on project cards and on the GitLab & repos page:

- **Orange stripe, "Not on GitLab yet":** a git repo with no remote, or a project folder that isn't a git repo at all. To set it up, run `git init` if needed, create the GitLab project, then add it as `origin`.
- **Purple stripe, "GitHub only":** online, but not on GitLab. Add a GitLab remote to mirror it.
- **No stripe:** on GitLab (GitLab.com or your own GitLab server).

On the repos page, the colour-code buttons show counts. Click one to list only those repos. Folders that should never be in git (server installs, backups, live-site copies) have `"git": false` in `projects.json`, so they are never flagged.

## Updating from GitLab is safe

Update only *fast-forwards* a repo that is behind GitLab and has no local work. It never merges, rebases, resets or stashes. These repos are skipped and listed instead:

- **Uncommitted changes:** commit or stash, then update again.
- **Unpushed commits / Needs a merge:** this PC has commits GitLab doesn't have. Push or merge them yourself.
- **No upstream branch:** you are on a branch that exists only on this PC (for example a `review/...` branch). Switch to `main`/`master` to update it.

It applies to the repos the current filters show. Worktrees and third-party upstream clones are included only when **Show worktrees & upstream clones** is ticked.

## Scheduled tasks

Add tasks on **Scheduled tasks** (sidebar), for example checking every repo against GitLab each morning. Add-ons bring their own, such as MySQL backups. Each runs every day, on chosen days, or every few hours. They run while the panel runs. A backup or check that was missed while the PC was off runs once at the next start (within 24 hours); a missed restart or update is skipped. **Run now** runs a task immediately. Results appear in **Recent runs**, in **Activity**, and failed runs on **Alerts** and as a Windows notification.

## Settings, backup & the app

**Settings** (sidebar) has the add-ons, your projects folder, and the panel's own preferences and data. Nothing on it changes your servers, websites or projects.

- **Appearance.** Choose the **dark** (default) or **light** theme here, or with the **🌙/☀** button in the sidebar. The choice is saved for this PC (`.mcp-data/panel-settings.json`) and remembered in the browser, so a page never flashes the wrong theme. The console and terminals follow the theme too.
- **Health summary.** The Overview shows a card with an overall verdict and one line each for alerts, the fullest drive, the internet connection and running services. It reuses cached readings and refreshes every 30 seconds.
- **Export panel data.** Downloads every data file the panel keeps in `.mcp-data` (activity, history, settings and saved state) as one JSON file. Live services and their PIDs are left out, and logs are never included.
- **Restore.** Pick a backup and confirm; every file is validated before anything is written, then a timestamped safety copy of what was replaced is written to `.mcp-data` (`restore-backup-*.json`) so a bad restore can be undone by hand. The panel pauses its background monitors while restoring, so restart it afterwards to load the restored data and resume monitoring.

**Install as an app.** Open the panel in Chrome or Edge, then **Install** (or the install icon in the address bar). It opens in its own window and can be pinned to the Start menu or taskbar. After the first visit it keeps an offline shell, so the interface still opens with no connection; live data needs the panel running, as always.

## Safety

- The panel listens on localhost only. It refuses other host names, and refuses any write that doesn't come from its own pages.
- The browser can only name items from `projects.json` or the repo scan. It can never send a path, program or command line. Add-ons run inside the panel with your Windows account’s rights, so only install ones you trust.
- Error reports remove passwords and tokens before copying. Logs and Activity also remove Google OAuth tokens, client secrets, sign-in codes and upload session IDs.
