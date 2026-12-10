"""
iCIMS Jibe careers-site scraper (e.g. careers.publicisgroupe.com).

Jibe sites live on a company's own domain, so they can't be recognized from the
URL alone. Every Jibe site serves its listings from a public JSON endpoint at
{site}/api/jobs, which is_jibe_site() probes and JibeScraper pages through.
"""

import time
from urllib.parse import urlparse

import httpx
from bs4 import BeautifulSoup

from scraper.ats_api import USER_AGENT, REQUEST_TIMEOUT, _extract_salary_from_text

PAGE_SIZE = 100
MAX_PAGES = 100  # 10,000 jobs: a guard against a misbehaving endpoint, not a real limit


def _site_root(url):
    parsed = urlparse(url if "://" in url else f"https://{url}")
    return f"{parsed.scheme}://{parsed.netloc}"


def _make_client():
    return httpx.Client(
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
        timeout=REQUEST_TIMEOUT,
        follow_redirects=True,
    )


def is_jibe_site(url):
    """True if the site answers {root}/api/jobs with Jibe's JSON shape."""
    try:
        with _make_client() as http:
            resp = http.get(f"{_site_root(url)}/api/jobs", params={"page": 1, "limit": 1})
        if resp.status_code != 200 or "json" not in resp.headers.get("content-type", ""):
            return False
        data = resp.json()
        return isinstance(data, dict) and "jobs" in data and "totalCount" in data
    except Exception:
        return False


def _first(value):
    """Jibe stores many fields as lists (tags1 = ['Client Management'])."""
    if isinstance(value, list):
        return value[0] if value else ""
    return value or ""


class JibeScraper:

    def __init__(self):
        self.http = _make_client()

    def scrape(self, url, company_name):
        """Page through {root}/api/jobs and return every job as a plain dict."""
        root = _site_root(url)
        results = []
        total = None

        for page in range(1, MAX_PAGES + 1):
            try:
                resp = self.http.get(f"{root}/api/jobs", params={
                    "page": page, "limit": PAGE_SIZE,
                    "sortBy": "posted_date", "descending": "true", "internal": "false",
                })
                if resp.status_code != 200:
                    print(f"  [warn] Jibe API returned {resp.status_code} on page {page}")
                    break
                data = resp.json()
            except Exception as e:
                print(f"  [error] Jibe API failed on page {page}: {e}")
                break

            if total is None:
                total = data.get("totalCount") or 0
                print(f"  [jibe] {root}: {total} jobs listed")

            batch = data.get("jobs") or []
            for item in batch:
                job = item.get("data") or {}
                description = job.get("description") or ""
                if "<" in description:
                    description = BeautifulSoup(description, "html.parser").get_text(separator="\n\n", strip=True)
                slug = job.get("slug") or job.get("req_id")
                results.append({
                    "url": f"{root}/jobs/{slug}" if slug else job.get("apply_url", ""),
                    "title": job.get("title", ""),
                    "company": company_name,
                    "location": job.get("full_location") or job.get("short_location") or "",
                    # tags1 is the job function on Jibe sites; category is often empty
                    "department": _first(job.get("tags1")) or _first(job.get("category")),
                    "salary": _extract_salary_from_text(description),
                    "description": description,
                    "date_posted": job.get("posted_date") or job.get("create_date") or "",
                })

            if len(batch) < PAGE_SIZE or (total and len(results) >= total):
                break
            time.sleep(0.3)  # be polite: ~30 requests for a 3,000-job site

        return results

    def close(self):
        self.http.close()
