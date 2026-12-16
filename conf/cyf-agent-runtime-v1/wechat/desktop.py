"""Guarded Linux WeChat 4.1.13.29 driver for a dedicated 1280x900 Xvfb.

The client omits the account ID from its accessibility tree. Only accept a
manually witnessed, session-bound sender and exact contact badge. No OCR,
clipboard, blind keyboard input, chat log extraction, or display-name lookup.
"""
import ctypes as c
import hashlib
import os
import re
import time
from pathlib import Path

SEARCH = '0.0.0.0.1.0.0.1.1.0.0.0.1.2'
TOOLBAR = '0.0.0.0.0'
CHAT = '0.0.0.0.1.0.0.1.0.0.0.0.1'
TITLE = CHAT + '.0.0.0.0.0.1.1.1.0'
EDITOR = CHAT + '.1.0.2.2.0.0'
SEND = CHAT + '.1.0.2.2.2.2.2.1'
HISTORY = CHAT + '.1.1.0.0'


def check(ok):
    if not ok:
        raise ValueError('desktop unavailable')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def process():
    matches = []
    for p in Path('/proc').glob('[0-9]*'):
        try:
            if (p.stat().st_uid == os.geteuid() and os.readlink(p/'exe') == '/home/isp/apps/wechat/wechat'
                    and any(line.endswith(':/system.slice/isp-wechat.service') for line in (p/'cgroup').read_text().splitlines())):
                matches.append(p)
        except OSError:
            continue
    check(len(matches) == 1)
    return matches[0]


class Desktop:
    def __init__(self):
        self.proc = process()
        values = (self.proc/'environ').read_bytes().split(b'\0')
        env = {k: v for k, _, v in (s.decode(errors='replace').partition('=') for s in values)
               if k in ('DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS')}
        check(env['DISPLAY'] == ':114' and env['XAUTHORITY'] == '/run/isp-wechat/Xauthority'
              and env['XDG_RUNTIME_DIR'] == '/run/isp-wechat' and env['DBUS_SESSION_BUS_ADDRESS'].startswith('unix:'))
        os.environ.pop('AT_SPI_BUS_ADDRESS', None)
        os.environ.update(env)
        import gi
        gi.require_version('Atspi', '2.0')
        gi.require_version('Gdk', '3.0')
        from gi.repository import Atspi, Gdk, GLib
        self.spi, self.screen, self.context = Atspi, Gdk.get_default_root_window(), GLib.MainContext.default()
        root = Atspi.get_desktop(0)
        apps = [root.get_child_at_index(i) for i in range(root.get_child_count())]
        matches = [app for app in apps if app and app.get_process_id() == int(self.proc.name)]
        check(len(matches) == 1 and self.screen.get_width() == 1280 and self.screen.get_height() == 900)
        self.app = matches[0]
        self.app.set_cache_mask(Atspi.Cache.NONE)

    def flush(self):
        for _ in range(128):
            if not self.context.iteration(False):
                break
        self.app.clear_cache()

    def at(self, path):
        obj = self.app
        for part in path.split('.'):
            obj = obj.get_child_at_index(int(part))
            check(obj is not None)
        states = obj.get_state_set()
        check(all(states.contains(s) for s in (self.spi.StateType.VISIBLE, self.spi.StateType.SHOWING)))
        return obj

    def rect(self, obj):
        r = obj.get_extents(self.spi.CoordType.SCREEN)
        return r.x, r.y, r.width, r.height

    def pixels(self, x, y, w, h):
        from gi.repository import Gdk
        image = Gdk.pixbuf_get_from_window(self.screen, x, y, w, h)
        check(image and len(set(image.get_pixels())) >= 16)
        return digest(image.save_to_bufferv("png", [], [])[1])

    def sender_pin(self):
        self.flush()
        check(self.app.get_process_id() == int(self.proc.name) and self.proc == process())
        check(self.rect(self.at('0')) == (174, 112, 883, 653))
        check(self.rect(self.at(TOOLBAR)) == (175, 113, 60, 651) and self.at(TOOLBAR+'.1').get_name() == '通讯录')
        boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        start = (self.proc/'stat').read_text().split()[21]
        return digest(f'{boot}:{self.proc.name}:{start}:{self.pixels(198,151,32,32)}'.encode())

    def overlays(self):
        # Qt retains dismissed dialogs in AT-SPI. Ignore only hidden zero-size
        # fillers; any visible, partially hidden or unknown overlay still counts.
        count = self.app.get_child_count()
        check(1 <= count <= 16)
        windows = []
        for i in range(1, count):
            item = self.app.get_child_at_index(i)
            check(item is not None)
            states = item.get_state_set()
            if (item.get_role_name() == 'filler' and self.rect(item) == (0, 0, 0, 0)
                    and not states.contains(self.spi.StateType.VISIBLE)
                    and not states.contains(self.spi.StateType.SHOWING)):
                continue
            windows.append(str(i))
        check(self.app.get_child_count() == count)
        return windows

    def candidate(self, account):
        check(re.fullmatch('[a-zA-Z0-9_-]{1,20}', account))
        windows = self.overlays()
        check(len(windows) == 1 and self.at(SEARCH).get_text(0, -1) == account)
        popup = windows[0]
        check(self.rect(self.at(popup)) == (247, 184, 320, 420))
        items = self.at(popup + '.0.1')
        check(items.get_role_name() == 'list' and items.get_child_count() >= 2)
        check(self.at(popup + '.0.1.0').get_name() == '联系人')
        if items.get_child_count() > 2:
            following = self.at(popup + '.0.1.2')
            check(self.rect(following)[3] == 32 and following.get_name() in ('群聊', '聊天记录', '搜索网络', '公众号', '网络搜索'))
        row = self.at(popup + '.0.1.1')
        check(row.get_role_name() == 'list item' and self.rect(row) == (247, 216, 320, 64) and row.get_name())
        return row, {'title': digest(row.get_name().encode()), 'badge': self.pixels(320, 258, 240, 30)}

    def click(self, control):
        # Qt advertises SetFocus only. Hit the center of the verified control in this pinned layout.
        check(control.get_state_set().contains(self.spi.StateType.ENABLED))
        x, y, w, h = self.rect(control)
        x, y = round((x+w/2)*25/24), round((y+h/2)*25/24)
        x11 = c.CDLL('libX11.so.6')
        x11.XOpenDisplay.restype = c.c_void_p
        display = c.c_void_p(x11.XOpenDisplay(None))
        check(display.value)
        try:
            xt = c.CDLL('libXtst.so.6')
            check(xt.XTestFakeMotionEvent(display, -1, x, y, 0))
            check(xt.XTestFakeButtonEvent(display, 1, 1, 0))
            check(xt.XTestFakeButtonEvent(display, 1, 0, 0))
            x11.XSync(display, 0)
        finally:
            x11.XCloseDisplay(display)

    def verify(self, cfg, account, value):
        check(self.sender_pin() == cfg['senderPin'] and not self.overlays())
        check(digest(self.at(TITLE).get_name().encode()) == cfg['friends'][account]['title'])
        editor = self.at(EDITOR)
        check(editor.get_role_name() == 'text' and editor.get_text(0, -1) == value)
        return editor

    def clear_storage_notice(self):
        windows = self.overlays()
        if not windows:
            return
        # Never operate on login, update, verification or storage management UI.
        check(len(windows) == 1)
        panel = self.at(windows[0])
        check(panel.get_role_name() == 'filler' and self.rect(panel) == (475, 294, 282, 290))
        nodes = [panel]
        for node in nodes:
            count = node.get_child_count()
            check(0 <= count <= 48 - len(nodes))
            nodes.extend(node.get_child_at_index(i) for i in range(count))
        buttons = [n for n in nodes if n.get_role_name() == 'push button']
        check(sorted(b.get_name() for b in buttons) == ['今日不再提醒', '管理存储空间'])
        dismiss = next(b for b in buttons if b.get_name() == '今日不再提醒')
        check(self.rect(dismiss) == (500, 520, 232, 30) and self.overlays() == windows)
        self.click(dismiss)
        time.sleep(.5)
        check(not self.overlays())

    def last_matches(self, text):
        # Qt can recycle rows. Compare only the last visible item with this exact
        # outgoing message; do not store or log any chat history.
        history = self.at(HISTORY)
        count = history.get_child_count()
        check(count >= 0)
        if not count:
            return False
        row = self.at(HISTORY + '.' + str(count - 1))
        check(row.get_role_name() == 'list item')
        return row.get_name() == text

    def select(self, cfg, account, deadline):
        check(self.sender_pin() == cfg['senderPin'])
        self.clear_storage_notice()
        check(self.sender_pin() == cfg['senderPin'] and not self.overlays())
        search = self.at(SEARCH)
        check(search.get_role_name() == 'text' and search.get_name() in ('搜索','Search') and search.get_character_count() == 0)
        check(search.grab_focus() and search.set_text_contents(account))
        try:
            time.sleep(1)
            check(self.sender_pin() == cfg['senderPin'])
            row, pins = self.candidate(account)
            check(all(cfg['friends'][account][k] == v for k, v in pins.items()))
            check(int(time.time()*1000) < deadline)
            self.click(row)
            time.sleep(.6)
            self.verify(cfg, account, '')
        except Exception:
            if search.get_text(0, -1) == account:
                search.set_text_contents('')
            raise

    def submit(self, cfg, account, text, active):
        editor = self.verify(cfg, account, '')
        check(editor.grab_focus() and active())
        started = False
        try:
            check(editor.set_text_contents(text))
            time.sleep(.3)
            self.verify(cfg, account, text)
            already_visible = self.last_matches(text)
            button = self.at(SEND)
            check(button.get_role_name() == 'push button' and button.get_name() == '发送')
            check(self.rect(button) == (988, 722, 48, 24) and active())
            started = True
            self.click(button)
            # A cleared editor and a newly visible exact echo indicate local
            # acceptance only. Poll the same window; never click Send again.
            for _ in range(12):
                time.sleep(.25)
                if not active():
                    break
                check(self.sender_pin() == cfg['senderPin'] and not self.overlays())
                if self.at(EDITOR).get_text(0, -1) == text:
                    continue
                self.verify(cfg, account, '')
                if not already_visible and self.last_matches(text):
                    return 'ACCEPTED'
            return 'UNKNOWN'
        except Exception:
            if started:
                return 'UNKNOWN'
            self.verify(cfg, account, text).set_text_contents('')
            return 'REJECTED'


if __name__ == '__main__':
    # Read-only witnessing aid. The operator must check both IDs visually, not auto-authorize these facts.
    import json, sys
    desktop = Desktop()
    facts = {'senderPin': desktop.sender_pin()}
    if len(sys.argv) == 2:
        facts.update(desktop.candidate(sys.argv[1])[1])
    print(json.dumps(facts))
