# Lighthouse Media Center

Lighthouse Media Center is an offline presentation app for Windows and macOS. Studio controls the show and Kiosk renders it full-screen on the chosen audience display.

## Run from source

Install Node.js, npm, the stable Rust toolchain, and the [Tauri desktop prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.

```sh
npm ci
npm run tauri dev
```

To package the app on the current platform, run `npm run tauri build`. On macOS, `npm run tauri build -- --bundles app` creates an application bundle. On Windows, `npm run tauri build -- --bundles nsis` creates a setup executable. Tauri writes bundles under `src-tauri/target/`.

`npm run dev` offers a browser preview for frontend development. It opens Kiosk as a popup. Browser media selections are available for the current session. Use the desktop app for full-screen monitor placement and persistent media sources.

## Build checks and releases

Pushes to `main` and pull requests build the desktop app and run the frontend and Rust tests on Windows and macOS. Windows also installs the generated setup executable and exercises Studio and Kiosk.

To publish a release, choose **Run workflow** under **Actions → Publish desktop release**. Select the branch and choose the version bump (**patch**, **minor**, or **major**). The workflow increments the higher of the latest stable version tag and the version in `src-tauri/tauri.conf.json`. A patch bump from `0.1.0` builds `0.1.1` on both platforms. After the builds and tests pass, the workflow tags the selected commit and publishes the Windows x64 installer and notarized macOS disk image for Intel and Apple silicon.

Pushing a stable version tag that matches the version in `src-tauri/tauri.conf.json` also starts the workflow.

On Windows, the setup executable includes the WebView2 runtime so first-time installation works offline.

On macOS, download `Lighthouse-Media-Center-macOS-universal.dmg` for the first installation, open it, and drag **Lighthouse Media Center** into **Applications**. Studio uses the signed `.app.tar.gz` for automatic updates.

Studio checks for a newer stable GitHub release at startup. Choose **Install and restart** to download and verify the update. **Skip this version** remembers your choice across workspaces and launches. Automatic prompts resume when a newer release is available. To install a skipped release, choose **Check for Updates…** from the **Lighthouse Media Center** menu on macOS or the **Help** menu in Studio on Windows. An offline launch opens Studio as usual.

Release builds also publish a signed updater package for each platform and a `latest.json` manifest. Before publishing the first updater-enabled release, set the repository Actions secret `TAURI_SIGNING_PRIVATE_KEY` to the contents of the private key matching `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`. The current release key uses an empty password. Keep a secure backup of that key for future releases. Users on an older build need to install an updater-enabled release manually once.

For macOS release signing, set the `APPLE_TEAM_ID` repository Actions variable and these repository Actions secrets.

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded password-protected `.p12` export of the Developer ID Application certificate and private key |
| `APPLE_CERTIFICATE_PASSWORD` | Password for the `.p12` export |
| `APPLE_ID` | Apple Account email for the developer team |
| `LIGHTHOUSE_NOTARIZATION_PASSWORD` | Lighthouse's app-specific password for that Apple Account |

## Present

On macOS, use **Command (⌘)** for each **Ctrl** shortcut below.

Press **Ctrl+Shift+P** or click the keyboard icon beside **Settings** to open the **Action panel**. Search by action name or shortcut, use **↑** and **↓** to select an action, and press **Enter** to run it. Choose **Shortcuts** to see keyboard controls by context. Press **Escape** to close the panel.

Hold **Option** on macOS or **Alt** on Windows and press **1** for **Cue List**, **2** for **Media**, **3** for **Bible lookup**, or **4** for **Slides**. In **Add cue**, use the same numbers **2–4** to switch sources.

Open **Kiosk history** with **Ctrl+K** to see what the Kiosk has shown in this session, newest first. Search by title, item type, or slide and verse text. Double-click a result to send it to Kiosk again. Each item appears once with the time it was last shown. The history clears when the app exits.

1. At the top of the left pane, select an audience display and click **Launch Kiosk**. With one display, Kiosk opens in a movable, resizable window. With multiple displays, it opens full-screen on the selected display.
2. Choose a playlist and click a cue in **Cue List** to see it in **Preview**. When **Cue List** becomes active, focus moves to the queued cue. Use **↑** and **↓** to move one row, **Page Up** and **Page Down** to move by a screenful, and **Home** and **End** to jump to the first and last visible rows. Press **Ctrl+↑** or **Ctrl+↓** (also **⌘+↑** or **⌘+↓** on Mac) to move it one position within its playlist or slide set. **Previous** and **Next** beside the tabs move the queued selection without changing the current audience output.
3. In **Cue List**, press **Ctrl+Enter** or click **Go live** to play the selected cue on Kiosk and queue the next item. With **Auto play** checked in **Cue List**, the next cue goes live two seconds after audio or video finishes. Images, slides, and Bible verses stay on screen for seven seconds each, including the two-second delay. Playback stops at the last cue. Nested playlists play in order, depth first. Groups can be expanded or collapsed independently of that order.
4. Open **Media**, **Bible lookup**, or **Slides** and type in the focused search field. Press **↓** to enter the results. Double-click a folder, library, Bible book, chapter, or slide set to open it, or select it and press **Enter**. Select a file, verse, or slide to preview it in **Preview**. Media searches all libraries from the top level, or the current folder and its subfolders when a folder is open. Drag a result onto **Preview** to preview it or onto **Live** to present it. With focus in the results, use **↑**, **↓**, **Page Up**, **Page Down**, **Home**, and **End** to select a result. Press **Ctrl+Enter** to send it live. You can also double-click the result, click **Go live**, or use its **Send to Kiosk** icon without advancing the cue list. Open **Add cue** in **Cue List** to browse media, saved slides, or Bible verses and add a cue to the current playlist. Use **Add cue here** in a nested playlist to add there. Press **Ctrl+M**, **Ctrl+B**, or **Ctrl+T** to open those tabs.
5. When video or audio is live, use the playback controls beneath the previews to play, pause, stop and rewind, seek, or skip 10 seconds in either direction. For a Bible verse, **Previous verse** and **Next verse** beneath the previews change the displayed verse without advancing the playlist. The vertical Kiosk volume and mute controls beside **Preview** are available before and during playback, including when a text or Bible verse cue is live.
6. Click **Blackout** in the bottom-right corner of **Live**, or press **Ctrl+Shift+B** in Studio. The audience sees the configured Kiosk background, or a black screen if no image is set. Audio continues during Blackout. Press **Escape** in the Kiosk to close it.

Use the **Kiosk background** image button at the bottom of the left pane to choose a PNG, JPEG, or WebP image. Studio saves a copy and shows it behind audio cues, when no cue is live, and during Blackout. During audio playback, animated equalizer bars appear over the image. **Remove image** restores the black background.

Use the sidebar toggle at the top left to collapse or expand the playlists. Kiosk controls and Settings stay available in the collapsed pane. Studio opens with an empty cue list. Use **Add cue** to build and present a draft. Choose **Save** and enter a name to keep it in the sidebar. Open a saved playlist to edit it, then choose **Save** and confirm to update it. The pencil in **Cue List** edits its name. **Remove all** clears the working list, and **New playlist** starts another draft. The sidebar trash button deletes a saved playlist.

In **Slides**, choose **New library**, double-click it, and choose **New text slide**. The caption names the slide. If you leave it blank, the first text entry supplies the caption and its first line supplies the name. Switch between **List view** and **Mosaic view** to browse saved slides. Each library has rename and delete buttons. Double-click a saved slide name to open its individual slides. Click an individual slide to preview it in **Preview**, or double-click it to send it to **Live**. The edit and delete buttons apply to the whole set. Deleting a library also deletes its saved slides and sublibraries. The **Previous slide** and **Next slide** buttons beneath the previews navigate a set sent directly. To create a one-off cue, open **Add cue** in **Cue List** and select **One-off text slide**.

To import a presentation, open a library in **Slides** and choose **Import text file**. Select a UTF-8 `.txt` file, edit the presentation name if desired, review the slides, and click **Import**. The name defaults to the filename without `.txt`. Leave a blank line between slides. Consecutive lines of text appear on the same slide with their line breaks preserved. Multiple blank lines count as one separator, and `//` is imported as text.

Choose a background for all text slides from the **Background** dropdown in **Slides**. It shows thumbnails for built-in themes and imported images. Import PNG, JPEG, or WebP images under **Settings → Backgrounds**. Imported images appear in the theme pickers under **Settings → Slides** and **Settings → Bible**, where you can set separate defaults for text slides and Bible verses.

In the **Media** tab, choose **Add folder** to add a top-level library. Double-click the library to see its immediate subfolders and supported media files. Click a subfolder to open it and use the breadcrumb to return to a parent folder. To remove a library, click the trash icon on its row under **Media sources**, then confirm. Switch between list and tile views, filter by **Movies**, **Audio**, or **Images**, and use the icon beside a file to send it to Kiosk. Use **Open file** for a file outside your sources. Select a PNG, JPEG, or WebP image to preview it. Choose **Go live** to show the whole image on the audience screen, or add it to a playlist with **Add cue**. The app keeps references to the original files. For cross-platform playback, start with H.264/AAC video in MP4 and MP3 or WAV audio. Additional codecs depend on the system WebView.

Change the interface language under **Settings → General → Language**. Choose **English** or **Magyar** (Hungarian). The app remembers your choice.

Playlists and Bible settings are saved locally. In **Bible lookup**, choose a translation and type a reference such as `1 Pet 2:24`. Book, chapter, and verse suggestions narrow as you type. A single match fills in automatically. Use Backspace to remove a segment. The results highlight the searched verse and fill the panel with nearby verses. Click a verse or use the up and down arrows to choose which one to cue. The list scrolls as the selection moves past the visible verses. In the search field, type `/` to start a fresh verse-text search or `@` to start a fresh reference lookup. Both shortcuts clear the field and keep it focused. Search ranks exact phrases first and can find partial words and common typos.

Open **Settings → Bible → Available translations** to choose which translations appear in **Bible lookup** and set the default. Under **Download translations**, use the download icon beside a translation in the [GitHub catalog](https://github.com/moroczr/verse-database) to make it available offline. Downloaded translations are shared between workspaces. The remove icon deletes the local copy when no other workspace has it enabled. Saved cues keep their translation IDs. Bible lookup and translation downloads require the desktop app.

## Workspaces

On first launch, choose your interface language and name your workspace. If you already have a saved workspace, the name applies to your existing data. Use **Workspaces** above **Playlists** in the left sidebar to create, rename, or delete a workspace. To switch, select a workspace and choose **Switch workspace**. Creating a workspace makes it current. Each workspace has its own media sources, playlists, slides, Kiosk display and background, fade setting, slide appearance, and Bible translation choices.

Choose **Export current workspace** to save a **.lhworkspace** file. Enable **Pack media files with the workspace** to include the supported media in your source folders and the files used by media cues. On import, Lighthouse creates a new named workspace and extracts packed media to its own folder under the app data directory. The imported playlists and sources use paths in that folder. If the archive only has references, Lighthouse keeps the references whose files or folders exist on the receiving computer.

Exports include only the translations enabled in the workspace. On import, Lighthouse reuses installed translations or downloads missing editions to the shared Bible library. The archive includes a copy for offline imports and local editions. To start using the imported workspace, select it under **Settings → Workspace** and choose **Switch workspace**.
