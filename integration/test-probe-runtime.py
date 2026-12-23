import base64
import io
import pathlib
import runpy
import tempfile
import unittest
import urllib.error
from email.message import Message
from unittest.mock import Mock, patch

probe = runpy.run_path(str(pathlib.Path(__file__).with_name('probe-runtime.py')))


def http_error(status):
    return urllib.error.HTTPError('http://127.0.0.1/api/info', status, 'test response', Message(), io.BytesIO())


class OpenCodeReadinessTest(unittest.TestCase):
    def test_waits_for_authenticated_api_after_startup_503(self):
        env = {}
        with tempfile.TemporaryDirectory() as directory, patch('subprocess.Popen') as popen, \
                patch('urllib.request.urlopen', side_effect=[http_error(503), Mock()]) as request:
            popen.return_value.__enter__.return_value.poll.return_value = None
            with probe['opencode'](pathlib.Path(directory) / 'project', env) as url:
                self.assertEqual(request.call_count, 2)
                for call in request.call_args_list:
                    self.assertEqual(call.args[0].full_url, url + '/api/info')
                    auth = base64.b64encode(f"opencode:{env['OPENCODE_PASSWORD']}".encode()).decode()
                    self.assertEqual(call.args[0].get_header('Authorization'), 'Basic ' + auth)

    def test_does_not_retry_failed_boot(self):
        with tempfile.TemporaryDirectory() as directory, patch('subprocess.Popen') as popen, \
                patch('urllib.request.urlopen', side_effect=[http_error(500), Mock()]) as request:
            popen.return_value.__enter__.return_value.poll.return_value = None
            with self.assertRaisesRegex(RuntimeError, 'HTTP 500'), probe['opencode'](pathlib.Path(directory) / 'project', {}):
                self.fail('driver must not start after failed boot')
            self.assertEqual(request.call_count, 1)


if __name__ == '__main__':
    unittest.main()
