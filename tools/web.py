"""
proxy_tools_web.py — Autonomous SSRF-hardened web_fetch & web_search tool collection for middleman.py.
"""

import ipaddress
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser

USER_AGENT = "RADo/0.2 (+local-rad)"


class SearchBlocked(RuntimeError):
    """The search backend answered with an anti-bot challenge instead of a results page."""


def check_public_url(url: str, *, allow_private: bool = False) -> urllib.parse.ParseResult:
    parsed = urllib.parse.urlparse(url.strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Only http:// and https:// URLs are supported.")
    if not parsed.hostname:
        raise ValueError("URL must include a hostname.")

    if not allow_private:
        host = parsed.hostname
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
        except socket.gaierror as exc:
            raise ValueError(f"Could not resolve host '{host}': {exc}") from exc
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            mapped = getattr(ip, "ipv4_mapped", None)
            for candidate in (ip, mapped) if mapped else (ip,):
                if (
                    candidate.is_private
                    or candidate.is_loopback
                    or candidate.is_link_local
                    or candidate.is_reserved
                    or candidate.is_multicast
                    or candidate.is_unspecified
                ):
                    raise ValueError(
                        f"Blocked access to private/local address ({candidate}). Start with --allow-private-web to permit."
                    )
    return parsed


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Re-validates every HTTP redirect hop against check_public_url()."""

    max_redirections = 5

    def __init__(self, allow_private: bool = False):
        super().__init__()
        self._allow_private = allow_private

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        check_public_url(resolved, allow_private=self._allow_private)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


class ReadableHTMLParser(HTMLParser):
    """Lightweight HTML-to-readable-text + links extractor."""

    SKIP_TAGS = {"script", "style", "noscript", "svg", "template"}
    BLOCK_TAGS = {
        "p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6",
        "section", "article", "header", "footer", "main", "aside", "blockquote", "pre",
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._in_title = False
        self._current_href = None
        self._current_link_text = []
        self.title = ""
        self.chunks = []
        self.links = []

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in self.SKIP_TAGS:
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return
        if t == "title":
            self._in_title = True
        elif t in self.BLOCK_TAGS:
            self.chunks.append("\n")
        elif t == "a":
            href = dict(attrs).get("href")
            if href and href.startswith(("http://", "https://")):
                self._current_href = href
                self._current_link_text = []

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in self.SKIP_TAGS:
            self._skip_depth = max(0, self._skip_depth - 1)
            return
        if self._skip_depth > 0:
            return
        if t == "title":
            self._in_title = False
        elif t in self.BLOCK_TAGS:
            self.chunks.append("\n")
        elif t == "a" and self._current_href:
            label = " ".join("".join(self._current_link_text).split())
            if len(self.links) < 40:
                self.links.append({"text": label[:120], "url": self._current_href})
            self._current_href = None
            self._current_link_text = []

    def handle_data(self, data):
        if self._skip_depth > 0:
            return
        if self._in_title:
            self.title += data
            return
        self.chunks.append(data)
        if self._current_href is not None:
            self._current_link_text.append(data)

    def get_text(self) -> str:
        raw = "".join(self.chunks)
        lines = [" ".join(line.split()) for line in raw.splitlines()]
        compact = []
        prev_blank = False
        for line in lines:
            if not line:
                if not prev_blank and compact:
                    compact.append("")
                prev_blank = True
            else:
                compact.append(line)
                prev_blank = False
        return "\n".join(compact).strip()


class DDGSearchParser(HTMLParser):
    """Parses DuckDuckGo HTML search results without external packages."""

    def __init__(self, max_results: int = 8):
        super().__init__(convert_charrefs=True)
        self.max_results = max_results
        self.results = []
        self._in_title = False
        self._in_snippet = False
        self._cur = None

    def handle_starttag(self, tag, attrs):
        if len(self.results) >= self.max_results and not self._cur:
            return
        attr_map = dict(attrs)
        cls = attr_map.get("class", "")
        if tag == "a" and "result__a" in cls:
            href = attr_map.get("href", "")
            if "uddg=" in href:
                qs = urllib.parse.parse_qs(urllib.parse.urlparse(href).query)
                if "uddg" in qs and qs["uddg"]:
                    href = qs["uddg"][0]
            self._cur = {"title": "", "url": href, "snippet": ""}
            self._in_title = True
        elif self._cur and "result__snippet" in cls:
            self._in_snippet = True

    def handle_endtag(self, tag):
        if self._in_title and tag == "a":
            self._in_title = False
            if self._cur:
                self._cur["title"] = " ".join(self._cur["title"].split())
        elif self._in_snippet and tag in ("a", "div", "span"):
            self._in_snippet = False
            if self._cur:
                self._cur["snippet"] = " ".join(self._cur["snippet"].split())
                self.results.append(self._cur)
                self._cur = None

    def handle_data(self, data):
        if self._in_title and self._cur is not None:
            self._cur["title"] += data
        elif self._in_snippet and self._cur is not None:
            self._cur["snippet"] += data


def web_fetch(url: str, *, max_chars: int = 16000, raw: bool = False, config: dict) -> dict:
    allow_private = bool(config.get("allow_private_web", False))
    check_public_url(url, allow_private=allow_private)
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/json,text/plain,*/*"},
    )
    opener = urllib.request.build_opener(SafeRedirectHandler(allow_private=allow_private))
    with opener.open(req, timeout=config["web_timeout"]) as resp:
        final_url = resp.geturl()
        check_public_url(final_url, allow_private=allow_private)
        status = resp.status
        ctype = resp.headers.get("Content-Type", "application/octet-stream")
        body = resp.read(config["max_web_bytes"] + 1)
        truncated_bytes = len(body) > config["max_web_bytes"]
        if truncated_bytes:
            body = body[: config["max_web_bytes"]]

    charset = "utf-8"
    m = re.search(r"charset=([^\s;]+)", ctype, re.I)
    if m:
        charset = m.group(1).strip("\"'")
    text = body.decode(charset, errors="replace")

    max_chars = max(200, min(60000, int(max_chars or 16000)))
    title = ""
    links = []
    if not raw and "html" in ctype.lower():
        parser = ReadableHTMLParser()
        parser.feed(text)
        title = " ".join(parser.title.split())
        links = parser.links[:25]
        extracted = parser.get_text()
    else:
        extracted = text

    truncated_chars = len(extracted) > max_chars
    if truncated_chars:
        extracted = extracted[:max_chars] + f"\n... [truncated; total {len(extracted)} chars]"

    return {
        "url": final_url,
        "status": status,
        "content_type": ctype,
        "title": title,
        "content": extracted,
        "links": links,
        "truncated": truncated_bytes or truncated_chars,
    }


def web_search(query: str, *, max_results: int = 8, config: dict) -> dict:
    q = str(query or "").strip()
    if not q:
        raise ValueError("Search query cannot be empty.")
    max_results = max(1, min(15, int(max_results or 8)))
    url = "https://html.duckduckgo.com/html/?" + urllib.parse.urlencode({"q": q})
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    with urllib.request.urlopen(req, timeout=config["web_timeout"]) as resp:
        status = resp.status
        html_body = resp.read(config["max_web_bytes"]).decode("utf-8", errors="replace")

    parser = DDGSearchParser(max_results=max_results)
    parser.feed(html_body)
    if parser._cur and len(parser.results) < max_results:
        parser.results.append(parser._cur)

    # DuckDuckGo serves its challenge page with HTTP 202; without this it would read as an empty result set.
    if not parser.results and (status == 202 or "anomaly-modal" in html_body):
        raise SearchBlocked(
            f"DuckDuckGo answered with an anti-bot challenge (HTTP {status}) instead of results. "
            "This is not an empty result set, and retrying right away will not help."
        )

    return {"query": q, "results": parser.results}


# =============================================================================
# AUTONOMOUS ROUTE DISPATCH (called by middleman.py)
# =============================================================================
def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if path == "/api/web/fetch":
        body = handler.read_json_body()
        url = body.get("url", "")
        if not isinstance(url, str) or not url.strip():
            raise ValueError("`url` is required.")
        try:
            res = web_fetch(url, max_chars=body.get("max_chars", 16000), raw=bool(body.get("raw", False)), config=config)
            handler.send_json(200, res)
        except urllib.error.HTTPError as exc:
            handler.send_json(502, {"error": f"Upstream HTTP {exc.code}: {exc.reason}"})
        except urllib.error.URLError as exc:
            handler.send_json(502, {"error": f"Network error: {exc.reason}"})
        return True

    if path == "/api/web/search":
        body = handler.read_json_body()
        query = body.get("query", "")
        try:
            res = web_search(query, max_results=body.get("max_results", 8), config=config)
            handler.send_json(200, res)
        except SearchBlocked as exc:
            handler.send_json(502, {"error": str(exc)})
        except urllib.error.URLError as exc:
            handler.send_json(502, {"error": f"Search network error: {exc.reason}"})
        return True

    return False