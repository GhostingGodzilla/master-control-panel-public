# Crunchyroll → MyAnimeList

Open **Anime** in the panel, or <http://localhost:38761/anime>. The destination is the MyAnimeList account you connect. Enter its name in Settings → Add-ons → Anime to reject any other account.

The tracker reads the selected Crunchyroll profile’s account history, so the source includes episodes watched through TV, console, phone and tablet apps. It does not need playback in the PC browser. Scheduled checks need this PC awake and the panel running; closing the panel’s browser tab is fine.

## Connect once

1. Sign in at Crunchyroll in your browser. On **Anime → Connect your watch history**, follow the instructions to enter your `etp_rt` session value in the local password field. Do not put it in chat, screenshots or source files.
2. Confirm the Crunchyroll profile you use on your other devices. Profiles have separate histories. Changing profiles disables sync and clears the tracker’s saved history and matches.
3. In [MAL API settings](https://myanimelist.net/apiconfig), create an application named **Master Control Panel**, with App Type **other** and purpose **hobbyist**. Copy the exact **App Redirect URL** displayed in the panel into the registration.
4. Paste its Client ID into the panel and choose **Authorize MyAnimeList**. Sign in to your account, grant access, and return to the panel automatically.
5. Leave **Find matching anime automatically** checked. Choose **Preview list updates** to read your history, find clear matches and see the planned changes without writing to MAL. **Find anime matches** also resolves history without changing your MAL list.
6. Enable **Automatically track watching and completed anime**. Choose a 15, 30, 60 or 180 minute interval. **Sync anime now** checks immediately. Each check discovers newly watched seasons, matches clear entries and updates existing matches.

Both shows you are currently watching and shows you have completed are tracked. A show is **Watching** while its finished episode count is below the MAL entry's known total. It becomes **Completed** when that total is reached. An airing show with an unknown total stays **Watching**. Only episodes Crunchyroll explicitly records as finished advance the count.

When registering MAL, keep the same panel hostname throughout authorization: `localhost` and `127.0.0.1` are different redirect addresses. Use the address shown by the panel.

## How progress is counted

- Only history entries explicitly marked fully watched by Crunchyroll count. Starting an episode is not enough.
- Automatic matching uses the [MAL-Sync Crunchyroll catalog](https://github.com/MALSync/MALSync/blob/master/src/pages-chibi/implementations/Crunchyroll/catalog.json), its public episode rules and MyAnimeList metadata. Season-specific rules account for different season names, split parts and absolute episode numbering. Clear matches are saved automatically; ambiguous matches are shown for review and do not write to MAL.
- Dubbed and subtitled versions with compatible mappings contribute to the same MAL progress, with one update per MAL entry. One Crunchyroll season may map to several MAL parts, each with its own episode range.
- A manual match remains an override. Contradictory automatic evidence or impossible numbering is reported for review. You can correct a match through **Choose MyAnimeList entry** or **Change match**.
- Episode progress advances through consecutive finished episode numbers, starting after the progress already recorded on MAL. Gaps remain pending. Fractional episode numbers are not automatically converted into ordinary episodes.
- The match’s starting episode handles absolute numbering: if Crunchyroll uses 13–24 for a season whose MAL entry uses 1–12, set the starting episode to **13**.
- Existing MAL episode counts never decrease. Ratings, dates, notes and other list fields are preserved. The tracker adds or advances matched entries and can mark an entry completed when all its episodes have been reached. It does not delete MAL entries.
- A failed or incomplete history download does not trigger MAL writes. A failed update remains visible in the tracker; already successful updates are safe to retry.

## Access and reliability

MyAnimeList uses its [official OAuth/API](https://myanimelist.net/apiconfig/references/authorization). Crunchyroll has no supported public history API for this connector. Its history access uses an unofficial session-based API, also used by [CrunchyExporter](https://github.com/ruflas/CrunchyExporter). That project warns that automated access may conflict with Crunchyroll’s terms. API changes, access refusals or expired sessions can interrupt tracking. There is no paid plan or cloud AI dependency.

Account secrets are encrypted for the current Windows user with DPAPI and kept in a separate vault under `.mcp-data`. The status API never returns tokens or the session cookie. The vault is excluded from the panel’s JSON backup/export. Reconnecting may be necessary after moving to another PC or Windows account. The profile URL alone does not grant permission to update MAL; initial account authorization is required.

The page reports whether automatic tracking is on, matched seasons, seasons awaiting a reliable match, history checks, sync errors and recent activity. Preview separates changes from entries already up to date and entries needing review. New public metadata is checked again on later runs so new shows can become eligible automatically. **Disconnect** turns automatic sync off. Disconnecting the tracker does not change already saved MAL entries.

## Verification

`npm run check` checks the connector, page and API integration. `npm run check:anime-ui` runs the page in an isolated headless browser, checking setup, profile selection, season matching and desktop/mobile layout. Automated tests use fake provider responses and never change real Crunchyroll or MAL accounts. A live end-to-end check requires connecting the accounts and matching an actual season in the local page.
