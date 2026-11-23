"""CI-26 C26.1c read-only MCP endpoint over the project read tokens.

`POST /api/read/v1/mcp/` with `Authorization: Bearer osr1_…` speaks the Model Context Protocol Streamable HTTP
transport in its smallest form: stateless (no `Mcp-Session-Id`), one JSON-RPC message per POST, a JSON response (no
SSE stream), `202` for notifications and client responses, `405` for GET and DELETE. Source read on 2026-11-23 (the
prose specification site could not be fetched in the unattended run): the official TypeScript SDK 1.29.0
(`@modelcontextprotocol/sdk`): `spec.types.d.ts` (generated from the specification's draft schema), `types.js`
(supported protocol versions), `server/index.js` (`initialize` version negotiation),
`server/webStandardStreamableHttp.js` (Accept/Content-Type checks, `202`, `MCP-Protocol-Version`, stateless JSON
mode) and `client/streamableHttp.js` (a `405` on GET or DELETE is expected by clients).

Methods: `initialize`, `ping`, `tools/list`, `tools/call`; anything else is JSON-RPC `-32601`. Tools map 1:1 to the
`read_api.RESOURCES` table: the same token authentication, rate budget, project scope, allowed keys and creator
re-check, through `read_api.serve_resource` with a fresh GET request built from the validated arguments, so the
reused views' POST branches are never reached. An unknown tool is a JSON-RPC error; invalid arguments and a failed
read are tool results with `isError`. Batches, sessions, SSE, resources, prompts, OAuth and browser CORS are out of
scope.
"""
from http import HTTPStatus
import json
import re

from django.http import HttpRequest, HttpResponse, QueryDict
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from integrations.search_console_performance import WINDOWS

from .rank_tracking import DEVICES, MAX_TAG_LENGTH
from .read_api import API_VERSION, RESOURCES, _read_response, bearer_token_row, serve_resource

# `types.js` of SDK 1.29.0, verbatim: LATEST_PROTOCOL_VERSION and SUPPORTED_PROTOCOL_VERSIONS (the SDK's Streamable
# HTTP server accepts all of them in `MCP-Protocol-Version`).
LATEST_PROTOCOL_VERSION = "2025-11-25"
SUPPORTED_PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07")
SERVER_INFO = {"name": "organicseoops-read", "title": "OrganicSEOOps project read API",
               "version": "project-read-mcp-v1"}
INSTRUCTIONS = ("Read-only access to one OrganicSEOOps project's stored results (the project is the one the bearer "
                "token was issued for). Call `project` first: it names the project and its Search Console "
                "connection ids. Tools never start crawls, never call providers and never change data.")
MAX_BODY = 16 * 1024
PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, INVALID_PARAMS = -32700, -32600, -32601, -32602

_ID = {"type": "integer", "minimum": 1, "maximum": 10 ** 18}
# resource -> (title, description, argument schemas, required arguments). Path arguments come from the resource path.
TOOL_INPUTS = {
    "project": ("Project summary", "The project's name, origin, token expiry, Search Console connection ids and the "
                "available resources.", {}, ()),
    "site-health": ("Site health snapshots", "Stored Site health scores per crawl, newest first.",
                    {"segment": {**_ID, "description": "Optional segment id to score one site section."}}, ()),
    "site-health-detail": ("Site health for one crawl", "One crawl's stored Site health score and issue rows.",
                           {"crawl_run_id": {**_ID, "description": "Crawl id from `site_health`."},
                            "segment": {**_ID, "description": "Optional segment id."}}, ("crawl_run_id",)),
    "site-health-compare": ("Compare two crawls", "Fixed, new and remaining issues between two stored crawls.",
                            {"base": {**_ID, "description": "Earlier crawl id."},
                             "target": {**_ID, "description": "Later crawl id."},
                             "segment": {**_ID, "description": "Optional segment id."}}, ("base", "target")),
    "rank-tracking": ("Rank tracking overview", "Tracked keywords with their latest stored positions.", {}, ()),
    "rank-tracking-metrics": ("Rank tracking metrics", "Stored visibility and position metrics for tracked keywords.",
                              {"tag": {"type": "string", "minLength": 1, "maxLength": MAX_TAG_LENGTH,
                                       "description": "Optional keyword tag."},
                               "device": {"type": "string", "enum": list(DEVICES),
                                          "description": "Optional device."}}, ()),
    "rank-tracking-history": ("Keyword rank history", "One tracked keyword's stored rank history and change markers.",
                              {"keyword_id": {**_ID, "description": "Tracked keyword id from `rank_tracking`."}},
                              ("keyword_id",)),
    "actions": ("Actions", "The project's reviewed SEO actions and their states.", {}, ()),
    "crawl-statistics": ("Crawl statistics", "Stored crawl statistics of the latest or a named crawl.",
                         {"crawl": {**_ID, "description": "Optional crawl id; the latest crawl when omitted."}}, ()),
    "search-performance": ("Search performance", "Stored Search Console clicks, impressions, CTR and position for "
                           "one connected property.",
                           {"connection_id": {**_ID, "description": "Connection id from `project`."},
                            "days": {"type": "integer", "enum": list(WINDOWS),
                                     "description": "Window in days; 28 when omitted."}}, ("connection_id",)),
}


def path_arguments(resource):
    return re.findall(r"<(\w+)>", RESOURCES[resource][2])


def tool_name(resource):
    return resource.replace("-", "_")


TOOLS = {tool_name(resource): resource for resource in RESOURCES}


def tool_definitions():
    tools = []
    for resource in RESOURCES:
        title, description, properties, required = TOOL_INPUTS[resource]
        schema = {"type": "object", "properties": properties, "additionalProperties": False}
        if required:
            schema["required"] = list(required)
        tools.append({"name": tool_name(resource), "title": title, "description": description,
                      "inputSchema": schema,
                      "annotations": {"title": title, "readOnlyHint": True, "openWorldHint": False}})
    return tools


def _valid_arguments(resource, arguments):
    """The arguments if they match the tool's input schema exactly, else None."""
    _title, _description, properties, required = TOOL_INPUTS[resource]
    arguments = {} if arguments is None else arguments
    if type(arguments) is not dict or set(arguments) - set(properties) or not set(required) <= set(arguments):
        return None
    for key, value in arguments.items():
        schema = properties[key]
        if schema["type"] == "integer":
            valid = type(value) is int and schema.get("minimum", value) <= value <= schema.get("maximum", value)
        else:
            valid = type(value) is str and schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 1000)
        if not valid or ("enum" in schema and value not in schema["enum"]):
            return None
    return arguments


def _get_request(request, query):
    """A fresh GET request carrying only the validated query arguments (never the MCP POST body or method)."""
    inner = HttpRequest()
    inner.method = "GET"
    inner.path = inner.path_info = request.path
    inner.META = {key: request.META[key] for key in ("REMOTE_ADDR", "SERVER_NAME", "SERVER_PORT")
                  if key in request.META}
    inner.GET = QueryDict(mutable=True)
    for key, value in query.items():
        inner.GET[key] = str(value)
    inner.GET._mutable = False
    inner.request_id = getattr(request, "request_id", "")
    return inner


def _tool_error(text):
    return {"content": [{"type": "text", "text": text}], "isError": True}


def _call_tool(request, row, params):
    name = params.get("name")
    if type(name) is not str or name not in TOOLS:
        # `spec.types.d.ts` CallToolResult: an error in finding the tool is a protocol error, not a tool result.
        raise _RpcError(INVALID_PARAMS, "Unknown tool.")
    resource = TOOLS[name]
    arguments = _valid_arguments(resource, params.get("arguments"))
    if arguments is None:
        return _tool_error(f"Invalid arguments for {name}; check the tool's input schema.")
    path_keys = path_arguments(resource)
    response = serve_resource(_get_request(request, {key: value for key, value in arguments.items()
                                                     if key not in path_keys}),
                              row, resource, **{key: arguments[key] for key in path_keys})
    body = response.content.decode()
    if response.status_code != HTTPStatus.OK:
        try:
            messages = [item.get("message") or item.get("code") for item in json.loads(body)["errors"]]
            detail = " ".join(str(message) for message in messages if message)
        except (ValueError, KeyError, TypeError, AttributeError):
            detail = ""
        return _tool_error(f"The read failed with HTTP {response.status_code}. {detail}".strip())
    return {"content": [{"type": "text", "text": body}]}


class _RpcError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def _rpc_error(code, message, status=HTTPStatus.BAD_REQUEST, message_id=None):
    return _read_response({"jsonrpc": "2.0", "id": message_id, "error": {"code": code, "message": message}}, status)


def _handle(request, row, method, params):
    if method == "initialize":
        requested = params.get("protocolVersion")
        if type(requested) is not str:
            raise _RpcError(INVALID_PARAMS, "Send the client's protocolVersion.")
        # `server/index.js` `_oninitialize`: echo a supported version, otherwise offer the latest one.
        version = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else LATEST_PROTOCOL_VERSION
        return {"protocolVersion": version, "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": SERVER_INFO, "instructions": INSTRUCTIONS}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": tool_definitions()}
    if method == "tools/call":
        return _call_tool(request, row, params)
    raise _RpcError(METHOD_NOT_FOUND, "Method not found.")


@csrf_exempt  # bearer only: the session and its cookies are never consulted
@require_POST
def read_mcp(request):
    row, error = bearer_token_row(request)
    if error:
        return error
    if request.GET:
        return _rpc_error(INVALID_REQUEST, "No query parameters are supported.")
    accept = request.headers.get("Accept", "").lower()
    if "application/json" not in accept or "text/event-stream" not in accept:
        return _rpc_error(-32000, "Not Acceptable: accept both application/json and text/event-stream.",
                          HTTPStatus.NOT_ACCEPTABLE)
    if request.content_type != "application/json":
        return _rpc_error(-32000, "Unsupported Media Type: send application/json.", HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
    if len(request.body) > MAX_BODY:
        return _rpc_error(INVALID_REQUEST, "Request too large.", HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
    try:
        message = json.loads(request.body)
    except (UnicodeDecodeError, ValueError):
        return _rpc_error(PARSE_ERROR, "Parse error: invalid JSON.")
    if type(message) is not dict or message.get("jsonrpc") != "2.0":
        return _rpc_error(INVALID_REQUEST, "Send one JSON-RPC 2.0 message; batches are not supported.")
    method = message.get("method")
    message_id = message.get("id")
    has_id = "id" in message and type(message_id) in (str, int)
    if "id" in message and not has_id:
        return _rpc_error(INVALID_REQUEST, "Invalid request id.")
    if method is None:
        if has_id and ("result" in message or "error" in message):
            return HttpResponse(status=HTTPStatus.ACCEPTED)  # a client response; this server sends no requests
        return _rpc_error(INVALID_REQUEST, "Invalid JSON-RPC message.")
    if type(method) is not str:
        return _rpc_error(INVALID_REQUEST, "Invalid method.")
    version = request.headers.get("MCP-Protocol-Version")
    if method != "initialize" and version is not None and version not in SUPPORTED_PROTOCOL_VERSIONS:
        return _rpc_error(-32000, "Bad Request: unsupported MCP-Protocol-Version.")
    if not has_id:
        return HttpResponse(status=HTTPStatus.ACCEPTED)  # notifications (e.g. notifications/initialized)
    params = message.get("params", {})
    try:
        if type(params) is not dict:
            raise _RpcError(INVALID_PARAMS, "Params must be an object.")
        result = _handle(request, row, method, params)
    except _RpcError as rpc_error:
        return _rpc_error(rpc_error.code, rpc_error.message, HTTPStatus.OK, message_id)
    return _read_response({"jsonrpc": "2.0", "id": message_id, "result": result}, HTTPStatus.OK)
