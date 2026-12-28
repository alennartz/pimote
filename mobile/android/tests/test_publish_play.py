import contextlib
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import publish_play


class PlayRetries(unittest.TestCase):
    def setUp(self):
        self.send = self.enterContext(patch.object(publish_play, 'send'))
        self.sleep = self.enterContext(patch.object(publish_play.time, 'sleep'))

    def test_recovers_from_unavailable_and_rate_limited_edit_creation(self):
        self.send.side_effect = [(503, None, b''), (429, '30', b''), (200, None, b'{"id":"test"}')]
        edit = publish_play.request('POST', publish_play.EDITS, {})
        self.assertEqual(edit['id'], 'test')
        self.assertEqual(self.sleep.call_args_list, [call(5), call(30)])

    def test_persistent_outage_stops_after_three_attempts(self):
        self.send.return_value = (502, None, b'Bad Gateway')
        with self.assertRaisesRegex(RuntimeError, '502 Bad Gateway'):
            publish_play.request('GET', '/tracks')
        self.assertEqual(self.sleep.call_args_list, [call(5), call(15)])
        self.assertEqual(self.send.call_count, 3)

    def test_never_replays_uploads_commits_or_permission_errors(self):
        for path, status in [('/upload/edit/bundles?uploadType=media', 503),
                             ('/edit:commit', 504), (publish_play.EDITS, 403)]:
            with self.subTest(path=path):
                self.send.reset_mock()
                self.send.return_value = (status, None, b'')
                with self.assertRaises(RuntimeError):
                    publish_play.request('POST', path)
                self.send.assert_called_once()


class InternalRelease(unittest.TestCase):
    def setUp(self):
        self.enterContext(contextlib.chdir(self.enterContext(tempfile.TemporaryDirectory())))
        Path('bundles').mkdir()
        for device in ('phone', 'watch'):
            Path(f'bundles/{device}.aab').write_bytes(device.encode())
        self.tracks = ['production', 'internal', 'beta', 'wear:internal', 'wear:production']
        self.updates = {}
        self.actions = []
        self.enterContext(patch.object(publish_play, 'request', self.play))

    def play(self, method, path, data=None):
        if path.endswith('/edits'):
            return {'id': 'test'}
        if path.endswith('/tracks'):
            return {'tracks': [{'track': name} for name in self.tracks]}
        if '/bundles?' in path:
            return {'versionCode': {b'phone': 1002, b'watch': 1003}[data],
                    'sha256': hashlib.sha256(data).hexdigest()}
        if method == 'PUT':
            self.updates[path.split('/')[-1]] = data['releases'][0]['versionCodes']
        elif method == 'DELETE':
            self.actions.append('discard')
        else:
            self.actions.append(path.split(':')[-1])

    def test_dry_run_validates_without_releasing(self):
        publish_play.release(1002, False, 'abc', io.StringIO())
        self.assertEqual(self.actions, ['validate', 'discard'])

    def test_publishes_only_internal_tracks_together(self):
        publish_play.release(1002, True, 'abc', io.StringIO())
        self.assertEqual(self.updates, {'internal': ['1002'], 'wear:internal': ['1003']})
        self.assertEqual(self.actions, ['validate', 'commit'])

    def test_missing_watch_track_never_falls_back_to_production(self):
        self.tracks.remove('wear:internal')
        with self.assertRaises(ValueError):
            publish_play.release(1002, True, 'abc', io.StringIO())
        self.assertEqual(self.updates, {})
        self.assertEqual(self.actions, ['discard'])

    def test_wrong_watch_bundle_discards_phone_update_too(self):
        Path('bundles/watch.aab').write_bytes(b'phone')
        with self.assertRaises(ValueError):
            publish_play.release(1002, True, 'abc', io.StringIO())
        self.assertEqual(self.actions, ['discard'])


if __name__ == '__main__':
    unittest.main()
