import asyncio
from copy import deepcopy
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import httpx

import index
import scraper
from railway_api import (
    RailwayAPIError, RailwayClient, RailwayVerificationError,
    StationLookupError, parse_car_places, parse_timetable,
)

FIXTURES = Path(__file__).parent / "fixtures"
BASE_URL = "https://railway.test"
STATIONS_PATH = "/test/stations/"
CAR_PLACES_PATH = "/test/places/"
ROUTE_PATH = "/test/timetable/"
TIMETABLE = (FIXTURES / "timetable.html").read_text(encoding="utf-8")
PLACES = json.loads((FIXTURES / "car_places.json").read_text(encoding="utf-8"))
SEATED = json.loads((FIXTURES / "seated.json").read_text(encoding="utf-8"))


class ResponseParsingTests(unittest.TestCase):
    def test_real_timetable_preserves_codes_times_and_deduplicates_car_links(self):
        train, empty = parse_timetable(TIMETABLE)
        self.assertEqual(train["number"], "007М")
        self.assertEqual(train["departure"], "07:04")
        self.assertEqual(train["route"], {"from": "2100001", "to": "2100035", "date": "2026-12-04"})
        self.assertEqual([r["car_type"] for r in train["car_requests"]], ["3", "4"])
        self.assertEqual(empty["availability"], "no_tickets")

    def test_missing_markup_is_an_error_but_explicit_empty_schedule_is_valid(self):
        with self.assertRaises(RailwayAPIError):
            parse_timetable("<html>Service unavailable</html>")
        self.assertEqual(parse_timetable('<div class="sch-table__no-result">Маршрут не найден</div>'), [])

    def test_unknown_availability_is_not_reported_as_no_tickets(self):
        trains = parse_timetable('<div class="sch-table__row-wrap"><span class="train-number">001Б</span><div class="sch-table__no-info">Загрузка…</div></div>')
        self.assertEqual(trains[0]["availability"], "unknown")

    def test_real_api_counts_include_all_tariffs_and_side_places(self):
        result = parse_car_places(PLACES, "007М", "3")
        self.assertEqual(sum(int(i["quantity"]) for i in result["items"]), 173)
        self.assertEqual(result["seats"], {"Нижние": 45, "Верхние": 69, "Нижние боковые": 26, "Верхние боковые": 33})
        self.assertTrue(result["counts_complete"])

    def test_repeated_carriage_is_not_counted_twice(self):
        payload = deepcopy(PLACES)
        payload["tariffs"].append(deepcopy(payload["tariffs"][0]))
        result = parse_car_places(payload, "007М", "3")
        self.assertEqual(sum(int(i["quantity"]) for i in result["items"]), 173)

    def test_restricted_tariffs_and_closed_cars_are_excluded(self):
        payload = deepcopy(PLACES)
        payload["tariffs"][0]["is_car_for_disabled"] = True
        for car in payload["tariffs"][1]["cars"]:
            car["ticket_selling_allowed"] = False
        self.assertEqual(parse_car_places(payload, "007М", "3")["items"], [])
        payload["tariffs"][0]["is_car_for_disabled"] = False
        payload["tariffs"][0]["isBicycle"] = True
        self.assertEqual(parse_car_places(payload, "007М", "3")["items"], [])

    def test_closed_sales_do_not_generate_ticket_notifications(self):
        payload = {**PLACES, "allow_order": False}
        self.assertEqual(parse_car_places(payload, "007М", "3")["items"], [])

    def test_corrupt_counts_or_wrong_train_are_errors(self):
        for count in [-1, True, "unknown", None]:
            payload = deepcopy(PLACES)
            payload["tariffs"][0]["cars"][0]["totalPlaces"] = count
            with self.subTest(count=count), self.assertRaises(RailwayAPIError):
                parse_car_places(payload, "007М", "3")
        with self.assertRaises(RailwayAPIError):
            parse_car_places(PLACES, "999Б", "3")

    def test_seated_carriages_are_valid_without_berth_breakdown(self):
        result = parse_car_places(SEATED, "727Б", "2")
        self.assertTrue(result["items"])
        self.assertTrue(result["items"][0]["type"].startswith("Сидячий"))
        self.assertFalse(result["counts_complete"])
        self.assertEqual(result["seats"], {})


class HTTPClientTests(unittest.IsolatedAsyncioTestCase):
    def make_client(self, handler):
        http = httpx.AsyncClient(base_url=BASE_URL, transport=httpx.MockTransport(handler))
        client = RailwayClient(client=http, stations_path=STATIONS_PATH, car_places_path=CAR_PLACES_PATH)
        self.addAsyncCleanup(client.close)
        return client

    async def test_station_api_is_read_as_json_even_with_html_content_type(self):
        def handle(request):
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.url.params["term"], "Минск")
            return httpx.Response(200, headers={"Content-Type": "text/html"}, json=[{"label": "ст. Минск", "value": "Минск", "exp": "2100001"}])
        result = await self.make_client(handle).search_stations("Минск")
        self.assertEqual(result[0]["exp"], "2100001")

    async def test_concurrent_requests_share_one_http_call_and_copy_cached_data(self):
        calls = 0
        async def handle(request):
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.01)
            return httpx.Response(200, text=TIMETABLE)
        client = self.make_client(handle)
        results = await asyncio.gather(*(client.timetable("/test/timetable/?test=1") for _ in range(10)))
        results[0][0]["number"] = "changed"
        self.assertEqual(results[1][0]["number"], "007М")
        self.assertEqual((await client.timetable("/test/timetable/?test=1"))[0]["number"], "007М")
        self.assertEqual(calls, 1)

    async def test_zero_ttl_disables_response_cache(self):
        calls = 0
        def handle(request):
            nonlocal calls
            calls += 1
            return httpx.Response(200, text=TIMETABLE)
        client = self.make_client(handle)
        with patch("railway_api.CACHE_TTL", 0):
            await client.timetable("/test/timetable/")
            await client.timetable("/test/timetable/")
        self.assertEqual(calls, 2)

    async def test_invalid_payload_is_not_cached(self):
        calls = 0
        def handle(request):
            nonlocal calls
            calls += 1
            return httpx.Response(200, text="<html>temporary error</html>" if calls == 1 else TIMETABLE)
        client = self.make_client(handle)
        with self.assertRaises(RailwayAPIError):
            await client.timetable("/test/timetable/")
        self.assertEqual(len(await client.timetable("/test/timetable/")), 2)
        self.assertEqual(calls, 2)

    async def test_verification_is_not_an_empty_station_result(self):
        client = self.make_client(lambda request: httpx.Response(403, text="<title>Verification</title>"))
        with self.assertRaises(RailwayVerificationError):
            await client.search_stations("Минск")

    async def test_malformed_station_response_reports_lookup_failure(self):
        client = self.make_client(lambda request: httpx.Response(200, text="not json"))
        with self.assertRaises(StationLookupError):
            await client.search_stations("Минск")

    async def test_rate_limit_stops_other_requests_during_retry_after(self):
        calls = 0
        def handle(request):
            nonlocal calls
            calls += 1
            return httpx.Response(429, headers={"Retry-After": "120"})
        client = self.make_client(handle)
        for url in ("/test/timetable/?one", "/test/timetable/?two"):
            with self.assertRaises(RailwayAPIError):
                await client.timetable(url)
        self.assertEqual(calls, 1)

    async def test_transient_server_error_is_retried_once(self):
        calls = 0
        def handle(request):
            nonlocal calls
            calls += 1
            return httpx.Response(503) if calls == 1 else httpx.Response(200, text=TIMETABLE)
        client = self.make_client(handle)
        await client.timetable("/test/timetable/")
        self.assertEqual(calls, 2)

    async def test_cancelling_one_waiter_does_not_cancel_shared_request(self):
        started, release = asyncio.Event(), asyncio.Event()
        async def handle(request):
            started.set()
            await release.wait()
            return httpx.Response(200, text=TIMETABLE)
        client = self.make_client(handle)
        first = asyncio.create_task(client.timetable("/test/timetable/"))
        await started.wait()
        second = asyncio.create_task(client.timetable("/test/timetable/"))
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first
        release.set()
        self.assertEqual(len(await second), 2)

    async def test_car_request_preserves_station_codes_and_modifier(self):
        def handle(request):
            self.assertEqual(request.url.params["from"], "2100001")
            self.assertEqual(request.url.params["apply_modificator"], "test")
            self.assertEqual(request.url.params["train_number"], "007М")
            return httpx.Response(200, json=PLACES)
        client = self.make_client(handle)
        await client.car_places({"from": "2100001", "to": "2100035", "date": "2026-12-04"}, "007М", {"car_type": "3", "apply_modificator": "test"})

    async def test_wrong_route_is_rejected(self):
        client = self.make_client(lambda request: httpx.Response(200, json={**PLACES, "fromCode": "2000006"}))
        with self.assertRaises(RailwayAPIError):
            await client.car_places({"from": "2100001", "to": "2100035", "date": "2026-12-04"}, "007М", {"car_type": "3"})


class ScraperAPIIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.calls = []
        def handle(request):
            self.calls.append(request.url.path)
            if request.url.path == "/test/timetable/":
                return httpx.Response(200, text=TIMETABLE)
            return httpx.Response(200, json=PLACES)
        self.http = httpx.AsyncClient(base_url=BASE_URL, transport=httpx.MockTransport(handle))
        self.client = RailwayClient(client=self.http, stations_path=STATIONS_PATH, car_places_path=CAR_PLACES_PATH)
        self.addAsyncCleanup(self.client.close)
        for patcher in [
            patch.object(scraper, "RAILWAY_SOURCE", "api"),
            patch.object(scraper, "RAILWAY_BASE_URL", BASE_URL),
            patch.object(scraper, "RAILWAY_ROUTE_PATH", ROUTE_PATH),
            patch.object(scraper, "get_api", return_value=self.client),
        ]:
            patcher.start()
            self.addCleanup(patcher.stop)
        browser = patch.object(scraper, "get_context", new_callable=AsyncMock)
        self.browser = browser.start()
        self.addCleanup(browser.stop)

    async def check(self, **kwargs):
        return await scraper.check_tickets("Минск-Пассажирский", "Брест-Центральный", "2026-12-04", "007М", car_type="platzkart", **kwargs)

    async def test_filtered_ticket_check_uses_real_json_counts_without_browser(self):
        result = await self.check(seat_filter="lower")
        self.assertEqual(result["status"], "tickets")
        self.assertEqual(result["matched_seats"], 45)
        self.assertEqual(self.calls, ["/test/timetable/", "/test/places/"])
        self.browser.assert_not_called()

    async def test_different_seat_filters_share_timetable_and_car_api_response(self):
        lower, upper = await asyncio.gather(self.check(seat_filter="lower"), self.check(seat_filter="upper_side"))
        self.assertEqual(lower["matched_seats"], 45)
        self.assertEqual(upper["matched_seats"], 33)
        self.assertEqual(len(self.calls), 2)

    async def test_missing_breakdown_is_an_error_and_not_no_matching_seats(self):
        details = parse_car_places(PLACES, "007М", "3")
        details["counts_complete"] = False
        with patch.object(self.client, "car_places", new_callable=AsyncMock, return_value=details):
            result = await self.check(seat_filter="lower")
        self.assertEqual(result["status"], "error")

    async def test_valid_zero_matching_count_is_distinct_from_api_failure(self):
        details = {"items": [{"type": "Плацкартный", "quantity": "2"}], "seats": {"Верхние": 2}, "counts_complete": True}
        with patch.object(self.client, "car_places", new_callable=AsyncMock, return_value=details):
            result = await self.check(seat_filter="lower")
        self.assertEqual(result["status"], "no_matching_seats")

    async def test_manual_check_error_finishes_progress_without_sending_notification(self):
        context = SimpleNamespace(bot=SimpleNamespace(send_message=AsyncMock()))
        progress = AsyncMock()
        sub = {"id": "test", "train": "007М", "date": "2026-12-04", "from": "Минск", "to": "Брест"}
        with patch.object(index, "check_tickets", new_callable=AsyncMock, return_value={"status": "error"}):
            await index._check_single_subscription(context, 1, sub, edit_message=progress)
        progress.edit_text.assert_awaited_once()
        context.bot.send_message.assert_not_awaited()
        self.assertNotIn("notified", sub)


if __name__ == "__main__":
    unittest.main()
