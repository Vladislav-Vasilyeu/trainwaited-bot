"""Read-only HTTP client with privately configured endpoints.

Stations and carriage availability are JSON; the timetable is server-rendered
HTML. No purchase, reservation, API gateway key or Telegram token is involved.
"""

import asyncio
from collections import OrderedDict
from copy import deepcopy
import json
import re
import time

from bs4 import BeautifulSoup
import httpx

from config import (
    CACHE_TTL, MAX_CONCURRENT_CHECKS, RAILWAY_TIMEOUT, RAILWAY_BASE_URL,
    RAILWAY_STATIONS_PATH, RAILWAY_CAR_PLACES_PATH, validate_railway_settings,
)
SEAT_FIELDS = {
    "lowerPlaces": "Нижние",
    "upperPlaces": "Верхние",
    "lowerSidePlaces": "Нижние боковые",
    "upperSidePlaces": "Верхние боковые",
}


class RailwayAPIError(RuntimeError):
    """The response cannot establish availability reliably."""


class RailwayVerificationError(RailwayAPIError):
    pass


class StationLookupError(RailwayAPIError):
    pass


def parse_station_suggestions(raw_suggestions: object) -> list[dict[str, str]]:
    if not isinstance(raw_suggestions, list):
        raise StationLookupError("Railway API returned invalid station suggestions")
    suggestions = []
    for item in raw_suggestions:
        if not isinstance(item, dict):
            continue
        fields = {key: str(item.get(key) or "").strip() for key in ("label", "value", "exp")}
        if all(fields.values()):
            suggestions.append(fields)
    if raw_suggestions and not suggestions:
        raise StationLookupError("Railway API returned no usable station records")
    return suggestions


def _text(element, selector):
    found = element.select_one(selector)
    return found.get_text(" ", strip=True) if found else ""


def parse_timetable(html: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    if soup.title and soup.title.get_text(strip=True).casefold() == "verification":
        raise RailwayVerificationError("Railway website returned a verification page")
    rows = soup.select(".sch-table__row-wrap")
    if not rows:
        if soup.select_one(".sch-table__no-result"):
            return []
        raise RailwayAPIError("Timetable markup is missing")
    trains = []
    for row in rows:
        number = _text(row, ".train-number")
        if not number:
            raise RailwayAPIError("Timetable contains a train without a number")
        try:
            route = json.loads(row.get("data-train-info", "{}"))
            if not isinstance(route, dict):
                raise ValueError("Route must be an object")
        except (ValueError, TypeError) as error:
            raise RailwayAPIError("Invalid train route metadata") from error
        requests = []
        for link in row.select(".js-train-modal[data-car-type]"):
            params = {
                "car_type": link["data-car-type"],
                "apply_modificator": link.get("data-apply_modificator", ""),
                "from_time_unix": link.get("data-from-time-unix", ""),
            }
            if params not in requests:
                requests.append(params)
        state = "available" if requests else "unknown"
        no_info = _text(row, ".sch-table__no-info").casefold()
        if not requests and any(text in no_info for text in ("мест нет", "нет мест", "билетов нет")):
            state = "no_tickets"
        trains.append({
            "number": number,
            "departure": _text(row, ".train-from-time"),
            "arrival": _text(row, ".train-to-time"),
            "duration": _text(row, ".train-duration-time"),
            "route": route,
            "car_requests": requests,
            "availability": state,
        })
    return trains


def _count(value, name: str) -> int:
    if isinstance(value, bool) or not re.fullmatch(r"\d+", str(value)):
        raise RailwayAPIError(f"Invalid carriage count: {name}")
    return int(value)


def parse_car_places(payload: object, train_number: str, car_type: str) -> dict:
    if not isinstance(payload, dict) or payload.get("trainNumber") != train_number:
        raise RailwayAPIError("Carriage API returned an unexpected train")
    tariffs = payload.get("tariffs")
    if not isinstance(tariffs, list):
        raise RailwayAPIError("Carriage API returned invalid tariffs")
    if payload.get("allow_order") is False:
        return {"items": [], "seats": {}, "counts_complete": True}
    items, seats, seen_cars = [], {}, set()
    counts_complete = True
    for tariff in tariffs:
        if not isinstance(tariff, dict) or not isinstance(tariff.get("cars"), list):
            raise RailwayAPIError("Carriage API returned invalid cars")
        # These tariffs require special eligibility and cannot be offered as
        # ordinary passenger tickets.
        if tariff.get("is_car_for_disabled") or tariff.get("isBicycle"):
            continue
        quantity = 0
        for car in tariff["cars"]:
            if not isinstance(car, dict):
                raise RailwayAPIError("Invalid carriage record")
            if car.get("ticket_selling_allowed") is False:
                continue
            count = _count(car.get("totalPlaces"), "totalPlaces")
            identity = car.get("number")
            if not identity:
                raise RailwayAPIError("Carriage number is missing")
            # A carriage can be offered under more than one tariff. Do not
            # count the same seats twice.
            if identity in seen_cars:
                continue
            seen_cars.add(identity)
            quantity += count
            if count:
                if all(field in car for field in SEAT_FIELDS):
                    breakdown = {label: _count(car[field], field) for field, label in SEAT_FIELDS.items()}
                    if sum(breakdown.values()) != count:
                        counts_complete = False
                    for label, amount in breakdown.items():
                        seats[label] = seats.get(label, 0) + amount
                else:
                    counts_complete = False
        if quantity:
            name = tariff.get("type") or payload.get("carType") or car_type
            if str(name).strip().startswith("("):
                name = f"{payload.get('carType', car_type)} {str(name).strip()}"
            items.append({
                "type": name,
                "quantity": str(quantity),
                "price": str(tariff.get("price_byn") or ""),
                "car_type_code": car_type,
            })
    return {"items": items, "seats": seats, "counts_complete": counts_complete}


class RailwayClient:
    def __init__(self, *, client: httpx.AsyncClient | None = None,
                 stations_path: str | None = None, car_places_path: str | None = None):
        if client is None:
            validate_railway_settings()
        self._stations_path = RAILWAY_STATIONS_PATH if stations_path is None else stations_path
        self._car_places_path = RAILWAY_CAR_PLACES_PATH if car_places_path is None else car_places_path
        self._http = client or httpx.AsyncClient(
            base_url=RAILWAY_BASE_URL,
            timeout=httpx.Timeout(RAILWAY_TIMEOUT),
            follow_redirects=True,
            limits=httpx.Limits(max_connections=MAX_CONCURRENT_CHECKS, max_keepalive_connections=MAX_CONCURRENT_CHECKS),
            headers={"User-Agent": "TrainWaited/2.0", "Accept-Language": "ru-RU,ru;q=0.9"},
        )
        self._cache = OrderedDict()
        self._pending = {}
        self._cooldown_until = 0.0

    async def close(self):
        pending = list(self._pending.values())
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        self._pending.clear()
        self._cache.clear()
        await self._http.aclose()

    async def _get(self, path, params=None):
        if time.monotonic() < self._cooldown_until:
            raise RailwayAPIError("Railway API requested a cooldown")
        for attempt in range(2):
            try:
                response = await self._http.get(path, params=params)
                if response.status_code == 429:
                    retry_after = response.headers.get("Retry-After", "60")
                    delay = int(retry_after) if retry_after.isdigit() else 60
                    self._cooldown_until = time.monotonic() + min(max(delay, 1), 3600)
                    raise RailwayAPIError("Railway API rate limit reached")
                if re.search(r"<title[^>]*>\s*verification\s*</title>", response.text, re.I):
                    raise RailwayVerificationError("Railway website returned a verification page")
                response.raise_for_status()
                return response
            except (httpx.TimeoutException, httpx.TransportError, httpx.HTTPStatusError) as error:
                retryable = not isinstance(error, httpx.HTTPStatusError) or error.response.status_code >= 500
                if attempt or not retryable:
                    raise RailwayAPIError(f"Railway HTTP request failed: {type(error).__name__}") from error
                await asyncio.sleep(0.5)

    async def _cached(self, key, ttl, loader):
        cached = self._cache.get(key)
        if cached and time.monotonic() - cached[0] < ttl:
            self._cache.move_to_end(key)
            return deepcopy(cached[1])
        if key not in self._pending:
            async def load():
                try:
                    value = await loader()
                    if ttl > 0:
                        self._cache[key] = (time.monotonic(), value)
                        self._cache.move_to_end(key)
                        while len(self._cache) > 512:
                            self._cache.popitem(last=False)
                    return value
                finally:
                    self._pending.pop(key, None)
            task = asyncio.create_task(load())
            # Consume exceptions even if every caller was cancelled.
            task.add_done_callback(lambda task: None if task.cancelled() else task.exception())
            self._pending[key] = task
        return deepcopy(await asyncio.shield(self._pending[key]))

    async def search_stations(self, query):
        async def load():
            response = await self._get(self._stations_path, {"term": query})
            try:
                return parse_station_suggestions(response.json())
            except ValueError as error:
                raise StationLookupError("Station API did not return JSON") from error
        try:
            return await self._cached(("stations", query.casefold()), 86400, load)
        except RailwayVerificationError:
            raise
        except RailwayAPIError as error:
            raise StationLookupError(str(error)) from error

    async def timetable(self, url):
        async def load():
            return parse_timetable((await self._get(url)).text)
        return await self._cached(("timetable", url), CACHE_TTL, load)

    async def car_places(self, route, train_number, request):
        params = {key: route.get(key, "") for key in ("from", "to", "date")}
        if not all(params.values()):
            raise RailwayAPIError("Train route is missing station codes or date")
        params.update(request)
        params["train_number"] = train_number
        async def load():
            response = await self._get(self._car_places_path, params)
            try:
                payload = response.json()
            except ValueError as error:
                raise RailwayAPIError("Carriage API did not return JSON") from error
            if isinstance(payload, dict) and any(
                str(payload.get(field, "")) != str(params[key])
                for field, key in (("fromCode", "from"), ("toCode", "to"))
            ):
                raise RailwayAPIError("Carriage API returned an unexpected route")
            return parse_car_places(payload, train_number, str(request["car_type"]))
        key = ("car_places", tuple(sorted(params.items())))
        return await self._cached(key, CACHE_TTL, load)
