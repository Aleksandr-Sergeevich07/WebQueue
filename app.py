import hmac
import json
import os
import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent
DB = os.getenv('QUEUE_DB', str(ROOT / 'queue.sqlite3'))
PIN = os.getenv('TEACHER_PIN', '')
ASSETS = {'/': ('index.html', 'text/html'), '/app.css': ('app.css', 'text/css'),
          '/app.js': ('app.js', 'text/javascript'), '/ticket.svg': ('ticket.svg', 'image/svg+xml')}


@contextmanager
def database():
    db = sqlite3.connect(DB, timeout=10)
    db.row_factory = sqlite3.Row
    try:
        with db:
            yield db
    finally:
        db.close()


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def initialize():
    with database() as db:
        db.execute('''CREATE TABLE IF NOT EXISTS tickets (
            id INTEGER PRIMARY KEY AUTOINCREMENT, group_name TEXT NOT NULL,
            members TEXT NOT NULL, labs TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'waiting',
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL)''')
        db.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY)')
        if not db.execute("INSERT OR IGNORE INTO settings VALUES ('initialized')").rowcount:
            return
        if os.getenv('QUEUE_DEMO', '1') != '1':
            return
        stamp = now()
        for ticket in [
            (12, 'ИС-22', ['Алексей Волков'], [1], 'done'),
            (13, 'ПИ-21', ['Полина Козлова', 'Михаил Орлов'], [2, 3], 'done'),
            (14, 'ИС-21', ['Даниил Смирнов'], [3, 4], 'active'),
            (15, 'ИС-21', ['Анна Иванова', 'Кирилл Петров'], [2, 3], 'waiting'),
            (16, 'ПИ-21', ['Мария Соколова'], [4], 'waiting'),
            (17, 'ИС-22', ['Егор Морозов', 'Софья Лебедева'], [1, 2], 'waiting'),
        ]:
            id_, group, members, labs, status = ticket
            db.execute('INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?)',
                       (id_, group, json.dumps(members), json.dumps(labs), status, stamp, stamp))


def serialize(row):
    result = dict(row)
    for key in ('members', 'labs'):
        result[key] = json.loads(result[key])
    return result


def validate_ticket(payload):
    group = payload.get('group_name')
    members = payload.get('members')
    labs = payload.get('labs')
    if not isinstance(group, str) or not re.fullmatch(r'[\w .–-]{1,24}', group.strip()):
        raise ValueError('Укажите группу (до 24 символов).')
    if (not isinstance(members, list) or not 1 <= len(members) <= 8 or
            any(not isinstance(name, str) or not 2 <= len(name.strip()) <= 80 for name in members)):
        raise ValueError('Укажите имена всех участников: от 1 до 8 человек.')
    members = [' '.join(name.split()) for name in members]
    if any(len(name) < 2 for name in members) or len({name.casefold() for name in members}) != len(members):
        raise ValueError('Укажите разные имена для участников бригады.')
    if (not isinstance(labs, list) or not 1 <= len(labs) <= 20 or
            any(type(n) is not int or not 1 <= n <= 99 for n in labs)):
        raise ValueError('Укажите номера лабораторных работ от 1 до 99 (до 20 работ).')
    return ' '.join(group.upper().split()), members, sorted(set(labs))


class Handler(BaseHTTPRequestHandler):
    def send_data(self, status, data, content_type):
        self.send_response(status)
        self.send_header('Content-Type', content_type + '; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    def reply(self, status, payload):
        self.send_data(status, json.dumps(payload, ensure_ascii=False).encode(), 'application/json')

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/queue':
            with database() as db:
                tickets = [serialize(row) for row in db.execute('SELECT * FROM tickets ORDER BY id')]
            self.reply(200, {'tickets': tickets, 'pin_required': bool(PIN)})
        elif path in ASSETS:
            filename, content_type = ASSETS[path]
            self.send_data(200, (ROOT / 'static' / filename).read_bytes(), content_type)
        else:
            self.reply(404, {'error': 'Страница не найдена.'})

    do_HEAD = do_GET

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ('/api/queue', '/api/advance', '/api/manage'):
            self.reply(404, {'error': 'Действие не найдено.'})
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            if not 0 < length <= 8192 or self.headers.get_content_type() != 'application/json':
                raise ValueError('Некорректный запрос.')
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError('Некорректный запрос.')
        except (ValueError, UnicodeError):
            self.reply(400, {'error': 'Некорректный запрос.'})
            return
        if path != '/api/queue':
            supplied = payload.get('pin')
            if PIN and (not isinstance(supplied, str) or not hmac.compare_digest(supplied.encode(), PIN.encode())):
                self.reply(403, {'error': 'Неверный код доступа.'})
                return
        if path == '/api/manage':
            self.reply(200, {'ok': True})
            return
        try:
            with database() as db:
                if path == '/api/queue':
                    group, members, labs = validate_ticket(payload)
                    stamp = now()
                    id_ = db.execute('''INSERT INTO tickets (group_name, members, labs, created_at, updated_at)
                                        VALUES (?, ?, ?, ?, ?)''',
                                     (group, json.dumps(members), json.dumps(labs), stamp, stamp)).lastrowid
                else:
                    id_, status = payload.get('id'), payload.get('status')
                    if type(id_) is not int or status not in ('active', 'done'):
                        raise ValueError('Некорректный статус заявки.')
                    expected = 'waiting' if status == 'active' else 'active'
                    changed = db.execute('UPDATE tickets SET status=?, updated_at=? WHERE id=? AND status=?',
                                         (status, now(), id_, expected)).rowcount
                    if not changed:
                        self.reply(409, {'error': 'Статус заявки уже изменился.'})
                        return
                row = db.execute('SELECT * FROM tickets WHERE id=?', (id_,)).fetchone()
            self.reply(201 if path == '/api/queue' else 200, serialize(row))
        except ValueError as error:
            self.reply(400, {'error': str(error)})


if __name__ == '__main__':
    initialize()
    host = os.getenv('HOST', '0.0.0.0')
    port = int(os.getenv('PORT', '8000'))
    print(f'ЛабОчередь: http://localhost:{port}', flush=True)
    with ThreadingHTTPServer((host, port), Handler) as server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
