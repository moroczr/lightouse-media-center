"""Exercise the installed app on a disposable Windows desktop."""

from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import urlopen
import winreg

import imageio_ffmpeg
import win32api
import win32con
import win32gui
from playwright.sync_api import Error as PlaywrightError, expect, sync_playwright
from pywinauto import Desktop
from pywinauto.keyboard import send_keys


def create_clip(folder):
    clip = folder / "Próba clip.mp4"
    subprocess.run([
        imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10",
        "-f", "lavfi", "-i", "sine=frequency=440", "-t", "60",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
        "-movflags", "+faststart", str(clip),
    ], check=True)
    return clip


@contextmanager
def webview_policy(executable, setting, value):
    path = rf"SOFTWARE\Policies\Microsoft\Edge\WebView2\{setting}"
    access = winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE | winreg.KEY_WOW64_64KEY
    with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, path, 0, access) as key:
        name = executable.name
        try:
            previous = winreg.QueryValueEx(key, name)
        except FileNotFoundError:
            previous = None
        winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
        try:
            yield
        finally:
            if previous is None:
                winreg.DeleteValue(key, name)
            else:
                data, kind = previous
                winreg.SetValueEx(key, name, 0, kind, data)


def wait_for_webview(app, endpoint):
    deadline = time.monotonic() + 45
    last_result = "no reply"
    while time.monotonic() < deadline:
        if app.poll() is not None:
            raise RuntimeError(f"Studio exited during startup with code {app.returncode}")
        try:
            with urlopen(f"{endpoint}/json/list", timeout=1) as response:
                targets = json.load(response)
                if any(target["type"] == "page" for target in targets):
                    return
                last_result = f"endpoint responded with {len(targets)} targets and no page"
        except (URLError, TimeoutError) as error:
            last_result = str(error)
        time.sleep(0.25)
    raise TimeoutError(f"Studio did not expose a WebView2 page at {endpoint} within 45 seconds ({last_result})")


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def rehearse(context, studio, pid, clip):
    studio.add_locator_handler(
        studio.get_by_role("dialog", name="Update available", exact=True),
        lambda dialog: button(dialog, "Skip this version").click(),
    )
    launch = button(studio, "Launch Kiosk")
    name = studio.get_by_role("textbox", name="Workspace name")
    expect(name.or_(launch)).to_be_visible()
    if name.is_visible():
        name.fill("Test workspace")
        button(studio, "Create").click()
    expect(launch).to_be_enabled()
    display = studio.get_by_role("combobox", name="Kiosk display")
    options = display.locator("option")
    multiple_displays = options.count() > 1
    if multiple_displays:
        target = options.filter(has_not_text="(Studio)").first.get_attribute("value")
        display.select_option(value=target)
    selected_device = display.input_value().rsplit(":", 2)[0]

    with context.expect_page(timeout=30000) as opened:
        launch.click()
    kiosk = opened.value
    expect(kiosk.locator(".audience--output")).to_be_visible()

    # Compare the native window to the display chosen in Studio.
    expect(button(studio, "Close Kiosk")).to_be_enabled()
    window = Desktop(backend="win32").window(process=pid, title="Lighthouse Media Center Kiosk")
    window.wait("visible", timeout=15)
    monitor = win32api.GetMonitorInfo(win32api.MonitorFromWindow(window.handle))
    assert monitor["Device"] == selected_device, (selected_device, monitor)
    bounds = win32gui.GetWindowRect(window.handle)
    if multiple_displays:
        assert bounds == monitor["Monitor"], (bounds, monitor)
        # Send physical keyboard input without first activating Studio via Playwright.
        send_keys("^+b", vk_packet=False)
        expect(kiosk.locator(".slide-blackout")).to_be_visible()
        send_keys("^+b", vk_packet=False)
        expect(kiosk.locator(".slide-blackout")).to_have_count(0)
        print("Verified full-screen Kiosk on the selected external display.")
    else:
        assert bounds != monitor["Monitor"], (bounds, monitor)
        print("Verified windowed Kiosk on the single runner display.")

    button(studio, "Add cue").click()
    button(studio, "One-off text slide").click()
    studio.get_by_label("Caption (optional)").fill("Welcome")
    studio.get_by_label("Slide 1", exact=True).fill("Windows rehearsal")
    button(studio, "Add to playlist").click()
    cue = studio.get_by_title("Cue Welcome (double-click to go live)", exact=True)
    Desktop(backend="win32").window(process=pid, title="Lighthouse Media Center").set_focus()
    cue.click()
    # Ctrl+M verifies keyboard input reached Studio after both native reload shortcuts.
    send_keys("{F5}^r^m", vk_packet=False)
    expect(studio.get_by_role("searchbox", name="Search media", exact=True)).to_be_focused()
    studio.get_by_role("tab", name="Cue List", exact=True).click()
    cue.dblclick()
    expect(kiosk.get_by_text("Windows rehearsal", exact=True)).to_be_visible()

    studio.get_by_role("tab", name="Media", exact=True).click()
    button(studio, "Open file").click()
    # The owned file dialog may be nested below Studio in the UI Automation tree.
    # Find its native window first, then address its controls by that handle.
    desktop = Desktop(backend="win32")
    dialog = desktop.window(process=pid, class_name="#32770", title="Open a media file")
    dialog.wait("visible", timeout=15)
    picker = Desktop(backend="uia").window(handle=dialog.handle)
    filename = picker.child_window(title="File name:", control_type="Edit").wrapper_object()
    # Replace the edit selection so the shell receives its normal change notification.
    native_edit = desktop.window(handle=filename.handle).wrapper_object()
    native_edit.set_edit_text(str(clip))
    assert native_edit.window_text() == str(clip), native_edit.window_text()
    picker.child_window(auto_id="1", control_type="Button").invoke()
    try:
        dialog.wait_not("visible", timeout=15)
    except Exception:
        print("Visible Studio windows:", [
            (w.class_name(), w.window_text()) for w in desktop.windows(process=pid)
        ], flush=True)
        for w in desktop.windows(process=pid, class_name="#32770"):
            print("Dialog controls:", [(c.class_name(), c.window_text()) for c in w.descendants()
                                       if c.window_text()], flush=True)
        raise
    button(studio, f"Send {clip.name} to Kiosk").click()
    kiosk.wait_for_function("""() => {
        const v = document.querySelector('video');
        return v && !v.error && v.videoWidth === 160 && v.currentTime > 0.3 && !v.paused;
    }""")
    button(studio, "Pause media").click()
    expect(kiosk.locator("video")).to_have_js_property("paused", True)
    paused = kiosk.locator("video").evaluate("v => v.currentTime")
    button(studio, "Forward 10 seconds").click()
    kiosk.wait_for_function("t => document.querySelector('video').currentTime >= t + 9",
                            arg=paused)
    button(studio, "Play media").click()
    button(studio, "Blackout").click()
    overlay = kiosk.locator(".slide-blackout")
    expect(overlay).to_be_visible()
    blacked_out = kiosk.locator("video").evaluate("v => v.currentTime")
    kiosk.wait_for_function("t => document.querySelector('video').currentTime > t + 0.5",
                            arg=blacked_out)
    button(studio, "Blackout").click()
    expect(overlay).to_have_count(0)
    with kiosk.expect_event("close"):
        try:
            kiosk.keyboard.press("Escape")
        except PlaywrightError:
            # Escape closes the page on key-down, sometimes before key-up completes.
            if not kiosk.is_closed():
                raise
    expect(button(studio, "Launch Kiosk")).to_be_enabled()


def run(executable):
    with (
        tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp,
        sync_playwright() as pw,
        ExitStack() as policies,
    ):
        folder = Path(temp)
        clip = create_clip(folder)
        with socket.socket() as available:
            available.bind(("127.0.0.1", 0))
            port = available.getsockname()[1]
        endpoint = f"http://127.0.0.1:{port}"
        profile = str(folder / "webview")
        arguments = f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1"
        env = os.environ.copy()
        if env.get("RUNNER_ENVIRONMENT") == "github-hosted":
            # WebView2 150+ ignores environment overrides in elevated host apps.
            policies.enter_context(webview_policy(executable, "UserDataFolder", profile))
            policies.enter_context(webview_policy(executable, "AdditionalBrowserArguments", arguments))
        else:
            env.update(WEBVIEW2_USER_DATA_FOLDER=profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=arguments)
        app = subprocess.Popen([str(executable)], env=env)
        try:
            wait_for_webview(app, endpoint)
            browser = pw.chromium.connect_over_cdp(endpoint)
            context = browser.contexts[0]
            context.set_default_timeout(15000)
            context.tracing.start(screenshots=True, snapshots=True)
            try:
                rehearse(context, context.pages[0], app.pid, clip)
            except Exception:
                context.tracing.stop(path="windows-presentation-trace.zip")
                raise
            else:
                context.tracing.stop()
        finally:
            if app.poll() is None:
                for studio in Desktop(backend="win32").windows(process=app.pid, title="Lighthouse Media Center"):
                    studio.post_message(win32con.WM_CLOSE)
                try:
                    app.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    app.terminate()
                    app.wait(timeout=10)


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve(strict=True))
