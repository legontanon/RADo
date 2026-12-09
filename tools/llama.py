"""Read-only llama-server properties endpoint."""

import http.client
import json
import urllib.parse


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    if path != "/api/llama/props":
        return False

    upstream = urllib.parse.urlparse(config["llama_url"])
    conn_cls = http.client.HTTPSConnection if upstream.scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(upstream.hostname, upstream.port, timeout=10)
    try:
        conn.request("GET", "/props")
        response = conn.getresponse()
        if response.status != 200:
            handler.send_json(502, {"error": f"llama-server /props returned HTTP {response.status}."})
            return True
        raw = response.read(config["max_web_bytes"] + 1)
        if len(raw) > config["max_web_bytes"]:
            raise ValueError("llama-server /props response exceeds the size limit.")
        props = json.loads(raw)
        if not isinstance(props, dict):
            raise ValueError("llama-server /props response must be a JSON object.")
    except (OSError, http.client.HTTPException, ValueError) as exc:
        handler.send_json(502, {"error": f"Could not load llama-server /props: {exc}"})
        return True
    finally:
        conn.close()
    handler.send_json(200, props)
    return True
