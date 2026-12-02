# Mantis MCP

Use Mantis's 14 image and video tools from an MCP-compatible chat client. Browse models, check prices, prepare a generation and retrieve the result while the session is open.

The catalog lists 68 image and video modes. Use `check_generation_availability` to confirm whether your selected model, settings and retention can run.

## Install

Use Node.js 22 or later. Install the supplied package with `npm install --global ./runmantis-mcp-1.0.1.tgz` and start it with `runmantis-mcp`.

## Connect a chat client

```json
{
  "mcpServers": {
    "mantis": {
      "command": "runmantis-mcp"
    }
  }
}
```

Model browsing is public. To generate, connect your wallet at [MANTIS Keys](https://app.runmantis.si/keys) and create a key with Read and Generate access. Copy it when it appears, add it as `MANTIS_AGENT_KEY` in your agent client’s secret settings, and reconnect the MCP server. The key spends that wallet’s available CREDIT. Manage the key’s expiry or revoke it from Keys. Withdrawals require a wallet signature.

## Check generation prices

C = Credits. Per-second rates appear as `C / second`.

Call `list_generation_prices` to see Mantis CREDIT rates and each model’s pricing meter. Include the meter’s `pricing_inputs` in `estimate_generation`, `check_generation_availability` and `prepare_generation`. Omit `pricing_inputs` for models without a meter.

| Meter | Pricing inputs |
| --- | --- |
| `source_seconds`, `video_tokens` | `video_seconds`, the sum of source clip durations after rounding each clip up to a whole second. |
| `combined_seconds` | `video_seconds` calculated the same way, plus `image_count` for the input images. |
| `output_seconds_with_video` | `video_input`, set to `true` when you include a video reference or `false` otherwise. |
| `image_tier` | `image_count`, the number of input images. |
| `draft_seconds` | `draft_job_id`, the MANTIS ID of your completed draft. |

To finalize a draft, use the wallet or API key that created it. Pass the same MANTIS ID as `inputs.draft_id` to `generate`. The draft needs no upload.

Use the measured `duration_seconds` in a fresh price review if the media changes the price.

Show the user the `order_price_usdc` returned by `prepare_generation`. After the user accepts, pass that exact value as `accepted_price_usdc` to `generate`. A value of `"4000"` represents 0.004 CREDIT.

To browse a local Mantis API, set `MANTIS_LOCAL_PORT` to its port and leave `MANTIS_AGENT_KEY` unset. For a locally configured host, set `MANTIS_API_ORIGIN` to that API's HTTPS origin.
