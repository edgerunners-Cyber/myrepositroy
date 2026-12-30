#!/usr/bin/env python3
"""Fixed external bridge for TAP link planning.

It reuses the legacy pid parser, known campaigns, and region cipher snapshot.
It never obtains a token, refreshes a token, or sends a TikTok request.
"""

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace


def canonical_json(value) -> str:
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        return (
            "{"
            + ",".join(
                json.dumps(key, ensure_ascii=False) + ":" + canonical_json(value[key])
                for key in sorted(value)
            )
            + "}"
        )
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def sha256_json(value) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def load_legacy_module(package_root: Path):
    source = (package_root / "tiktokshop-佣金链接.py").resolve()
    if source.parent != package_root or not source.is_file():
        raise RuntimeError("Legacy TAP module missing")
    spec = importlib.util.spec_from_file_location("legacy_tap_links", source)
    if spec is None or spec.loader is None:
        raise RuntimeError("Legacy TAP module cannot load")
    module = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stdout(io.StringIO()):
        spec.loader.exec_module(module)
    return module


def source_identities(path: Path):
    raw = path.read_text(encoding="utf-8")
    identities = {}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        for line in raw.splitlines():
            pid = line.strip()
            if pid and not pid.startswith("#"):
                identities.setdefault(pid, None)
        return identities

    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = data.get("products") or data.get("pids") or data.get("product_ids") or []
    else:
        items = []
    for item in items:
        if isinstance(item, dict):
            pid = str(item.get("pid") or item.get("product_id") or "").strip()
            record_id = item.get("record_id") or item.get("row_id")
        else:
            pid = str(item).strip()
            record_id = None
        if pid:
            identities.setdefault(pid, str(record_id) if record_id else None)
    return identities


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    request_path = Path(args.request).resolve()
    job_root = request_path.parent
    request = json.loads(request_path.read_text(encoding="utf-8"))
    if (
        request.get("schema_version") != "external-workflow-request.v1"
        or request.get("command") != "tap.plan"
        or request.get("workflow_code") != "tap_link_export"
    ):
        raise RuntimeError("TAP plan request identity invalid")

    source = (job_root / request["source_file"]).resolve()
    input_root = (job_root / "input").resolve()
    if input_root not in source.parents or source.suffix.lower() not in {".json", ".txt"}:
        raise RuntimeError("TAP source path invalid")
    package_root = Path(request["source_package_root"]).resolve()
    module = load_legacy_module(package_root)

    options = request.get("options") or {}
    rate = options.get("creator_commission_rate")
    if isinstance(rate, bool) or not isinstance(rate, int) or not 100 <= rate <= 10000:
        raise RuntimeError("creator_commission_rate must be an integer from 100 to 10000")
    requested_campaign = options.get("campaign_id")
    if requested_campaign is not None and (
        not isinstance(requested_campaign, str)
        or not requested_campaign.isdigit()
        or len(requested_campaign) > 32
    ):
        raise RuntimeError("TAP campaign_id invalid")

    legacy_args = SimpleNamespace(
        product_ids=None,
        product_ids_file=str(source),
        from_products=False,
        campaign=requested_campaign,
    )
    with contextlib.redirect_stdout(io.StringIO()):
        product_ids = module.collect_ids(legacy_args, None, None, None, [])
    identities = source_identities(source)
    if len(product_ids) > 2000:
        raise RuntimeError("TAP pid input exceeds 2000 products")

    known = [
        {
            "id": str(item.get("id")),
            "region": str(item.get("region") or "").upper(),
            "name": str(item.get("name") or ""),
        }
        for item in module.KNOWN_CAMPAIGNS
        if isinstance(item, dict) and item.get("id")
    ]
    if requested_campaign:
        known = [item for item in known if item["id"] == requested_campaign]
    ciphers = {
        str(region).upper(): cipher
        for region, cipher in module.FALLBACK_CIPHERS
    }
    candidates = []
    blocked = []
    for pid in product_ids:
        record_id = identities.get(pid)
        if len(known) != 1:
            blocked.append(
                {
                    "product_id": pid,
                    "record_id": record_id,
                    "reason": "campaign_membership_requires_exact_mapping"
                    if not known
                    else "multiple_campaigns_require_selection",
                }
            )
            continue
        campaign = known[0]
        cipher = ciphers.get(campaign["region"])
        if not cipher:
            blocked.append(
                {
                    "product_id": pid,
                    "record_id": record_id,
                    "reason": "category_asset_cipher_unresolved",
                }
            )
            continue
        basis = {
            "campaignId": campaign["id"],
            "productId": pid,
            "categoryAssetCipher": cipher,
            "creatorCommissionRate": rate,
            "sourceRowId": record_id,
        }
        candidates.append(
            {
                "state": "factory_plan_candidate",
                "tool_name": "tiktok.affiliate_partner.campaign_product_link.generate",
                "plan": basis,
                "plan_sha256": sha256_json(basis),
                "requires_read_only_precheck": True,
                "execution_authority": "none",
            }
        )

    result = {
        "schema_version": "external-workflow-result.v1",
        "command": "tap.plan",
        "workflow_code": "tap_link_export",
        "stage": "tap_candidate_plan",
        "ok": len(blocked) == 0,
        "external_writes": 0,
        "execution_authority": "none",
        "network_required": False,
        "input_sha256": request["input_sha256"],
        "generated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "summary": {
            "products": len(product_ids),
            "plan_candidates": len(candidates),
            "blocked": len(blocked),
            "requires_precheck": True,
            "next_stage": "approved_official_plan_builder",
        },
        "candidates": candidates,
        "blocked": blocked,
    }
    output = Path(args.output)
    temporary = output.with_name(output.name + f".{os.getpid()}.tmp")
    try:
        temporary.write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        os.replace(temporary, output)
    finally:
        if temporary.exists():
            temporary.unlink()


if __name__ == "__main__":
    main()
