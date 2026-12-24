"""Stage both Pimote bundles in one Google Play edit, then validate or commit."""

import hashlib
import http.client
import json
import os
from pathlib import Path
import sys


EDITS = '/androidpublisher/v3/applications/com.pimote.android/edits'


def request(method, path, data=None):
    headers = {'Authorization': 'Bearer ' + os.environ['PLAY_TOKEN']}
    if isinstance(data, bytes):
        headers['Content-Type'] = 'application/octet-stream'
    elif data is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(data)
    connection = http.client.HTTPSConnection('androidpublisher.googleapis.com', timeout=300)
    try:
        connection.request(method, path, data, headers)
        response = connection.getresponse()
        body = response.read()
        if not 200 <= response.status < 300:
            raise RuntimeError(f'{method} {path}: {response.status} {body.decode()}')
        return json.loads(body) if body else {}
    finally:
        connection.close()


def internal_track(tracks, prefix):
    # Use the actual Play track ID, never a caller-supplied destination.
    matches = [t for t in tracks if t['track'] in (prefix + 'internal', prefix + 'qa')]
    if len(matches) != 1:
        raise ValueError(f'Expected one internal track for {prefix or "phone"}')
    track = matches[0]
    if any(r['status'] != 'completed' for r in track.get('releases', [])):
        raise ValueError(f'Unfinished release on {track["track"]}; resolve it in Play Console')
    return track['track']


def release(base, publish, sha, summary):
    edit = EDITS + '/' + request('POST', EDITS, {})['id']
    committed = False
    try:
        tracks = request('GET', edit + '/tracks')['tracks']
        targets = [
            ('phone', internal_track(tracks, ''), base),
            ('watch', internal_track(tracks, 'wear:'), base + 1),
        ]
        print(f'### Android internal testing · `{sha}`', file=summary)
        for device, track, code in targets:
            bundle = Path(f'bundles/{device}.aab').read_bytes()
            digest = hashlib.sha256(bundle).hexdigest()
            result = request('POST', '/upload' + edit + '/bundles?uploadType=media', bundle)
            if result['versionCode'] != code or result['sha256'].lower() != digest:
                raise ValueError(f'Play returned unexpected metadata for {device}')
            request('PUT', edit + '/tracks/' + track, {
                'track': track,
                'releases': [{
                    'name': f'{device} {code} ({sha[:12]})',
                    'versionCodes': [str(code)],
                    'status': 'completed',
                }],
            })
            print(f'- {device} · `{track}` · {code} · SHA-256 `{digest}`', file=summary)
        request('POST', edit + ':validate')
        if publish:
            request('POST', edit + ':commit')
            committed = True
    finally:
        if not committed:
            request('DELETE', edit)
    print('\n' + ('Committed to Play.' if committed else 'Validated and discarded.'), file=summary)


if __name__ == '__main__':
    if os.environ['GITHUB_RUN_ATTEMPT'] != '1':
        sys.exit('Dispatch a new run instead of reusing version codes.')
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
        release(int(os.environ['BASE']), os.environ['PUBLISH'] == 'true',
                os.environ['GITHUB_SHA'], summary)
