#!/usr/bin/env python3
"""Fixed external bridge for the legacy listing table normalizer.

This bridge only reuses pure table parsing, SKU merging, and image extraction.
It never imports credential values and never calls Feishu or TikTok.
"""

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_legacy_module(package_root: Path):
    source = (package_root / "feishu-bitable-自动同步.py").resolve()
    if source.parent != package_root or not source.is_file():
        raise RuntimeError("Legacy listing table module missing")
    spec = importlib.util.spec_from_file_location("legacy_listing_table", source)
    if spec is None or spec.loader is None:
        raise RuntimeError("Legacy listing table module cannot load")
    module = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stdout(io.StringIO()):
        spec.loader.exec_module(module)
    return module


def image_artifacts(job_root: Path, image_directory):
    if not image_directory:
        return []
    root = Path(image_directory).resolve()
    input_root = (job_root / "input").resolve()
    if root != input_root and input_root not in root.parents:
        raise RuntimeError("Extracted image directory escaped job input")
    if not root.exists():
        return []
    output = []
    for target in sorted(root.rglob("*")):
        if target.is_symlink() or not target.is_file():
            continue
        output.append(
            {
                "path": target.relative_to(job_root).as_posix(),
                "name": target.name,
                "bytes": target.stat().st_size,
                "sha256": sha256_file(target),
            }
        )
    return output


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
        or request.get("command") != "listing.plan"
        or request.get("workflow_code") != "auto_listing"
    ):
        raise RuntimeError("Listing plan request identity invalid")

    source = (job_root / request["source_file"]).resolve()
    input_root = (job_root / "input").resolve()
    if input_root not in source.parents or source.suffix.lower() not in {".xlsx", ".xlsm"}:
        raise RuntimeError("Listing source path invalid")
    package_root = Path(request["source_package_root"]).resolve()
    module = load_legacy_module(package_root)

    options = request.get("options") or {}
    sheet_name = options.get("sheet_name") or ""
    if not isinstance(sheet_name, str) or len(sheet_name) > 200:
        raise RuntimeError("Listing sheet name invalid")
    merge_same_product = options.get("merge_same_product", True)
    if not isinstance(merge_same_product, bool):
        raise RuntimeError("Listing merge option invalid")
    batch_shop_code = options.get("shop_code") or None
    if batch_shop_code is not None and (
        not isinstance(batch_shop_code, str)
        or not batch_shop_code
        or len(batch_shop_code) > 64
        or not all(char.isalnum() or char in "_-" for char in batch_shop_code)
    ):
        raise RuntimeError("Listing batch shop_code invalid")
    scope = request.get("store_scope") or {}
    scope_stores = {
        item["store_code"]: item
        for item in scope.get("stores", [])
        if isinstance(item, dict) and isinstance(item.get("store_code"), str)
    }
    if not scope_stores or scope.get("execution_permission") != "approved":
        raise RuntimeError("Listing approved store scope missing")
    runtime_profiles = options.get("runtime_profiles") or {}
    if not isinstance(runtime_profiles, dict) or len(runtime_profiles) > 200:
        raise RuntimeError("Listing runtime profiles invalid")
    checked_runtime_profiles = {}
    for shop_code, profile in runtime_profiles.items():
        if (
            not isinstance(shop_code, str)
            or not shop_code
            or len(shop_code) > 64
            or not isinstance(profile, dict)
            or set(profile) != {"currency", "warehouse_id"}
        ):
            raise RuntimeError("Listing runtime profile invalid")
        runtime_currency = str(profile.get("currency") or "")
        runtime_warehouse = str(profile.get("warehouse_id") or "")
        if (
            not re.fullmatch(r"[A-Z]{3}", runtime_currency)
            or not re.fullmatch(r"\d{1,30}", runtime_warehouse)
        ):
            raise RuntimeError("Listing runtime profile values invalid")
        checked_runtime_profiles[shop_code] = {
            "currency": runtime_currency,
            "warehouse_id": runtime_warehouse,
        }

    with contextlib.redirect_stdout(io.StringIO()):
        records, meta = module.read_source(str(source), sheet=sheet_name)
        if merge_same_product:
            records = module.merge_by_product(records)
    if len(records) > 5000:
        raise RuntimeError("Listing table exceeds 5000 normalized product rows")

    normalized_products = []
    blocked_items = []
    for index, record in enumerate(records, start=1):
        row_shop_code = str(record.get("Shop Code") or "").strip()
        shop_code = batch_shop_code or row_shop_code
        reason = None
        if not shop_code:
            reason = "shop_code_missing"
        elif batch_shop_code and row_shop_code and row_shop_code != batch_shop_code:
            reason = "shop_code_conflict"
        elif shop_code not in scope_stores:
            reason = "shop_code_not_approved"
        elif (
            scope_stores[shop_code].get("source_profile_configured") is not True
            and shop_code not in checked_runtime_profiles
        ):
            reason = "runtime_store_profile_pending"
        if reason:
            blocked_items.append(
                {
                    "row": index,
                    "product_name": str(record.get("商品名称") or "")[:200],
                    "shop_code": shop_code or None,
                    "reason": reason,
                }
            )
            continue

        record["Shop Code"] = shop_code
        profile = module.SHOP_META.get(shop_code) or {}
        runtime_profile = checked_runtime_profiles.get(shop_code) or {}
        currency = runtime_profile.get("currency") or profile.get("currency")
        warehouse_id = (
            runtime_profile.get("warehouse_id") or profile.get("warehouse")
        )
        if not record.get("币种") and currency:
            record["币种"] = currency
        if not record.get("仓库ID") and warehouse_id:
            record["仓库ID"] = warehouse_id
        normalized_products.append(record)

    artifacts = image_artifacts(job_root, meta.get("images"))
    result = {
        "schema_version": "external-workflow-result.v1",
        "command": "listing.plan",
        "workflow_code": "auto_listing",
        "stage": "listing_table_normalized",
        "ok": len(blocked_items) == 0,
        "external_writes": 0,
        "execution_authority": "none",
        "network_required": False,
        "input_sha256": request["input_sha256"],
        "generated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "summary": {
            "normalized_products": len(normalized_products),
            "blocked_products": len(blocked_items),
            "extracted_images": len(artifacts),
            "merge_same_product": merge_same_product,
            "batch_shop_code": batch_shop_code,
            "next_stage": "business_rule_payload_builder",
        },
        "column_map": meta.get("col_map") or {},
        "products": normalized_products,
        "blocked": blocked_items,
        "image_artifacts": artifacts,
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
