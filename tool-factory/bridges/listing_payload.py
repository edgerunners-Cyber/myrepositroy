#!/usr/bin/env python3
"""Build exact listing draft bodies with the locked legacy payload rules.

Copy generation and image upload are separate stages. This bridge never calls
DeepSeek, Feishu or TikTok and never reads provider credentials from the
legacy module for network use.
"""

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import sys
import types
from datetime import datetime, timezone
from pathlib import Path


def load_legacy_module(package_root: Path):
    try:
        import fcntl  # noqa: F401
    except ModuleNotFoundError:
        compatibility = types.ModuleType("fcntl")
        compatibility.LOCK_EX = 2
        compatibility.LOCK_UN = 8
        compatibility.flock = lambda *_args, **_kwargs: None
        sys.modules["fcntl"] = compatibility
    source = (package_root / "tiktokshop-自动上架.py").resolve()
    if source.parent != package_root or not source.is_file():
        raise RuntimeError("Legacy listing payload module missing")
    spec = importlib.util.spec_from_file_location("legacy_listing_payload", source)
    if spec is None or spec.loader is None:
        raise RuntimeError("Legacy listing payload module cannot load")
    module = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stdout(io.StringIO()):
        spec.loader.exec_module(module)
    module.print = lambda *_args, **_kwargs: None
    return module


def checked_text(value, label, maximum=200):
    if not isinstance(value, str) or not value or len(value) > maximum:
        raise RuntimeError(f"{label} invalid")
    return value


def parse_skus(product):
    sku_text = checked_text(product.get("sku_price_lines"), "sku_price_lines", 10000)
    stock_text = product.get("stock_lines") or ""
    if not isinstance(stock_text, str) or len(stock_text) > 10000:
        raise RuntimeError("stock_lines invalid")
    stock_lines = [line.strip() for line in stock_text.splitlines()]
    skus = []
    for index, raw_line in enumerate(sku_text.splitlines()):
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(":")
        if len(parts) >= 2 and re.search(r"\d", parts[-1]):
            code = ":".join(parts[:-1]).strip()
            price = parts[-1].strip()
        else:
            code = line
            price = ""
        stock = (
            stock_lines[index]
            if index < len(stock_lines) and stock_lines[index]
            else (
                stock_lines[0]
                if stock_lines and stock_lines[0]
                else "5"
            )
        )
        skus.append({"code": code, "price": price, "stock": stock or "0"})
    if not skus:
        raise RuntimeError("sku_price_lines empty")
    return skus


def checked_images(images):
    if not isinstance(images, list) or not images or len(images) > 20:
        raise RuntimeError("uploaded_images invalid")
    output = []
    for item in images:
        if not isinstance(item, dict):
            raise RuntimeError("uploaded image invalid")
        if set(item) - {"uri", "url", "name"}:
            raise RuntimeError("uploaded image field invalid")
        uri = checked_text(item.get("uri"), "uploaded image uri", 1000)
        url = item.get("url") or ""
        name = item.get("name") or ""
        if not isinstance(url, str) or len(url) > 2000:
            raise RuntimeError("uploaded image url invalid")
        if not isinstance(name, str) or len(name) > 240:
            raise RuntimeError("uploaded image name invalid")
        output.append({"uri": uri, "url": url, "name": name})
    return output


def checked_copy(product):
    copy = product.get("copy")
    if not isinstance(copy, dict) or set(copy) != {"title", "description"}:
        raise RuntimeError("listing copy invalid")
    title = checked_text(copy.get("title"), "listing copy title", 255)
    description = checked_text(
        copy.get("description"),
        "listing copy description",
        10000,
    )
    return title, description


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    request_path = Path(args.request).resolve()
    job_root = request_path.parent
    request = json.loads(request_path.read_text(encoding="utf-8"))
    source = (job_root / request["source_file"]).resolve()
    input_root = (job_root / "input").resolve()
    if (
        request.get("schema_version") != "external-workflow-request.v1"
        or request.get("command") != "listing.payload"
        or request.get("workflow_code") != "auto_listing"
    ):
        raise RuntimeError("Listing payload request identity invalid")
    if input_root not in source.parents or source.suffix.lower() != ".json":
        raise RuntimeError("Listing payload plan input path invalid")
    plan_input = json.loads(source.read_text(encoding="utf-8"))
    if (
        not isinstance(plan_input, dict)
        or plan_input.get("schema_version") != "workflow-listing-payload-request.v1"
        or set(plan_input) != {"schema_version", "shop_profiles", "products"}
    ):
        raise RuntimeError("Listing payload plan input invalid")
    products = plan_input.get("products")
    profiles = plan_input.get("shop_profiles")
    if (
        not isinstance(products, list)
        or not products
        or len(products) > 5000
        or not isinstance(profiles, dict)
    ):
        raise RuntimeError("Listing payload plan collection invalid")

    package_root = Path(request["source_package_root"]).resolve()
    module = load_legacy_module(package_root)

    prepared = []
    blocked = []
    raw_locations = {}
    for index, product in enumerate(products):
        if (
            not isinstance(product, dict)
            or product.get("index") != index
            or set(product) - {
                "index",
                "shop_code",
                "product_name",
                "sku_price_lines",
                "stock_lines",
                "remark",
                "brand_id",
                "category_id",
                "copy",
                "uploaded_images",
            }
        ):
            blocked.append({"index": index, "reason": "product_input_invalid"})
            continue
        try:
            product_name = checked_text(
                product.get("product_name"),
                "product_name",
                255,
            )
            shop_code = checked_text(product.get("shop_code"), "shop_code", 64)
            profile = profiles.get(shop_code)
            if not isinstance(profile, dict):
                raise RuntimeError("shop profile missing")
            currency = checked_text(profile.get("currency"), "currency", 3)
            warehouse_id = checked_text(
                profile.get("warehouse_id"),
                "warehouse_id",
                64,
            )
            if not re.fullmatch(r"[A-Z]{3}", currency):
                raise RuntimeError("currency invalid")
            if not re.fullmatch(r"\d{1,30}", warehouse_id):
                raise RuntimeError("warehouse_id invalid")
            category_id = product.get("category_id")
            if (
                not isinstance(category_id, str)
                or not re.fullmatch(r"\d{1,30}", category_id)
            ):
                raise RuntimeError("category_id invalid")
            skus = parse_skus(product)
            images = checked_images(product.get("uploaded_images"))
            copy_title, copy_description = checked_copy(product)
            remark = product.get("remark") or ""
            brand_id = product.get("brand_id") or "0"
            if not isinstance(remark, str) or len(remark) > 2000:
                raise RuntimeError("remark invalid")
            if not isinstance(brand_id, str) or len(brand_id) > 30:
                raise RuntimeError("brand_id invalid")
            p = {
                "name": product_name,
                "skus": skus,
                "remark": remark,
                "brand_id": brand_id,
                "category_id": category_id,
                "image": "",
                "pid": "",
                "record_id": "",
            }
            hard, _soft = module.check_banned(product_name, remark)
            if hard:
                raise RuntimeError("listing copy blocked by banned terms")
            for sku_index, sku in enumerate(skus):
                code = sku.get("code") or ""
                if not code:
                    raise RuntimeError("sku code empty")
                key = code.casefold()
                raw_locations.setdefault(key, []).append((index, sku_index))
            prepared.append({
                "index": index,
                "shop_code": shop_code,
                "currency": currency,
                "warehouse_id": warehouse_id,
                "product": p,
                "images": images,
                "copy_title": copy_title,
                "copy_description": copy_description,
            })
        except Exception:
            blocked.append({"index": index, "reason": "product_payload_input_invalid"})

    blocked_indices = {item["index"] for item in blocked}
    duplicate_raw_indices = {
        location[0]
        for locations in raw_locations.values()
        if len(locations) > 1
        for location in locations
    }
    candidates = []
    seller_locations = {}
    for item in prepared:
        if item["index"] in duplicate_raw_indices:
            blocked.append({
                "index": item["index"],
                "reason": "sku_code_duplicate",
            })
            blocked_indices.add(item["index"])
            continue
        module.CURRENCY = item["currency"]
        module.WAREHOUSE_ID = item["warehouse_id"]
        module.GEN_DIR = Path("/nonexistent-workflow-scene-dir")
        copy_title = item["copy_title"]
        copy_description = item["copy_description"]
        module.gen_english = lambda _title, _product: (
            copy_title,
            copy_description,
        )
        module.LANG_MS = False
        with contextlib.redirect_stdout(io.StringIO()):
            payload = module.build_payload(item["product"], item["images"])
        if not isinstance(payload, dict):
            blocked.append({
                "index": item["index"],
                "reason": "product_payload_build_failed",
            })
            blocked_indices.add(item["index"])
            continue
        payload["category_id"] = item["product"]["category_id"]
        payload["save_mode"] = "AS_DRAFT"
        payload.pop("pre_sale", None)
        payload_skus = payload.get("skus") or []
        if not payload_skus or any(
            not isinstance(sku, dict) for sku in payload_skus
        ):
            blocked.append({
                "index": item["index"],
                "reason": "product_payload_build_failed",
            })
            blocked_indices.add(item["index"])
            continue
        for sku in payload_skus:
            sku["pre_sale"] = {
                "type": "PRE_ORDER",
                "fulfillment_type": {
                    "handling_duration_days": 30,
                },
            }
        seller_skus = []
        for sku_index, sku in enumerate(payload.get("skus") or []):
            seller_sku = sku.get("seller_sku")
            if not isinstance(seller_sku, str) or not seller_sku:
                blocked.append({
                    "index": item["index"],
                    "reason": "seller_sku_missing",
                })
                blocked_indices.add(item["index"])
                break
            key = seller_sku.casefold()
            seller_locations.setdefault(key, []).append(
                (item["index"], sku_index)
            )
            seller_skus.append(seller_sku)
        else:
            candidates.append({
                "index": item["index"],
                "shop_code": item["shop_code"],
                "product_name": item["product"]["name"],
                "payload": payload,
                "seller_skus": seller_skus,
                "zero_price_skus": list(
                    item["product"].get("_skipped_no_price") or []
                ),
            })

    duplicate_seller_indices = {
        location[0]
        for locations in seller_locations.values()
        if len(locations) > 1
        for location in locations
    }
    output_products = []
    for candidate in candidates:
        if candidate["index"] in duplicate_seller_indices:
            blocked.append({
                "index": candidate["index"],
                "reason": "seller_sku_duplicate",
            })
            blocked_indices.add(candidate["index"])
            continue
        output_products.append({
            "index": candidate["index"],
            "shop_code": candidate["shop_code"],
            "product_name": candidate["product_name"],
            "payload": candidate["payload"],
            "seller_skus": candidate["seller_skus"],
            "warnings": (
                ["zero_price_placeholder_applied"]
                if candidate["zero_price_skus"]
                else []
            ),
        })

    output_products.sort(key=lambda item: item["index"])
    blocked.sort(key=lambda item: item["index"])
    result = {
        "schema_version": "external-workflow-result.v1",
        "command": "listing.payload",
        "workflow_code": "auto_listing",
        "stage": "listing_exact_payload_frozen",
        "ok": len(blocked) == 0,
        "external_writes": 0,
        "execution_authority": "none",
        "network_required": False,
        "input_sha256": request["input_sha256"],
        "generated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "summary": {
            "input_products": len(products),
            "planned_products": len(output_products),
            "blocked_products": len(blocked),
            "unique_seller_skus": not duplicate_seller_indices,
            "next_stage": "product_image_upload_then_fixed_draft_create",
        },
        "products": output_products,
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
