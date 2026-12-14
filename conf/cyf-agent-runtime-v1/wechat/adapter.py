"""One dedicated owner desktop. systemd passes a private Runtime-only listener.
No network listener, transferable identity token, or recovery of pending sends.
"""
import hashlib
import json
import os
import re
import secrets
import socket
import socketserver
import sqlite3
import struct
import stat
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path


def require(condition):
    if not condition:
        raise ValueError('unavailable')


def now():
    return int(time.time()*1000)


def unique(items):
    require(len(items) == len(dict(items)))
    return dict(items)


BINDING = {'operation', 'channel', 'sender', 'account', 'expiresAt', 'requireFriend'}


class Mailbox:
    def __init__(self, db_path, desktop, configuration):
        self.db = sqlite3.connect(db_path, timeout=1)
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.execute('CREATE TABLE IF NOT EXISTS attempts(operation TEXT PRIMARY KEY)')
        self.desktop = desktop
        self.configuration = configuration
        self.pending = None

    def request(self, path, data):
        resolve = path == '/v1/resolve'
        require(resolve or path == '/v1/send')
        require(isinstance(data, dict) and set(data) == (BINDING if resolve else BINDING | {'session', 'title', 'content'}))
        op = data['operation']
        require(re.fullmatch('[0-9a-f]{64}', op) and data['channel'] == 'WECHAT' and data['requireFriend'] is True)
        require(all(re.fullmatch('[a-zA-Z0-9_-]{1,64}', data[k]) for k in ('sender', 'account')))
        require(type(data['expiresAt']) is int and now() < data['expiresAt'])
        binding = {k: data[k] for k in BINDING}
        raw = self.configuration()
        cfg = json.loads(raw, object_pairs_hook=unique)
        require(cfg['sender'] == data['sender'])
        friend = cfg['friends'][data['account']]
        require(type(friend['until']) is int and now() < friend['until'])
        fingerprint = hashlib.sha256(raw).digest()
        if resolve:
            require(not self.pending or now() >= self.pending[2])
            require(not self.db.execute('SELECT 1 FROM attempts WHERE operation=?', (op,)).fetchone())
            deadline = min(data['expiresAt'], friend['until'], now()+18000)
            self.desktop.select(cfg, data['account'], deadline)
            require(now() < deadline)
            token = secrets.token_hex(32)
            self.pending = (binding, token, deadline, fingerprint)
            return dict(binding, loggedIn=True, unique=True, friend=True, session=token)
        require(self.pending is not None)
        original, token, deadline, digest = self.pending
        require(binding == original and secrets.compare_digest(token, data['session']))
        self.pending = None
        result = dict(operation=op, session=token, status='REJECTED')
        if digest != fingerprint or now() >= deadline:
            return result
        title, content = data['title'], data['content']
        require(isinstance(title, str) and isinstance(content, str) and title.strip() and content.strip())
        text = title + '\n' + content
        require(len(title) <= 120 and len(content.encode()) <= 65536 and '\x00' not in text)
        # Commit before any modification of the composer. A crash can lose a send, never replay it.
        with self.db:
            self.db.execute('INSERT INTO attempts VALUES (?)', (op,))
        def active():
            return now() < deadline and self.configuration() == raw
        if active():
            try:
                result['status'] = self.desktop.submit(cfg, data['account'], text, active)
            except Exception:
                result['status'] = 'UNKNOWN'
        return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            require(not self.headers.get_all('Transfer-Encoding') and len(self.headers.get_all('Content-Length', [])) == 1)
            size = int(self.headers['Content-Length'])
            require(0 < size <= 400000 and self.headers.get_content_type() == 'application/json')
            raw = self.rfile.read(size)
            require(len(raw) == size)
            data = json.loads(raw.decode(), object_pairs_hook=unique)
            body = json.dumps(self.server.mailbox.request(self.path, data)).encode()
        except Exception:
            self.send_response(409)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class LocalServer(socketserver.BaseServer):
    def __init__(self, listener, mailbox, peer_uid):
        super().__init__(listener.getsockname(), Handler)
        self.socket, self.mailbox, self.peer_uid = listener, mailbox, peer_uid

    def fileno(self):
        return self.socket.fileno()

    def get_request(self):
        client, addr = self.socket.accept()
        client.settimeout(3)
        return client, addr

    def verify_request(self, client, addr):
        cred = client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        return struct.unpack('3i', cred)[1] == self.peer_uid

    def close_request(self, client):
        client.close()

    def handle_error(self, *_):
        pass  # Do not log addresses, content or client errors.


def configuration():
    path = Path('/etc/cyf-wechat/bindings.json')
    require(path.resolve() == path)
    parent = path.parent.stat()
    require(parent.st_uid == 0 and not parent.st_mode & 0o027)
    with os.fdopen(os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o037
                and info.st_nlink == 1 and info.st_size <= 65536)
        return f.read(65537)


def inherited_listener(fd):
    # Python 3.6 labels an inherited descriptor AF_INET by default. Verify the
    # kernel domain, not the wrapper's supplied family, before accepting peers.
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM, fileno=fd)
    try:
        require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX)
        require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM)
        require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))
        return listener
    except Exception:
        listener.close()
        raise


if __name__ == '__main__':
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from desktop import Desktop
    require(os.geteuid() != 0 and os.getenv('LISTEN_PID') == str(os.getpid()) and os.getenv('LISTEN_FDS') == '1')
    listener = inherited_listener(3)
    os.umask(0o077)
    mailbox = Mailbox('/var/lib/cyf-wechat/operations.sqlite', Desktop(), configuration)
    LocalServer(listener, mailbox, 0).serve_forever()
