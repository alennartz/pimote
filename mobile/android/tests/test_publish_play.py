import contextlib
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import publish_play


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
