import os
from pathlib import Path
import subprocess
import sys
import unittest


class RailwayEnvironmentTests(unittest.TestCase):
    def run_python(self, code, **overrides):
        env = os.environ.copy()
        env.update({
            "RAILWAY_SOURCE": "api",
            "RAILWAY_BASE_URL": "https://configured.test",
            "RAILWAY_ROUTE_PATH": "/configured/timetable/",
            "RAILWAY_STATIONS_PATH": "/configured/stations/",
            "RAILWAY_CAR_PLACES_PATH": "/configured/places/",
        })
        env.update(overrides)
        return subprocess.run(
            [sys.executable, "-c", code], env=env,
            cwd=Path(__file__).resolve().parents[1],
            text=True, capture_output=True, timeout=15,
        )

    def test_environment_settings_control_generated_urls_and_http_requests(self):
        result = self.run_python('''
import asyncio
import httpx
from config import validate_railway_settings
from railway_api import RailwayClient, RAILWAY_BASE_URL
from scraper import _route_url
validate_railway_settings()
assert _route_url('A', 'B', '2026-12-04').startswith('https://configured.test/configured/timetable/?')
def handle(request):
    assert str(request.url).startswith('https://configured.test/configured/stations/?')
    return httpx.Response(200, json=[])
async def main():
    client = RailwayClient(client=httpx.AsyncClient(base_url=RAILWAY_BASE_URL, transport=httpx.MockTransport(handle)))
    try:
        assert await client.search_stations('test') == []
    finally:
        await client.close()
asyncio.run(main())
''')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_missing_or_invalid_settings_fail_without_using_real_defaults(self):
        for key, value in (
            ("RAILWAY_BASE_URL", ""),
            ("RAILWAY_BASE_URL", "https://user:password@configured.test"),
            ("RAILWAY_STATIONS_PATH", ""),
            ("RAILWAY_CAR_PLACES_PATH", "//another.test/places"),
            ("RAILWAY_ROUTE_PATH", "relative/path"),
        ):
            with self.subTest(key=key, value=value):
                result = self.run_python(
                    "from config import validate_railway_settings; validate_railway_settings()",
                    **{key: value},
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(key, result.stderr)
