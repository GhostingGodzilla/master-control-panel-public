# MystNodes: what breaks and how to fix it

**Quick fix:** Master Control Panel → **MystNodes → Node** → **Fix it**. It takes about a minute and never touches your node identity or earnings.

## How it's put together

| Part | Where | Notes |
| --- | --- | --- |
| **MystNodes Launcher** (the app window) | Microsoft Store/MSIX package `com.flutter.mystnodes`, start ID `com.flutter.mystnodes_1v9z4e1wp9dzc!mystnodes` | Flutter app, v2.2.6. Starts with Windows (startup task). Installer copy: `Downloads\MystNodesLauncher.msix` |
| **The node** (`myst.exe`) | `%USERPROFILE%\.mystnodes-new-bin\myst.exe` | Started by the launcher with `--userspace`. The launcher downloads and auto-updates this file. |
| Node data | `%USERPROFILE%\.mysterium` | `config-mainnet.toml`, `keystore\` (identity), `mysterium-node.log` (+ 5 rotated `.gz` logs, ~6 hours each) |
| Local node API | `http://localhost:4050` | `/healthcheck`, `/services`, `/node/monitoring-status`; `POST /stop` stops the node. No password needed from this PC. |
| Node UI | `http://localhost:4449` | The node's own web page. |

**Never delete `.mysterium\keystore`.** It holds the node identity that your earnings belong to. Back it up before reinstalling Windows.

## Why it "stops working"

**`myst.exe` runs outside the Store app package.** Windows treats the launcher and the node as unrelated programs. So:

- Reinstalling or uninstalling the launcher **does not stop** a stuck `myst.exe`, or anything else that's holding the node's ports (4050, 4449).
- A new launcher then waits on that stuck state and never starts the node. Windows shows the launcher as "not responding".
- A **reboot** clears it, which is why it "magically" starts working later.

`Application stop requested` with no `Starting Mysterium Node` within a minute is the signature of an outage.

### Blank white launcher window

A different failure. Waiting and restarting Windows do **not** clear it. When Windows crashes, the launcher's settings file (`shared_preferences.json`, see Background) can be left full of zero bytes. The launcher can't read it, so its window stays blank white and it never starts `myst.exe`.

The panel now spots this as **Launcher settings damaged**, and Fix it (and Start) moves the damaged file aside before starting the launcher. The node identity is in `.mysterium`, not in this file, so it is never touched.

## What Fix it does

1. Closes the launcher (`taskkill /IM mystnodes.exe /F`, **without** `/T`, so the node isn't killed before step 2).
2. Asks the node to stop cleanly (`POST /stop`), waits up to 20 s.
3. Force-ends any leftover `myst.exe` or `myst_supervisor.exe`.
4. Checks ports **4050** and **4449** are free; if not, names the program holding them.
5. Runs `myst.exe version` to check the node program isn't missing or broken.
6. Checks the launcher's settings file. If it isn't valid JSON (for example all zero bytes after a crash), renames it to `shared_preferences.json.damaged-<time>` so the launcher starts with fresh settings. It is never deleted. A missing or empty file is left alone. Start does this check too.
7. Starts the launcher the way the Start menu does (`explorer.exe shell:AppsFolder\com.flutter.mystnodes_1v9z4e1wp9dzc!mystnodes`).
8. Waits up to 2 minutes for the node API, then up to 90 s for services to show `Running`.

Every run is written to `Master control panel\.mcp-data\logs\mystnodes-fix.log` (also on **MystNodes → Logs → MystNodes fix history**).

## If Fix it doesn't work

| Fix it says | Do this |
| --- | --- |
| "Port 4050/4449 is still in use by X" | Close X, or restart Windows. |
| "myst.exe would not stop" | Restart Windows. That always clears it. |
| "The node program did not run" | Rename `%USERPROFILE%\.mystnodes-new-bin` (e.g. to `.mystnodes-new-bin.old`), then Fix it again. The launcher downloads a fresh copy. Delete the old folder once the node is online. |
| "The launcher is open but has not started the node after 2 minutes" | Look at the launcher window. A welcome or terms screen: finish it (expected after its settings were moved aside). An update or download: leave it open 15–30 minutes, then Fix it again. Blank white or not responding: restart Windows, then Start. |
| "Moved it aside to shared_preferences.json.damaged-…" | The launcher starts with fresh settings and may show its first-run screens again. Finish them; the node starts after that. Delete the `.damaged-…` file once the node is online, or keep it; nothing reads it. |
| "The launcher's settings file … could not be moved aside" | Make sure the launcher is closed (tray icon or Task Manager), rename the file named in the message yourself, then Start. |
| "MystNodes Launcher is not installed" | Install `Downloads\MystNodesLauncher.msix` (double-click), or get it from mystnodes.com. Identity and settings in `.mysterium` are kept. |

**Order of escalation:** Fix it → wait 15–30 min and Fix it again → restart Windows → reinstall the launcher. Reinstalling stays last: on its own it never clears a stuck node. It does remove the launcher's own settings, so it would also clear a damaged settings file, but Fix it now handles that case without a reinstall.

## Doing it by hand (PowerShell)

```powershell
# 1. What's running, and does the node answer?
Get-Process mystnodes, myst, myst_supervisor -ErrorAction SilentlyContinue | Select-Object Id, ProcessName, StartTime
Invoke-RestMethod http://localhost:4050/healthcheck            # version + uptime when healthy
(Invoke-RestMethod http://localhost:4050/services) | Select-Object type, status

# 2. Clean restart
Stop-Process -Name mystnodes -Force -ErrorAction SilentlyContinue
try { Invoke-RestMethod -Method Post http://localhost:4050/stop -TimeoutSec 5 } catch {}
Start-Sleep 10
Stop-Process -Name myst, myst_supervisor -Force -ErrorAction SilentlyContinue
Get-NetTCPConnection -State Listen -LocalPort 4050, 4449 -ErrorAction SilentlyContinue   # should print nothing
Start-Process "shell:AppsFolder\com.flutter.mystnodes_1v9z4e1wp9dzc!mystnodes"

# 3. Did it come back? Look for "Starting Mysterium Node" and "Mysterium node started!"
Select-String -Path "$env:USERPROFILE\.mysterium\mysterium-node.log" -Pattern 'Starting Mysterium Node|node started|stop requested' | Select-Object -Last 5
```

## Reading the node log

About 97% of lines are `DBG`; the Node page hides them by default. These are **normal** and the panel greys them out:

- `netstack-provider … Failed to create TCP endpoint` / `Failed to connect to local server` / `Access to private IPv4 subnet is restricted`: a VPN user's destination refused or timed out. That's the user's traffic, not your node.
- `mysterium_morqa … invalid character 'T'`: Mysterium's quality server sent a bad reply. It's on their side and harmless unless it never stops.

Worth noticing: `Application stop requested`, `Good bye` (shutdown), `Starting Mysterium Node <version>` (start or auto-update), and any `FTL`/`PNC` line.

## Background

- The launcher's settings are in `%LOCALAPPDATA%\Packages\com.flutter.mystnodes_1v9z4e1wp9dzc\LocalCache\Roaming\com.mystnodes\MystNodes Launcher\shared_preferences.json`. `last_notified_recovery_after_long_offline` records the last recovery it noticed. It holds launcher preferences only, not the node identity. When the file can't be read as JSON, the launcher opens to a blank white window; see "Blank white launcher window" above. The panel's path to it is `mystnodes.launcherData` in `projects.json`.
- The package declares a Windows service (`myst-launcher-svc.exe`) but it's not installed. The node runs fine without it in `--userspace` mode.
