# AI Video Manager

Sidebar → **Video Manager** (`http://127.0.0.1:38761/video`). It watches a folder (Settings → Add-ons → Video Manager; `Videos\To upload` unless you choose another), processes finished videos on this PC, and uploads them to YouTube only after a dry run and your approval. Original videos are never changed.

Pages: **Dashboard**, **Video editor**, **YouTube uploader**, **Gaming highlights**, **YouTube Shorts**, **Thumbnails**, **Meeting summaries**, **Upload history**, **AI models**, **Video settings**.

## What it needs

| Component | Needed for |
| --- | --- |
| FFmpeg and ffprobe | Everything: reading videos, silences, loudness, edits, Shorts, thumbnails |
| Python 3 with faster-whisper, PySceneDetect and OpenCV | Transcripts and subtitles, scene scoring, face-aware crops, scored thumbnails |
| An NVIDIA graphics card (optional) | Faster encoding and transcription. Without one, both run on the processor. |
| Ollama (optional) | AI titles, descriptions, chapters and meeting summaries |

**Video settings → Dependencies** shows what was found on your PC. A step whose program is missing waits with a setup hint; after installing it, click **Check again** and waiting steps continue on their own.

## Set up (run these yourself)

The panel never installs software or starts model servers. Faster Whisper can download its selected model only after you explicitly enable **Allow model download**. **Video settings → Dependencies** shows these commands with Copy buttons.

1. **FFmpeg with NVENC:** `winget install --id Gyan.FFmpeg -e`. The panel also finds the WinGet copy without a restart.
2. **Python 3.12:** `winget install --id Python.Python.3.12 -e`
3. **Python packages in the panel's own environment** (no system-wide changes):
   ```powershell
   py -3.12 -m venv ".mcp-data\video\venv"
   & ".mcp-data\video\venv\Scripts\python.exe" -m pip install --upgrade pip
   & ".mcp-data\video\venv\Scripts\python.exe" -m pip install faster-whisper scenedetect opencv-python-headless
   & ".mcp-data\video\venv\Scripts\python.exe" -m pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"
   ```
   The last line adds the CUDA 12 and cuDNN 9 libraries that Faster Whisper (CTranslate2) needs to use an NVIDIA card. The worker adds their folders for its own process only. Without them, transcription runs on the CPU.
4. Click **Check again**, then optionally **Test NVENC** (encodes 1 second of a test pattern).
5. **Faster Whisper model:** on **AI models**, choose a model (`large-v3-turbo` is the default and fits easily in 10 GB) and turn on **Allow model download** for the first transcription. Models are stored in `.mcp-data\video\models`. Turn the switch off again afterwards if you like; downloaded models keep working.
6. **Ollama (optional):** open Ollama yourself, run `ollama pull qwen2.5:7b-instruct` (or another 7–8B instruct model), then on **AI models** turn on **Use Ollama**, pick the model and click **Check Ollama**. The panel never starts Ollama, downloads models or loads them on its own. Turbo still unloads Ollama models while gaming.

Program paths can also be set in the `video` block of `projects.json` (`ffmpeg`, `ffprobe`, `python`), followed by a panel restart. The watch and output folders are set there too (`watchFolder`, `outputFolder`); the output folder may not be inside the watch folder.

## YouTube uploads: activation

1. In [Google Cloud Console](https://console.cloud.google.com/): create a project, enable **YouTube Data API v3**, configure the **OAuth consent screen** (External, add your Google account as a test user), and create an OAuth client of type **Desktop app**.
2. On **YouTube uploader**, paste the client ID and secret and click **Save client**. They are encrypted with Windows DPAPI in `.mcp-data\video-secrets.dpapi`, are never shown again, and are not part of panel backups.
3. Click **Connect YouTube** and finish the Google sign-in within 10 minutes. The panel uses PKCE and a single-use state; the redirect is `http://127.0.0.1:38761/api/video/youtube/callback` (loopback, allowed for Desktop clients).
4. Prepare a video's details, click **Dry run** (nothing is sent; it shows the exact request), then **Approve**.
5. Real uploads are **off** until you click **Allow real uploads…** and type `ENABLE REAL UPLOADS`. Then **Upload to YouTube**.

Rules the backend enforces (the browser cannot bypass them):

- `status.privacyStatus` is always sent. The default is **unlisted**; **private** is the other profile default. **Public** can only be chosen per video and needs `PUBLISH PUBLICLY` typed at approval.
- The approval is bound to a hash of everything YouTube would receive (file content, size, title, description, tags, category, language, visibility, audience, disclosures, thumbnail, captions and YouTube connection) and signed with a key in the DPAPI vault. Content hashes are checked again inside the queued upload, including for derived videos and attachments. Any change invalidates the approval; a restored or hand-edited data file cannot approve an upload. Approvals expire after 7 days and allow one upload.
- After upload, the visibility YouTube reports is compared with the request. A difference is shown in **Upload history** and **Alerts**; the panel never changes it.
- A file already uploaded is blocked unless you tick **Upload again anyway** (and run the dry run and approval again).
- Uploads are resumable: the session URI is kept in the DPAPI vault, uploads pause while gaming and continue from the same byte, and 5xx and network errors are retried with exponential backoff. Repeated responses that make no progress also consume the retry budget. Quota or permission errors stop with an explanation.
- Cancelling retains the upload session because cancellation can race the final response. **Upload history → Check upload session** recovers a completed video without uploading another copy, or lets you close a confirmed incomplete session. An expired session requires checking YouTube Studio and typing **CHECKED YOUTUBE STUDIO** before closing it and approving another upload. Expiration does not prove whether the previous attempt completed.
- Upload completion is saved to disk before the recovery session is removed and before optional thumbnail/caption work. A restart after completion cannot create another copy. Switching off real uploads, withdrawing approval or changing the connection stops active network writes. Pause or cancel an upload before editing its files or details.
- Shorts custom thumbnails are deferred until processing finishes, as required by [thumbnails.set](https://developers.google.com/youtube/v3/docs/thumbnails/set). After checking YouTube Studio, **Apply approved thumbnail** in history asks for **PROCESSING COMPLETE** and queues only the originally approved image. Its bytes and account connection are checked again; permission expires after seven days. Failed normal-video thumbnails can be retried there too. This action never uploads the video again.

### YouTube API restrictions (verified 29 Nov 2026)

From Google's [revision history](https://developers.google.com/youtube/v3/revision_history) and [videos.insert reference](https://developers.google.com/youtube/v3/docs/videos/insert):

- **Unlisted is not blocked.** Since 2 Nov 2026, videos uploaded from unverified API projects are no longer locked to private, so unlisted works without Google's audit. If `privacyStatus` is left out, the video defaults to **public**, which is why it is always sent.
- **Quota:** `videos.insert` allows **100 calls a day** in its own quota bucket (since 1 Jun 2026). More needs Google's quota extension form. `thumbnails.set` costs 50 and `captions.insert` 400 of the standard 10,000 daily units.
- **Scopes:** `youtube.upload` covers uploads and thumbnails. `captions.insert` needs `youtube.force-ssl`, which is requested only when **Upload captions** is on in Video settings (then reconnect).
- **Testing-mode consent screen:** only listed test users can sign in, and the sign-in expires after 7 days (the panel says when to reconnect).
- **Thumbnails:** custom thumbnails need a channel with intermediate features (phone verification in YouTube Studio). The limit is 50 MB (raised from 2 MB on 14 Sep 2026); Shorts accept custom thumbnails after processing since 3 Nov 2026. The panel renders 1280×720 JPEGs well under the limit.
- **Shorts:** there is no API switch. YouTube treats vertical or square videos up to 3 minutes as Shorts.
- **Paid placement:** since 16 Nov 2026 the API no longer assumes "no paid promotion", so the panel always sends your answer.
- Max file size 256 GB; titles up to 100 characters and descriptions up to 5,000 bytes, without `<` or `>`.

## What each feature does

| Feature | How | Page |
| --- | --- | --- |
| Finished-file detection | Size and modified time unchanged for 45 s across two scans, a Windows writer-sharing check, then ffprobe must read it. These are heuristics, not an OS guarantee that recording has finished. A 3-sample fingerprint finds candidate copies and renames; a full streaming SHA-256 confirms duplicates before processing is skipped. | Dashboard |
| Subtitles | Faster Whisper (CUDA float16, or CPU int8) with word timestamps → SRT and VTT in the output folder. Edits, reels and Shorts get companion subtitles rebuilt from kept words and retimed to their output timelines. The uploader rejects captions for a different timeline. | Editor, Meetings |
| Titles and descriptions | Ollama reads the transcript in parts and suggests titles, a description and tags; you pick what to use. Chapters snap to where speech starts. | Uploader |
| Chapters without AI | A chapter after each long pause, named with the first words spoken there. YouTube rules (first at 0:00, at least 3, each at least 10 s) are applied. | Uploader |
| Long silences | FFmpeg `silencedetect` → proposed cuts with padding and a confidence. | Editor |
| Loudness normalisation | Two-pass EBU R128 `loudnorm` measured on exactly the audio that is kept (−14 LUFS by default, −16 for meetings). | Editor |
| Background noise | High-pass at 80 Hz and FFT noise reduction (`afftdn`), light/medium/strong. | Editor |
| Unnecessary footage | PySceneDetect `ContentDetector` scenes (decoded with its OpenCV backend), plus motion and brightness measured from small grey FFmpeg frames at 2 per second (NumPy): blank, static or repeated scenes become uncertain cuts. | Editor |
| Meeting summaries | Ollama writes a summary, decisions and action items. Each must quote the transcript or it is dropped; owners and due dates are kept only when the quote names them. Also saved as Markdown. | Meetings |
| Highlights | Each second scored from loudness jumps, motion above the video's typical level, and scene-change bursts. Every candidate lists its reasons and a "strong signal / possible / weak signal" label. Selected clips render to a reel. | Highlights |
| Shorts | 1080×1920, up to 180 s, cropped around faces found by OpenCV (or centred, or your position), optional burned-in subtitles. | Shorts |
| Thumbnails | 36 frames scored by sharpness, colour, exposure and faces (OpenCV), the best 6 kept; without OpenCV, 6 evenly spaced frames. Text overlay with live preview, rendered by FFmpeg (Arial Bold). | Thumbnails |

**Not possible:** recognising kills, deaths or objectives. That needs a model trained for each game; audio peaks and scene changes cannot tell a kill from other action, so the panel shows why each moment scored instead of guessing.

## Queue, limits and safety

- Jobs, settings, profiles and history are saved in `.mcp-data\video-manager.json` (included in Settings → Export). A job that was running when the panel stopped starts again; uploads resume. Export and restore clear upload approvals, account connection flags and the real-upload switch, cancel pending video uploads and restore the queue paused. The DPAPI credential file, videos and transcripts are excluded.
- Failed steps retry with backoff (30 s, 1 min, …; 2 retries by default), then fail with an alert. Missing tools make a job **wait** instead of failing.
- One job at a time by default (up to 3). CUDA work (Whisper, Ollama) never runs next to an NVENC encode, so the graphics card is not overloaded.
- Programs run hidden, without a shell, at below-normal priority, with 8 CPU threads. FFmpeg decoding/filtering, OpenCV and Faster Whisper receive thread limits. A watchdog samples memory for each owned process tree every 15 seconds and stops it if it exceeds 12 GB (settings); this is a sampled watchdog, not a hard Windows memory allocation limit. Ollama receives a CPU thread hint but runs in an independently started server, whose memory is outside this watchdog.
- Renders check free space first (keeping 10 GB free by default) and write a temporary file that is renamed only when complete.
- **Pause while gaming:** while Turbo is on or a game Turbo knows is running, running steps stop and wait. They restart from the beginning of the step; uploads continue from the same byte. Notifications are held until you stop playing.
- **Stop panel** refuses while a video job runs. Pause the queue (Dashboard) first.
- Junctions are resolved before output writes/deletes; output and data locations cannot overlap the watch folder. Replacing a source cancels old jobs and clears obsolete transcripts, cuts and suggestions while keeping earlier output files. Source and output playback use separate players so cut-review timecodes stay on the original timeline.

## Not tested with real media yet

Automated tests cover the queue, uploads, approvals and file safety with made-up files. These parts have not been run with real videos or a real Google account yet, so check their results:

- Real FFmpeg runs: silence detection, loudness passes, renders with NVENC, Shorts crops with subtitles, thumbnail text rendering.
- `scripts/video_worker.py`: Faster Whisper on CUDA, PySceneDetect scene lists and OpenCV scoring are untested.
- Ollama answers from a real model.
- Google sign-in, a real resumable upload, thumbnail and caption upload.
- Browser playback of previews, the timeline and the thumbnail overlay preview.
