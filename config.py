import os
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from dotenv import load_dotenv

load_dotenv()

TIMEZONE = ZoneInfo("Europe/Minsk")

TOKEN = os.getenv("BOT_TOKEN")

CHECK_INTERVAL = int(os.getenv("CHECK_INTERVAL", "60"))
SUBSCRIPTIONS_FILE = os.getenv("SUBSCRIPTIONS_FILE", "subscriptions.json")
HEADLESS = os.getenv("HEADLESS", "true").lower() in ("1", "true", "yes")
MAX_CONCURRENT_CHECKS = int(os.getenv("MAX_CONCURRENT_CHECKS", "2"))
CACHE_TTL = int(os.getenv("CACHE_TTL", "45"))
BROWSER = os.getenv("BROWSER", "firefox").lower()
RAILWAY_SOURCE = os.getenv("RAILWAY_SOURCE", "api").lower()
RAILWAY_TIMEOUT = float(os.getenv("RAILWAY_TIMEOUT", "20"))
RAILWAY_BASE_URL = os.getenv("RAILWAY_BASE_URL", "").strip().rstrip("/")
RAILWAY_STATIONS_PATH = os.getenv("RAILWAY_STATIONS_PATH", "").strip()
RAILWAY_CAR_PLACES_PATH = os.getenv("RAILWAY_CAR_PLACES_PATH", "").strip()
RAILWAY_ROUTE_PATH = os.getenv("RAILWAY_ROUTE_PATH", "").strip()


def validate_railway_settings() -> None:
    base = urlsplit(RAILWAY_BASE_URL)
    if (
        base.scheme not in {"http", "https"} or not base.hostname
        or base.username or base.password or base.query or base.fragment
        or base.path not in {"", "/"}
    ):
        raise ValueError("Set RAILWAY_BASE_URL to an HTTP(S) origin in .env")
    paths = {"RAILWAY_ROUTE_PATH": RAILWAY_ROUTE_PATH}
    if RAILWAY_SOURCE == "api":
        paths.update({
            "RAILWAY_STATIONS_PATH": RAILWAY_STATIONS_PATH,
            "RAILWAY_CAR_PLACES_PATH": RAILWAY_CAR_PLACES_PATH,
        })
    for name, value in paths.items():
        path = urlsplit(value)
        if not value.startswith("/") or path.netloc or path.query or path.fragment:
            raise ValueError(f"Set {name} to an absolute URL path in .env")

if CHECK_INTERVAL < 10:
    raise ValueError("CHECK_INTERVAL must be at least 10 seconds")
if MAX_CONCURRENT_CHECKS < 1:
    raise ValueError("MAX_CONCURRENT_CHECKS must be at least 1")
if CACHE_TTL < 0:
    raise ValueError("CACHE_TTL cannot be negative")
if BROWSER not in {"chromium", "firefox"}:
    raise ValueError("BROWSER must be either 'chromium' or 'firefox'")
if RAILWAY_SOURCE not in {"api", "browser"}:
    raise ValueError("RAILWAY_SOURCE must be either 'api' or 'browser'")
if not 1 <= RAILWAY_TIMEOUT <= 120:
    raise ValueError("RAILWAY_TIMEOUT must be between 1 and 120 seconds")

POPULAR_STATIONS = [
    "Минск-Пассажирский", "Брест-Центральный", "Гомель-Пассажирский",
    "Витебск-Пассажирский", "Могилёв-1", "Гродно",
    "Барановичи-Полесские", "Орша-Центральная",
]
