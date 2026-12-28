"""Stage both Pimote bundles in one Google Play edit, then validate or commit."""

from email.utils import parsedate_to_datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import sys
import time


EDITS = '/androidpublisher/v3/applications/com.pimote.android/edits'


def retry_delay(header, fallback):
    if header:
        if header.isdecimal():
            return max(fallback, int(header))
        try:
            return max(fallback, parsedate_to_datetime(header).timestamp() - time.time())
        except (ValueError, TypeError, OverflowError):
            pass
    return fallback


def request(method, path, data=None):
    # A lost response can hide a successful upload or commit. Never replay those.
    replayable = method in ('GET', 'PUT', 'DELETE') or path == EDITS or path.endswith(':validate')
    delays = iter((5, 15) if replayable else ())
    while True:
        status, retry_after, body = send(method, path, data)
        if 200 <= status < 300:
            return json.loads(body) if body else {}
        delay = next(delays, None)
        if delay is None or status not in (429, 500, 502, 503, 504):
            raise RuntimeError(f'{method} {path}: {status} {body.decode(errors="replace")}')
        delay = retry_delay(retry_after, delay)
        print(f'{method} {path}: {status}, retrying in {delay:g}s', file=sys.stderr)
        time.sleep(delay)


def send(method, path, data):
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
        return response.status, response.getheader('Retry-After'), response.read()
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
