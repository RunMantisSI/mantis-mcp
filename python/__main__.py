"""Run the Mantis Model Context Protocol server over standard input and output."""
import json
import re
from typing import Any, Literal
from mcp.server import MCPServer
from mcp.types import CallToolResult, TextContent, ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field

from .client import MantisClient, MantisClientError, inline_media, segment

READ = ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=True)
WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=True)
JOB = r"0x[0-9a-f]{64}"
JOB_LOOKUP = r"(?:0x|MANTIS-)[0-9a-f]{64}"
MODEL = r"m_[0-9a-f]{20}"
DECIMAL_USD = re.compile(r"(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,12})?")
CREDIT_CEILING = re.compile(r"[1-9][0-9]{0,18}")
CANCEL_DISPOSITIONS = frozenset({"accepted", "active", "unconfirmed"})
PRICING_VERSION = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}")
PRICING_FIELD = re.compile(r"[a-z][a-z0-9_]{0,63}")
RATE_SETTING = re.compile(r"[a-zA-Z0-9_.:-]{1,32}")
CREDIT_RATE = re.compile(r"(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,8})?")
PRICE_ROW_FIELDS = {"id", "name", "operation", "workflow", "status", "unit", "rates"}
PRICE_UNITS = ("second", "image", "request", "source_second", "combined_second", "thousand_video_tokens", "draft_second")
METER_KINDS = ("source_seconds", "combined_seconds", "video_tokens", "output_seconds_with_video", "image_tier", "draft_seconds")
METER_REQUIRED_FIELDS = {"kind", "video_fields", "image_fields", "notes"}
METER_LIMITS = {"minimum_video_seconds": (0, 3600), "maximum_video_seconds": (1, 3600),
                "maximum_images": (1, 64), "maximum_prompt_characters": (1, 4000)}
INVALID_LABEL_CHARACTERS = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")


class PricingInputs(BaseModel):
    """Supply the inputs specified by the selected model price meter."""

    model_config = ConfigDict(extra="forbid")
    video_seconds: int = Field(default_factory=lambda: None, strict=True, ge=0, le=3600,
                               description="Sum the duration of the source clips, rounding each clip up to a whole second.")
    video_input: bool = Field(default_factory=lambda: None, strict=True,
                              description="Whether this order includes a video reference.")
    image_count: int = Field(default_factory=lambda: None, strict=True, ge=0, le=64,
                            description="Number of input images.")
    draft_job_id: str = Field(default_factory=lambda: None, strict=True, max_length=71, pattern=f"^{JOB_LOOKUP}$",
                             description="MANTIS ID of your completed draft.")


def selection_payload(options, pricing_inputs):
    payload = {"options": options}
    if pricing_inputs is not None:
        payload["pricing_inputs"] = pricing_inputs.model_dump(exclude_unset=True)
    return payload


def matches(pattern, value):
    return type(value) is str and re.fullmatch(pattern, value) is not None


def valid_label(value, limit):
    return type(value) is str and 1 <= len(value) <= limit and INVALID_LABEL_CHARACTERS.search(value) is None


def valid_meter(value):
    if (type(value) is not dict or value.keys() - METER_LIMITS.keys() != METER_REQUIRED_FIELDS
            or value["kind"] not in METER_KINDS):
        return False
    for fields in (value["video_fields"], value["image_fields"]):
        if type(fields) is not list or len(fields) > 32 or any(not matches(PRICING_FIELD, field) for field in fields):
            return False
    for key, (lower, upper) in METER_LIMITS.items():
        if key in value and (type(value[key]) is not int or not lower <= value[key] <= upper):
            return False
    notes = value["notes"]
    return (value.get("minimum_video_seconds", 0) <= value.get("maximum_video_seconds", 3600)
            and type(notes) is list and len(notes) <= 16 and all(valid_label(note, 512) for note in notes))


def valid_rate(value):
    if (type(value) is not dict or value.keys() != {"credit", "settings"}
            or not matches(CREDIT_RATE, value["credit"]) or not value["credit"].strip("0.")):
        return False
    settings = value["settings"]
    return (type(settings) is dict and len(settings) <= 12
            and ("video_input" not in settings or type(settings["video_input"]) is bool)
            and all(matches(PRICING_FIELD, key) and (
                type(setting) is bool or (type(setting) is int and 0 <= setting <= 3600) or matches(RATE_SETTING, setting)
            ) for key, setting in settings.items()))


def valid_price_listing(value):
    if (type(value) is not dict or value.keys() != {"version", "models"} or not matches(PRICING_VERSION, value["version"])
            or type(value["models"]) is not list or len(value["models"]) > 100):
        return False
    seen = set()
    for row in value["models"]:
        if (type(row) is not dict or row.keys() - {"meter"} != PRICE_ROW_FIELDS
                or not matches(MODEL, row["id"]) or row["id"] in seen
                or not valid_label(row["name"], 128) or not valid_label(row["operation"], 128)
                or row["workflow"] not in ("image", "video") or row["status"] not in ("priced", "unavailable")
                or type(row["rates"]) is not list or len(row["rates"]) > 64
                or ("meter" in row and not valid_meter(row["meter"]))):
            return False
        if row["status"] == "priced":
            if row["unit"] not in PRICE_UNITS or not row["rates"] or not all(valid_rate(rate) for rate in row["rates"]):
                return False
        elif row["unit"] is not None or row["rates"]:
            return False
        seen.add(row["id"])
    return True


def valid_admission(value, model_id):
    if type(value) is not dict or value.keys() - {"reason"} != {
        "model_id", "disposition", "estimated_usd", "cost_ceiling_usdc", "expires_at",
    } or value["model_id"] != model_id:
        return False
    disposition = value["disposition"]
    estimate, ceiling, expiry = value["estimated_usd"], value["cost_ceiling_usdc"], value["expires_at"]
    if "reason" in value and (disposition != "unavailable" or value["reason"] != "price_estimate_not_numeric"):
        return False
    if estimate is not None and (type(estimate) is not str or DECIMAL_USD.fullmatch(estimate) is None):
        return False
    if disposition == "admitted":
        return (type(ceiling) is str and CREDIT_CEILING.fullmatch(ceiling) is not None and int(ceiling) < 2**63
                and type(expiry) is int and 0 < expiry <= 2**53 - 1)
    if ceiling is not None or expiry is not None:
        return False
    return (disposition == "quote_only" and estimate is not None) or (disposition == "unavailable" and estimate is None)


def make_server(client):
    server = MCPServer("Mantis", title="Mantis Studio", version="1.0.1", log_level="ERROR")

    @server.tool(annotations=READ)
    async def list_models(workflow: Literal["image","video"] | None=None, search: str="", offset: int=0, limit: int=50) -> dict[str,Any]:
        """Find image and video models and their generation modes. Results are paginated."""
        query = {"search": search,"offset": offset,"limit": limit}
        if workflow: query["workflow"] = workflow
        return await client.request("GET", "/v1/models", query=query, public=True)

    @server.tool(annotations=READ)
    async def describe_model(model_id: str) -> dict[str,Any]:
        """Read the model's exact quality, size, duration and reference controls before preparing a job."""
        return await client.request("GET", "/v1/models/"+segment(model_id,MODEL), public=True)

    @server.tool(annotations=READ)
    async def list_generation_prices() -> CallToolResult:
        """List Mantis CREDIT rates and the pricing inputs required for each model."""
        value = await client.request("GET", "/v1/pricing", public=True)
        if not valid_price_listing(value):
            raise MantisClientError("unexpected_studio_response")
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        return CallToolResult(content=[TextContent(type="text", text=text)], structuredContent=value)

    @server.tool(annotations=READ)
    async def estimate_generation(
        model_id: str, options: dict[str, Any], pricing_inputs: PricingInputs = Field(default_factory=lambda: None),
    ) -> dict[str, Any]:
        """Estimate the price of exact model settings without submitting a generation."""
        path = f"/v1/models/{segment(model_id, MODEL)}/estimate"
        value = await client.request("POST", path, payload=selection_payload(options, pricing_inputs))
        if (
            value.keys() != {"model_id", "estimated_usd", "observed_at"} or value["model_id"] != model_id
            or type(value["estimated_usd"]) is not str or DECIMAL_USD.fullmatch(value["estimated_usd"]) is None
            or type(value["observed_at"]) not in (int, float) or not 0 < value["observed_at"] < 2**63
        ):
            raise MantisClientError("unexpected_studio_response")
        return value

    @server.tool(annotations=READ)
    async def check_generation_availability(
        model_id: str, options: dict[str, Any],
        retention_seconds: int = Field(default_factory=lambda: None, strict=True, ge=3600, le=604800,
                                       description="Requested retention in seconds, from 3600 to 604800."),
        pricing_inputs: PricingInputs = Field(default_factory=lambda: None),
    ) -> dict[str, Any]:
        """Check whether this model can run with your selected options and retention period."""
        payload = selection_payload(options, pricing_inputs)
        if retention_seconds is not None:
            payload["retention_seconds"] = retention_seconds
        path = f"/v1/models/{segment(model_id, MODEL)}/admission"
        value = await client.request("POST", path, payload=payload)
        if not valid_admission(value, model_id):
            raise MantisClientError("unexpected_studio_response")
        return value

    @server.tool(annotations=WRITE)
    async def open_session(idempotency_key: str, access_seconds: int, retention_seconds: int) -> dict[str,Any]:
        """Open a temporary studio session. Reuse one stable idempotency key on retries."""
        return await client.request("POST","/v1/creative-sessions",payload={
            "idempotency_key":idempotency_key,"access_seconds":access_seconds,"retention_seconds":retention_seconds})

    @server.tool(annotations=WRITE)
    async def prepare_generation(
        session_id: str, idempotency_key: str, model_id: str,
        workflow: Literal["image", "video"], options: dict[str, Any],
        pricing_inputs: PricingInputs = Field(default_factory=lambda: None),
    ) -> dict[str, Any]:
        """Check an exact model and its settings and return the job and CREDIT price."""
        payload = selection_payload(options, pricing_inputs)
        payload.update(idempotency_key=idempotency_key, workflow=workflow, model_id=segment(model_id, MODEL))
        return await client.request("POST", "/v1/creative-sessions/" + segment(session_id, JOB) + "/jobs", payload=payload)

    @server.tool(annotations=WRITE)
    async def upload_reference(job_id: str, field: str, mime_type: str, base64_content: str) -> dict[str,Any]:
        """Attach image, video or audio bytes to an authorized job. Returns an opaque Mantis reference."""
        if mime_type not in {"image/jpeg","image/png","image/webp","image/avif","video/mp4","video/webm",
                             "video/quicktime","audio/wav","audio/mpeg","audio/mp4","audio/ogg"}:
            raise MantisClientError("unsupported_media_type")
        return await client.request("POST","/v1/jobs/"+segment(job_id,JOB)+"/references/"+segment(field,r"[a-z][a-z0-9_]{0,62}"),
                                    body=inline_media(base64_content),mime=mime_type)

    @server.tool(annotations=WRITE)
    async def generate(
        job_id: str, prompt: str = "", inputs: dict[str, Any] | None = None,
        accepted_price_usdc: str = Field(default_factory=lambda: None, strict=True, max_length=19),
    ) -> dict[str, Any]:
        """Generate charges the CREDIT price shown for your order. If the order fails, Mantis returns the charge to your balance."""
        body = {"prompt":prompt}
        if inputs: body["inputs"] = inputs
        if accepted_price_usdc is not None:
            if CREDIT_CEILING.fullmatch(accepted_price_usdc) is None or int(accepted_price_usdc) >= 2**63:
                raise MantisClientError("invalid_studio_request")
            body["accepted_price_usdc"] = accepted_price_usdc
        return await client.request("POST","/v1/jobs/"+segment(job_id,JOB)+"/input", payload=body)

    @server.tool(annotations=READ)
    async def job_status(job_id: str) -> dict[str,Any]:
        """Look up a job receipt by its Mantis ID or job ID."""
        return await client.request("GET","/v1/jobs/"+segment(job_id,JOB_LOOKUP))

    @server.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=True))
    async def cancel_generation(job_id: str) -> dict[str, Any]:
        """Request cancellation of your job. Check job status for the final outcome."""
        path = f"/v1/jobs/{segment(job_id, JOB)}/cancel"
        value = await client.request("POST", path, payload={})
        if (
            value.keys() != {"job_id", "disposition"} or value["job_id"] != job_id
            or type(value["disposition"]) is not str or value["disposition"] not in CANCEL_DISPOSITIONS
        ):
            raise MantisClientError("unexpected_studio_response")
        return value

    @server.tool(annotations=READ)
    async def session_jobs(session_id: str) -> dict[str,Any]:
        """List job receipts belonging to this studio session."""
        return await client.request("GET","/v1/creative-sessions/"+segment(session_id,JOB)+"/jobs")

    @server.tool(annotations=READ)
    async def read_media(job_id: str, asset_index: int=0) -> dict[str,Any]:
        """Read one job output while the session is open. Returns bytes in base64, up to 32 MiB."""
        return await client.request("GET","/v1/jobs/"+segment(job_id,JOB)+"/media",query={"asset":asset_index},media=True)

    @server.tool(annotations=ToolAnnotations(readOnlyHint=False,destructiveHint=True,openWorldHint=True))
    async def close_session(session_id: str) -> dict[str,Any]:
        """Close the session created by this agent, revoke media access and request cleanup."""
        return await client.request("DELETE","/v1/creative-sessions/"+segment(session_id,JOB))

    return server


def main():
    try:
        client = MantisClient.configured()
    except MantisClientError as error:
        raise SystemExit(str(error)) from None
    make_server(client).run(transport="stdio")


if __name__ == "__main__":
    main()
