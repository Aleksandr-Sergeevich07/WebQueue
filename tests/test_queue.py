import json
import tempfile
import threading
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import app


@contextmanager
def serve():
    with app.ThreadingHTTPServer(('127.0.0.1', 0), app.Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02})
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


def request(base, path='/api/queue', payload=None):
    req = Request(base + path, data=None if payload is None else json.dumps(payload).encode(),
                  headers={'Content-Type': 'application/json'})
    try:
        response = urlopen(req, timeout=3)
    except HTTPError as error:
        response = error
    with response:
        return response.status, json.load(response)


class QueueTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        folder = stack.enter_context(tempfile.TemporaryDirectory())
        stack.enter_context(patch.multiple(app, DB=str(Path(folder) / 'test.sqlite3'), PIN='test-code'))
        stack.enter_context(patch.dict(app.os.environ, {'QUEUE_DEMO': '0'}))
        app.initialize()

    def test_team_gets_one_shared_ticket_and_status_survives_restart(self):
        with serve() as base:
            self.assertEqual(request(base), (200, {'tickets': [], 'pin_required': True}))
            status, ticket = request(base, payload={'group_name': 'ис-21',
                                                   'members': ['Анна Иванова', 'Кирилл Петров'], 'labs': [5, 2, 5]})
            self.assertEqual(status, 201)
            self.assertEqual((ticket['group_name'], ticket['labs'], ticket['status']), ('ИС-21', [2, 5], 'waiting'))
            self.assertEqual(len(ticket['members']), 2)
            self.assertEqual(request(base)[1]['tickets'], [ticket])
            change = {'id': ticket['id'], 'status': 'active', 'pin': 'test-code'}
            self.assertEqual(request(base, '/api/advance', {**change, 'pin': 'wrong'})[0], 403)
            self.assertEqual(request(base, '/api/advance', {**change, 'status': 'done'})[0], 409)
            self.assertEqual(request(base, '/api/advance', change)[1]['status'], 'active')
            self.assertEqual(request(base, '/api/advance', change)[0], 409)
            self.assertEqual(request(base, '/api/advance', {**change, 'status': 'done'})[1]['status'], 'done')

        app.initialize()
        with serve() as base:
            self.assertEqual(request(base)[1]['tickets'][0]['status'], 'done')

    def test_invalid_ticket_does_not_change_queue_and_solo_can_join(self):
        with serve() as base:
            ticket = {'group_name': 'ПИ-21', 'members': ['Мария Соколова'], 'labs': [4]}
            for overrides in ({'group_name': ''}, {'labs': [0]}, {'members': ['Мария', 'Мария']}):
                self.assertEqual(request(base, payload={**ticket, **overrides})[0], 400)
            self.assertEqual(request(base)[1]['tickets'], [])
            status, result = request(base, payload=ticket)
            self.assertEqual(status, 201)
            self.assertEqual(result['members'], ticket['members'])

    def test_demo_seed_only_once_and_page_assets_load(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(app, 'DB', str(Path(folder) / 'demo.sqlite3')):
            with patch.dict(app.os.environ, {'QUEUE_DEMO': '1'}):
                app.initialize()
                app.initialize()
            with serve() as base:
                data = request(base)[1]['tickets']
                self.assertEqual(len(data), 6)
                self.assertEqual({ticket['status'] for ticket in data}, {'waiting', 'active', 'done'})
                for path, (_, content_type) in app.ASSETS.items():
                    with urlopen(base + path, timeout=3) as response:
                        self.assertEqual(response.headers.get_content_type(), content_type)
                        self.assertTrue(response.read())
