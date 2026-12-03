# Master Control Panel

One local website for your Windows PC and your projects: hardware and health, updates, game mode, git repos, logs, scheduled tasks and alerts. It finds your hardware, games and projects on its own, and extra features come as add-ons you switch on only if you want them.

It runs on your PC only (<http://localhost:38761>) and has no account.

## Install

You need Windows 10 or 11 and [Node.js](https://nodejs.org/) 22 or newer.

1. Download this folder and put it where you want to keep it.
2. Double-click **Start Master Control Panel.cmd**.

Your browser opens the panel. The first page lists what it found on your PC and the add-ons that match. There is nothing else to install.

Closing the browser keeps the panel running; **Stop panel** in the sidebar stops it. To start it with Windows, open **My PC → Checks & notification settings** and tick **Run the panel silently at Windows sign-in**.

## What is included

| Page | What it does |
| --- | --- |
| **Overview** | Your PC's parts, alerts, internet and services at a glance. |
| **My PC** | Specs, temperatures, performance, crashes and bluescreens, network, disk space, program and driver updates, startup programs, and removing pre-installed Windows apps. |
| **Turbo** | Game mode: your game gets priority, background apps are slowed, and everything is put back afterwards. Finds games from Steam, Epic, Xbox, EA, Riot, Ubisoft and GOG. |
| **GitLab & repos** | Every git repo in your projects folder, with safe updates from GitLab or GitHub. |
| **Daily Hub** | Tasks, notes and a focus timer. |
| **Alerts, Scheduled tasks, Activity, Log search** | What needs attention, what runs on its own, and what happened. |

[The guide](docs/GUIDE.md) explains each part.

## Add-ons

Open **Settings → Add-ons**, switch on the ones you want, and press **Restart panel**. Add-ons that are off are not loaded at all.

<!-- add-ons -->
| Add-on | What it does | Needs |
| --- | --- | --- |
| Anime | Copies your Crunchyroll watch history to your MyAnimeList list. You review every change before it is sent. | A free MyAnimeList API client ID and your own sign-in. Setup steps are on its page. |
| Counter-Strike | Saved servers with one-click connect, match nights, a match log and config comparison. | Nothing else |
| Websites | Start and stop Apache and MySQL from XAMPP, check local sites, back up databases and group PHP errors. | XAMPP for the Apache and MySQL buttons. It is found automatically. |
| MystNodes | Keeps a MystNodes (Mysterium) node online, shows its earnings and fixes it when the launcher gets stuck. | The MystNodes Launcher for Windows. |
| AI coding | Ask Codex or Claude Code about your projects with the sign-in you already have, or chat with a local Ollama model. | Codex, Claude Code or Ollama. Nothing is installed for you. |
| Video Manager | Watches a folder for finished videos, then makes subtitles, cuts, Shorts and thumbnails on this PC. Uploads to YouTube only after a dry run and your approval. | FFmpeg. Subtitles and some tools also need Python. Its settings page checks what you have. |
<!-- end -->

To install another add-on, copy its folder into `addons`. An add-on is a program that runs with your Windows account's rights, so only install ones you trust. [Make your own](docs/ADDONS.md).

## Add your own projects

Optional: copy `projects.example.json` to `projects.json` to give your projects pages with Start and Stop buttons, logs and links. [How it works](docs/PROJECTS.md).

## Privacy and safety

- The panel listens on this PC only, and refuses requests that don't come from its own pages.
- Your settings and history stay in the `.mcp-data` folder. Nothing is sent to the makers of the panel.
- It contacts the internet for what its pages show: program updates (winget), the newest graphics driver (NVIDIA), your git servers, and a ping to 1.1.1.1 once a minute to measure your connection. Add-ons contact the services they are for.
- Nothing is installed, updated or deleted until you press the button for it.

## Develop

```sh
npm run check      # syntax of every script, then the tests
npm run check:ui   # opens every page in a hidden browser and reports errors
npm start          # run in the foreground
```

## Licence

Free for personal and other noncommercial use. You may change it and share it, as long as you pass on the licence and its copyright notice. You may not sell it or use it for business.

It comes as is, without any warranty. You use it at your own risk, and the author is not liable for any damage or loss. This is a summary; the full terms are in [LICENSE](LICENSE) (PolyForm Noncommercial 1.0.0).
