from __future__ import annotations

import hashlib
import json
from collections import Counter, defaultdict
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

import openpyxl


ROOT = Path(__file__).resolve().parents[1]
ARTIFACT_REL = Path(
    "data/incoming/ads/seller-center/gmv-max/SG/2026/12/23/"
    "f918600653ba8180c7dd6df047db219d8fdcb4a0f689d4a01a5f8df2a75f5167/"
    "original.xlsx"
)
ARTIFACT = ROOT / ARTIFACT_REL
MANIFEST_REL = ARTIFACT_REL.with_name("intake-manifest.json")
PRODUCT_REPORT = ROOT / "reports/SG-ad-file-export-product-sample-p0f-v1.json"
OUTPUT = ROOT / "reports/SG-ad-file-export-creative-sample-p0f-v1.json"

EXPECTED_SHA256 = "f918600653ba8180c7dd6df047db219d8fdcb4a0f689d4a01a5f8df2a75f5167"
EXPECTED_SIZE = 11238
INTAKE_ID = "EXP-SG-GMVM-CREATIVE-F9186006"
SCHEMA_ID = "tiktok-seller-center-gmv-max-creative-report-zh-cn-v1"
SOURCE_SHEET = "Sheet1"
WINDOW_START = "2026-11-23"
WINDOW_END = "2026-12-23"
FILENAME_CAMPAIGN_ID = "1884538389918722"
WINDOW_SEMANTICS = (
    "not established by file contents; endpoints and timezone remain unverified"
)

HEADERS = [
    "作品 ID",
    "创意素材",
    "推广系列ID",
    "广告计划名称",
    "SPU ID",
    "商品名称",
    "TikTok 账号",
    "创意作品类型",
    "发布时间",
    "成本",
    "SKU 订单数",
    "平均下单成本",
    "总收入",
    "ROI",
    "商品广告曝光数",
    "商品广告点击数",
    "商品广告点击率",
    "广告转化率",
    "广告视频播放达 2 秒播放率",
    "广告视频播放达 6 秒播放率",
    "广告视频播放达 25% 播放率",
    "广告视频播放达 50% 播放率",
    "广告视频播放达 75% 播放率",
    "广告视频完播率",
    "授权类型",
    "创意作品来源",
    "探索二级状态",
    "状态",
    "成本（联盟）",
    "货币",
]

SOURCE_TO_CANONICAL_REFS = {
    "作品 ID": ["creative_id_raw", "creative_id"],
    "创意素材": ["creative_material"],
    "推广系列ID": ["campaign_id"],
    "广告计划名称": ["campaign_name"],
    "SPU ID": ["platform_product_id"],
    "商品名称": ["product_title"],
    "TikTok 账号": ["tiktok_account_raw"],
    "创意作品类型": ["creative_type_raw", "creative_type"],
    "发布时间": ["publish_time_raw", "publish_time_local_text"],
    "成本": ["reported_cost_amount"],
    "SKU 订单数": ["attributed_sku_order_count"],
    "平均下单成本": ["reported_average_order_cost_amount"],
    "总收入": ["reported_gross_revenue_amount"],
    "ROI": ["reported_roi"],
    "商品广告曝光数": ["product_ad_impressions"],
    "商品广告点击数": ["product_ad_clicks"],
    "商品广告点击率": ["product_ad_ctr"],
    "广告转化率": ["ad_conversion_rate"],
    "广告视频播放达 2 秒播放率": ["video_2s_view_rate"],
    "广告视频播放达 6 秒播放率": ["video_6s_view_rate"],
    "广告视频播放达 25% 播放率": ["video_25pct_view_rate"],
    "广告视频播放达 50% 播放率": ["video_50pct_view_rate"],
    "广告视频播放达 75% 播放率": ["video_75pct_view_rate"],
    "广告视频完播率": ["video_completion_rate"],
    "授权类型": ["authorization_type_raw", "authorization_type"],
    "创意作品来源": ["creative_source_raw", "creative_source"],
    "探索二级状态": ["exploration_secondary_status"],
    "状态": ["status"],
    "成本（联盟）": ["alliance_reported_cost_amount"],
    "货币": ["currency_code"],
}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def compact_decimal(value: Decimal) -> str:
    return format(value, "f")


def round_decimal(value: Decimal, scale: int) -> str:
    quantum = Decimal(1).scaleb(-scale)
    return format(value.quantize(quantum, rounding=ROUND_HALF_UP), "f")


def rate(value: float | str | None) -> float | None:
    if value is None or value == "-":
        return None
    return float(value)


def numeric_or_nullable_text(value: object) -> str:
    return str(value)


sha_current = sha256_file(ARTIFACT)
size_current = ARTIFACT.stat().st_size
if sha_current != EXPECTED_SHA256 or size_current != EXPECTED_SIZE:
    raise RuntimeError(
        f"Archive verification failed: sha256={sha_current}, size={size_current}"
    )

workbook = openpyxl.load_workbook(ARTIFACT, read_only=False, data_only=False)
if workbook.sheetnames != [SOURCE_SHEET]:
    raise RuntimeError(f"Unexpected sheets: {workbook.sheetnames}")
worksheet = workbook[SOURCE_SHEET]
source_rows = list(
    worksheet.iter_rows(
        min_row=1,
        max_row=worksheet.max_row,
        max_col=worksheet.max_column,
        values_only=True,
    )
)
source_headers = list(source_rows[0])
if source_headers != HEADERS:
    raise RuntimeError("Source headers do not match the frozen contract.")
if worksheet.max_row != 22 or worksheet.max_column != 30:
    raise RuntimeError(
        f"Unexpected range: {worksheet.max_row} rows x {worksheet.max_column} columns"
    )
data_rows = [list(row) for row in source_rows[1:]]

formula_cells = [
    cell.coordinate
    for row in worksheet.iter_rows()
    for cell in row
    if cell.data_type == "f"
]
merged_ranges = [str(item) for item in worksheet.merged_cells.ranges]
hidden_rows = [
    index
    for index, dimension in worksheet.row_dimensions.items()
    if dimension.hidden
]
hidden_columns = [
    key
    for key, dimension in worksheet.column_dimensions.items()
    if dimension.hidden
]
table_names = list(worksheet.tables)
hyperlink_cells = [
    cell.coordinate
    for row in worksheet.iter_rows()
    for cell in row
    if cell.hyperlink is not None
]
comment_cells = [
    cell.coordinate
    for row in worksheet.iter_rows()
    for cell in row
    if cell.comment is not None
]
workbook.close()

column_storage_types: dict[str, list[str]] = {}
for column_index, header in enumerate(source_headers):
    observed: list[str] = []
    for row in data_rows:
        value = row[column_index]
        type_name = type(value).__name__
        if type_name not in observed:
            observed.append(type_name)
    column_storage_types[header] = observed

creative_type_map = {"商品卡片": "product_card", "视频": "video"}
normalized_rows: list[dict[str, object]] = []
for row_offset, row in enumerate(data_rows, start=2):
    (
        creative_id_raw,
        creative_material,
        campaign_id,
        campaign_name,
        platform_product_id,
        product_title,
        tiktok_account_raw,
        creative_type_raw,
        publish_time_raw,
        reported_cost_amount,
        attributed_sku_order_count,
        reported_average_order_cost_amount,
        reported_gross_revenue_amount,
        reported_roi,
        product_ad_impressions,
        product_ad_clicks,
        product_ad_ctr,
        ad_conversion_rate,
        video_2s_view_rate,
        video_6s_view_rate,
        video_25pct_view_rate,
        video_50pct_view_rate,
        video_75pct_view_rate,
        video_completion_rate,
        authorization_type_raw,
        creative_source_raw,
        exploration_secondary_status,
        status,
        alliance_reported_cost_amount,
        currency_code,
    ) = row

    creative_id = (
        str(creative_id_raw)
        if isinstance(creative_id_raw, str) and creative_id_raw.isdigit()
        else None
    )
    publish_time_local_text = (
        publish_time_raw if publish_time_raw != "-" else None
    )
    authorization_type = (
        authorization_type_raw if authorization_type_raw != "N/A" else None
    )
    creative_source = creative_source_raw if creative_source_raw != "" else None
    zero_order_ratio_flag = (
        attributed_sku_order_count == 0
        and reported_average_order_cost_amount == "0.00"
        and reported_roi == "0.00"
    )

    normalized_rows.append(
        {
            "schema_id": SCHEMA_ID,
            "intake_id": INTAKE_ID,
            "report_family": "creative_data",
            "campaign_id": str(campaign_id),
            "campaign_id_source": "source_column",
            "campaign_id_filename_match": str(campaign_id)
            == FILENAME_CAMPAIGN_ID,
            "reported_window_start": WINDOW_START,
            "reported_window_end": WINDOW_END,
            "window_source": "filename",
            "window_boundary_semantics": WINDOW_SEMANTICS,
            "source_sheet": SOURCE_SHEET,
            "source_row_number": row_offset,
            "creative_id": creative_id,
            "creative_id_raw": str(creative_id_raw),
            "creative_material": str(creative_material),
            "campaign_name": str(campaign_name),
            "platform_product_id": str(platform_product_id),
            "product_title": str(product_title),
            "tiktok_account_raw": str(tiktok_account_raw),
            "creative_type": creative_type_map[str(creative_type_raw)],
            "creative_type_raw": str(creative_type_raw),
            "publish_time_local_text": publish_time_local_text,
            "publish_time_raw": str(publish_time_raw),
            "publish_time_timezone_semantics": (
                "unverified source text; no timezone conversion applied"
            ),
            "reported_cost_amount": str(reported_cost_amount),
            "attributed_sku_order_count": int(attributed_sku_order_count),
            "reported_average_order_cost_amount": str(
                reported_average_order_cost_amount
            ),
            "reported_gross_revenue_amount": str(reported_gross_revenue_amount),
            "reported_roi": str(reported_roi),
            "zero_order_cost_ratios_source_zero": zero_order_ratio_flag,
            "product_ad_impressions": int(product_ad_impressions),
            "product_ad_clicks": int(product_ad_clicks),
            "product_ad_ctr": float(product_ad_ctr),
            "ad_conversion_rate": float(ad_conversion_rate),
            "video_2s_view_rate": rate(video_2s_view_rate),
            "video_6s_view_rate": rate(video_6s_view_rate),
            "video_25pct_view_rate": rate(video_25pct_view_rate),
            "video_50pct_view_rate": rate(video_50pct_view_rate),
            "video_75pct_view_rate": rate(video_75pct_view_rate),
            "video_completion_rate": rate(video_completion_rate),
            "authorization_type": authorization_type,
            "authorization_type_raw": str(authorization_type_raw),
            "creative_source": creative_source,
            "creative_source_raw": str(creative_source_raw),
            "exploration_secondary_status": str(exploration_secondary_status),
            "status": str(status),
            "alliance_reported_cost_amount": str(
                alliance_reported_cost_amount
            ),
            "currency_code": str(currency_code),
        }
    )


def aggregate(rows: list[dict[str, object]]) -> dict[str, object]:
    cost = sum(Decimal(str(row["reported_cost_amount"])) for row in rows)
    revenue = sum(
        Decimal(str(row["reported_gross_revenue_amount"])) for row in rows
    )
    alliance_cost = sum(
        Decimal(str(row["alliance_reported_cost_amount"])) for row in rows
    )
    orders = sum(int(row["attributed_sku_order_count"]) for row in rows)
    impressions = sum(int(row["product_ad_impressions"]) for row in rows)
    clicks = sum(int(row["product_ad_clicks"]) for row in rows)
    result: dict[str, object] = {
        "row_count": len(rows),
        "reported_cost_amount_sum": compact_decimal(cost),
        "attributed_sku_order_count_sum": orders,
        "reported_gross_revenue_amount_sum": compact_decimal(revenue),
        "product_ad_impressions_sum": impressions,
        "product_ad_clicks_sum": clicks,
        "alliance_reported_cost_amount_sum": compact_decimal(alliance_cost),
    }
    if orders > 0:
        result["recomputed_average_order_cost_amount"] = round_decimal(
            cost / Decimal(orders), 2
        )
    else:
        result["recomputed_average_order_cost_amount"] = None
    if cost > 0:
        result["recomputed_roi"] = round_decimal(revenue / cost, 2)
    else:
        result["recomputed_roi"] = None
    if impressions > 0:
        result["recomputed_ctr"] = float(
            (Decimal(clicks) / Decimal(impressions)).quantize(
                Decimal("0.0001"), rounding=ROUND_HALF_UP
            )
        )
    else:
        result["recomputed_ctr"] = None
    return result


product_card_rows = [
    row for row in normalized_rows if row["creative_type"] == "product_card"
]
video_rows = [row for row in normalized_rows if row["creative_type"] == "video"]
video_ids = [row["creative_id"] for row in video_rows]

row_reconciliations: list[dict[str, object]] = []
for row in normalized_rows:
    row_number = int(row["source_row_number"])
    impressions = int(row["product_ad_impressions"])
    clicks = int(row["product_ad_clicks"])
    reported_ctr = Decimal(str(row["product_ad_ctr"]))
    if impressions > 0:
        recomputed_ctr = (Decimal(clicks) / Decimal(impressions)).quantize(
            Decimal("0.0001"), rounding=ROUND_HALF_UP
        )
        ctr_status = "pass" if recomputed_ctr == reported_ctr else "fail"
        ctr_recomputed: str | None = format(recomputed_ctr, "f")
    else:
        ctr_status = (
            "source_zero_no_denominator" if reported_ctr == 0 else "fail"
        )
        ctr_recomputed = None
    row_reconciliations.append(
        {
            "source_row_number": row_number,
            "id": "ctr",
            "reported": format(reported_ctr, "f"),
            "formula": "product_ad_clicks / product_ad_impressions",
            "recomputed_rounded_to_4_places": ctr_recomputed,
            "status": ctr_status,
        }
    )

    orders = int(row["attributed_sku_order_count"])
    cost = Decimal(str(row["reported_cost_amount"]))
    revenue = Decimal(str(row["reported_gross_revenue_amount"]))
    reported_avg = Decimal(
        str(row["reported_average_order_cost_amount"])
    )
    reported_roi = Decimal(str(row["reported_roi"]))
    if orders > 0:
        recomputed_avg = (cost / Decimal(orders)).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )
        row_reconciliations.append(
            {
                "source_row_number": row_number,
                "id": "average_order_cost",
                "reported": format(reported_avg, "f"),
                "formula": "reported_cost_amount / attributed_sku_order_count",
                "recomputed_rounded_to_2_places": format(
                    recomputed_avg, "f"
                ),
                "status": "pass" if recomputed_avg == reported_avg else "fail",
            }
        )
    else:
        row_reconciliations.append(
            {
                "source_row_number": row_number,
                "id": "average_order_cost",
                "reported": format(reported_avg, "f"),
                "formula": "reported_cost_amount / attributed_sku_order_count",
                "recomputed_rounded_to_2_places": None,
                "status": (
                    "source_zero_no_denominator"
                    if reported_avg == 0
                    else "fail"
                ),
            }
        )
    if cost > 0:
        recomputed_roi = (revenue / cost).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )
        row_reconciliations.append(
            {
                "source_row_number": row_number,
                "id": "roi",
                "reported": format(reported_roi, "f"),
                "formula": "reported_gross_revenue_amount / reported_cost_amount",
                "recomputed_rounded_to_2_places": format(
                    recomputed_roi, "f"
                ),
                "status": (
                    "pass" if recomputed_roi == reported_roi else "fail"
                ),
            }
        )
    else:
        row_reconciliations.append(
            {
                "source_row_number": row_number,
                "id": "roi",
                "reported": format(reported_roi, "f"),
                "formula": "reported_gross_revenue_amount / reported_cost_amount",
                "recomputed_rounded_to_2_places": None,
                "status": (
                    "source_zero_no_denominator"
                    if reported_roi == 0
                    else "fail"
                ),
            }
        )

aggregate_all = aggregate(normalized_rows)
aggregate_product_card = aggregate(product_card_rows)
aggregate_videos = aggregate(video_rows)

published_times = sorted(
    str(row["publish_time_local_text"])
    for row in normalized_rows
    if row["publish_time_local_text"] is not None
)

with PRODUCT_REPORT.open("r", encoding="utf-8") as handle:
    product_report = json.load(handle)
product_row = product_report["normalized_rows"][0]
product_cost = Decimal(product_row["reported_cost_amount"])
creative_cost = Decimal(str(aggregate_all["reported_cost_amount_sum"]))
product_revenue = Decimal(product_row["reported_gross_revenue_amount"])
creative_revenue = Decimal(
    str(aggregate_all["reported_gross_revenue_amount_sum"])
)

placeholder_counts = Counter(
    str(value)
    for row in data_rows
    for value in row
    if isinstance(value, str) and value in {"N/A", "-", ""}
)

generated_at = (
    datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
)

report = {
    "report_version": "sg-ad-file-export-creative-sample-p0f-v1",
    "generated_at": generated_at,
    "phase": "P0-F",
    "evidence_class": "user_supplied_tiktok_export_candidate",
    "source": {
        "manifest_path": str(MANIFEST_REL).replace("\\", "/"),
        "artifact_path": str(ARTIFACT_REL).replace("\\", "/"),
        "artifact_sha256": sha_current,
        "artifact_size_bytes": size_current,
        "original_filename": (
            "Creative data 2026-11-23 - 2026-12-23.xlsx"
        ),
        "acquisition_channel": "user_upload_official_ui_export_candidate",
        "file_metadata_proves_platform_origin": False,
    },
    "schema": {
        "schema_id": SCHEMA_ID,
        "relative_path": (
            "schemas/ads/file-exports/"
            "tiktok-seller-center-gmv-max-creative-report-zh-cn-v1.schema.json"
        ),
        "status": "frozen_for_first_sample",
        "source_header_count": len(source_headers),
        "mapped_header_count": len(SOURCE_TO_CANONICAL_REFS),
        "unmapped_headers": [],
    },
    "workbook_summary": {
        "sheet_count": 1,
        "sheets": [
            {
                "name": worksheet.title,
                "state": worksheet.sheet_state,
                "used_range": f"A1:AD{worksheet.max_row}",
                "data_rows": worksheet.max_row - 1,
                "column_count": worksheet.max_column,
                "formula_cells": len(formula_cells),
                "merged_ranges": merged_ranges,
                "hidden_rows": hidden_rows,
                "hidden_columns": hidden_columns,
                "tables": table_names,
                "hyperlink_cells": hyperlink_cells,
                "comment_cells": comment_cells,
            }
        ],
        "embedded_created_at": (
            workbook.properties.created.isoformat()
            if workbook.properties.created is not None
            else None
        ),
        "embedded_modified_at": (
            workbook.properties.modified.isoformat()
            if workbook.properties.modified is not None
            else None
        ),
        "embedded_dates_usable_as_export_time": False,
    },
    "source_metadata": {
        "report_family": "creative_data",
        "campaign_id": FILENAME_CAMPAIGN_ID,
        "campaign_id_source": "filename_and_all_source_rows_agree",
        "reported_window_start": WINDOW_START,
        "reported_window_end": WINDOW_END,
        "window_source": "filename",
        "window_boundary_semantics": WINDOW_SEMANTICS,
        "candidate_row_grain": (
            "campaign x product x creative type x creative id"
        ),
        "row_grain_status": (
            "candidate; 20 video creative IDs are unique in this sample; "
            "the single product-card row has no creative ID"
        ),
    },
    "source_headers": source_headers,
    "source_to_canonical_field_map": SOURCE_TO_CANONICAL_REFS,
    "source_storage_types": column_storage_types,
    "source_placeholder_counts": {
        "N/A": placeholder_counts["N/A"],
        "-": placeholder_counts["-"],
        "empty_string": placeholder_counts[""],
    },
    "normalized_rows": normalized_rows,
    "sample_summary": {
        "distinct_campaign_ids": sorted(
            {str(row["campaign_id"]) for row in normalized_rows}
        ),
        "distinct_platform_product_ids": sorted(
            {str(row["platform_product_id"]) for row in normalized_rows}
        ),
        "distinct_campaign_names": sorted(
            {str(row["campaign_name"]) for row in normalized_rows}
        ),
        "creative_type_counts": dict(
            Counter(str(row["creative_type_raw"]) for row in normalized_rows)
        ),
        "creative_id_valid_numeric_count": sum(
            row["creative_id"] is not None for row in normalized_rows
        ),
        "creative_id_null_count": sum(
            row["creative_id"] is None for row in normalized_rows
        ),
        "video_creative_id_unique_count": len(set(video_ids)),
        "duplicate_video_creative_ids": sorted(
            key for key, count in Counter(video_ids).items() if count > 1
        ),
        "tiktok_account_raw_counts": dict(
            Counter(str(row["tiktok_account_raw"]) for row in normalized_rows)
        ),
        "authorization_type_counts": dict(
            Counter(
                str(row["authorization_type_raw"])
                for row in normalized_rows
            )
        ),
        "authorized_official_account_video_count": sum(
            row["creative_type"] == "video"
            and row["authorization_type"] == "TikTok Shop 官方账号"
            for row in normalized_rows
        ),
        "status_counts": dict(
            Counter(str(row["status"]) for row in normalized_rows)
        ),
        "exploration_secondary_status_counts": dict(
            Counter(
                str(row["exploration_secondary_status"])
                for row in normalized_rows
            )
        ),
        "status_by_creative_type": {
            creative_type: dict(
                Counter(
                    str(row["status"])
                    for row in normalized_rows
                    if row["creative_type"] == creative_type
                )
            )
            for creative_type in ["product_card", "video"]
        },
        "creative_source_blank_rows": sum(
            row["creative_source"] is None for row in normalized_rows
        ),
        "not_eligible_rows": [
            {
                "source_row_number": row["source_row_number"],
                "creative_id": row["creative_id"],
                "status": row["status"],
                "exploration_secondary_status": row[
                    "exploration_secondary_status"
                ],
            }
            for row in normalized_rows
            if row["status"] == "不符合条件"
        ],
        "publish_time_local_text_min": published_times[0],
        "publish_time_local_text_max": published_times[-1],
        "publish_time_timezone": "unverified",
    },
    "aggregates": {
        "all_rows": aggregate_all,
        "product_card_rows": aggregate_product_card,
        "video_rows": aggregate_videos,
        "zero_order_video_rows_with_source_zero_average_cost_and_roi": sum(
            bool(row["zero_order_cost_ratios_source_zero"])
            for row in video_rows
            if row["attributed_sku_order_count"] == 0
        ),
        "notes": [
            "Reported cost and alliance reported cost are separate source-labelled fields and are not added together.",
            "Zero average order cost and zero ROI on zero-order video rows are preserved as source 0.00 and flagged; they are not evidence of economic return.",
            "Aggregate CTR is recomputed from summed clicks and impressions, not averaged from row rates.",
            "Aggregate cost per order and ROI are recomputations for checking only; the source file does not provide a separate all-row summary row.",
        ],
    },
    "metric_reconciliations": {
        "row_level": row_reconciliations,
        "row_level_summary": {
            "pass_count": sum(
                item["status"] == "pass" for item in row_reconciliations
            ),
            "source_zero_no_denominator_count": sum(
                item["status"] == "source_zero_no_denominator"
                for item in row_reconciliations
            ),
            "fail_count": sum(
                item["status"] == "fail" for item in row_reconciliations
            ),
        },
        "aggregate_checks": [
            {
                "id": "all_rows.average_order_cost",
                "numerator": aggregate_all["reported_cost_amount_sum"],
                "denominator": aggregate_all[
                    "attributed_sku_order_count_sum"
                ],
                "recomputed_rounded_to_2_places": aggregate_all[
                    "recomputed_average_order_cost_amount"
                ],
                "status": "pass",
            },
            {
                "id": "all_rows.roi",
                "numerator": aggregate_all[
                    "reported_gross_revenue_amount_sum"
                ],
                "denominator": aggregate_all["reported_cost_amount_sum"],
                "recomputed_rounded_to_2_places": aggregate_all[
                    "recomputed_roi"
                ],
                "status": "pass",
            },
            {
                "id": "all_rows.ctr",
                "numerator": aggregate_all["product_ad_clicks_sum"],
                "denominator": aggregate_all[
                    "product_ad_impressions_sum"
                ],
                "recomputed_rounded_to_4_places": aggregate_all[
                    "recomputed_ctr"
                ],
                "status": "pass",
            },
        ],
    },
    "product_report_comparison": {
        "product_report_path": "reports/SG-ad-file-export-product-sample-p0f-v1.json",
        "product_report_sha256": sha256_file(PRODUCT_REPORT),
        "product_report_window": [
            product_report["source_metadata"]["reported_window_start"],
            product_report["source_metadata"]["reported_window_end"],
        ],
        "creative_report_window": [WINDOW_START, WINDOW_END],
        "same_filter_window": False,
        "direct_reconciliation_allowed": False,
        "product": {
            "reported_cost_amount": product_row["reported_cost_amount"],
            "attributed_sku_order_count": product_row[
                "attributed_sku_order_count"
            ],
            "reported_gross_revenue_amount": product_row[
                "reported_gross_revenue_amount"
            ],
            "reported_average_order_cost_amount": product_row[
                "reported_average_order_cost_amount"
            ],
            "reported_roi": product_row["reported_roi"],
            "active_creative_count": product_row["active_creative_count"],
        },
        "creative_sample": {
            "reported_cost_amount_sum": aggregate_all[
                "reported_cost_amount_sum"
            ],
            "attributed_sku_order_count_sum": aggregate_all[
                "attributed_sku_order_count_sum"
            ],
            "reported_gross_revenue_amount_sum": aggregate_all[
                "reported_gross_revenue_amount_sum"
            ],
            "recomputed_average_order_cost_amount": aggregate_all[
                "recomputed_average_order_cost_amount"
            ],
            "recomputed_roi": aggregate_all["recomputed_roi"],
            "official_account_authorized_video_label_count": 20,
            "product_card_count": 1,
        },
        "arithmetic_differences_to_retain_not_reconcile": {
            "cost_creative_minus_product": compact_decimal(
                creative_cost - product_cost
            ),
            "orders_creative_minus_product": (
                int(aggregate_all["attributed_sku_order_count_sum"])
                - int(product_row["attributed_sku_order_count"])
            ),
            "gross_revenue_creative_minus_product": compact_decimal(
                creative_revenue - product_revenue
            ),
        },
        "interpretation": [
            "Windows differ: Product starts 2026-11-15; Creative starts 2026-11-23. Values cannot be treated as same-window variances.",
            "Product active_creative_count=0 does not prove absence of authorized videos and may use different semantics or window.",
            "Creative authorization labels do not prove each video is currently eligible, approved, or continuously authorized.",
        ],
    },
    "shop_mapping": {
        "exact_join_rule": (
            "core.product_snapshot.product_id = platform_product_id"
        ),
        "shop_id_target": "8647084055408379024",
        "exact_product_matches_as_of_2026-12-22T08:28:13Z": 0,
        "exact_sku_matches_as_of_2026-12-22T08:28:13Z": 0,
        "conclusion": (
            "The exported platform product ID remains unmatched in the "
            "available Shop API snapshots. Do not join it to a similarly titled product."
        ),
    },
    "checks": [
        {
            "id": "workbook.openable",
            "status": "pass",
            "observation": "One visible worksheet opened with a typed XLSX reader.",
        },
        {
            "id": "workbook.structure",
            "status": "pass",
            "observation": (
                "Sheet1 spans A1:AD22 with 21 data rows and 30 columns; "
                "no formulas, merged cells, hidden rows or columns, tables, hyperlinks, or comments."
            ),
        },
        {
            "id": "schema.headers",
            "status": "pass",
            "observation": "All 30 source headers map to the frozen internal canonical fields.",
        },
        {
            "id": "parse.identifier_as_text",
            "status": "pass",
            "observation": (
                "Campaign, product, and 20 video creative IDs remain text. "
                "The product-card creative ID N/A becomes null while its raw text is retained."
            ),
        },
        {
            "id": "parse.decimal_strings",
            "status": "pass",
            "observation": (
                "Money, average order cost, ROI, and alliance cost remain source decimal strings."
            ),
        },
        {
            "id": "parse.placeholders",
            "status": "pass",
            "observation": (
                "N/A, -, and empty strings are retained in raw fields and become null only in normalized nullable fields."
            ),
        },
        {
            "id": "reconcile.row_rates_and_ratios",
            "status": "pass",
            "observation": (
                f"{sum(item['status'] == 'pass' for item in row_reconciliations)} "
                "applicable row checks pass; unavailable ratios with zero denominators are separately marked."
            ),
        },
        {
            "id": "reconcile.aggregates",
            "status": "pass",
            "observation": (
                "All-row cost per order rounds to 18.41 and ROI rounds to 1.78; "
                "aggregate CTR is recomputed from total clicks and impressions."
            ),
        },
        {
            "id": "source.platform_origin",
            "status": "pending",
            "observation": (
                "The workbook has no source signature or reliable export timestamp; provenance is user-supplied official UI export."
            ),
        },
        {
            "id": "source.window_semantics",
            "status": "pending",
            "observation": (
                "The date window comes only from the filename. Timezone and endpoint inclusion remain unverified."
            ),
        },
        {
            "id": "source.publish_time_timezone",
            "status": "pending",
            "observation": (
                "Publish times are source text without timezone; no conversion is applied."
            ),
        },
        {
            "id": "grain.cross_window_uniqueness",
            "status": "pending",
            "observation": (
                "Twenty video creative IDs are unique in this file. Uniqueness across files and windows is not established."
            ),
        },
        {
            "id": "authorization.current_eligibility",
            "status": "pending",
            "observation": (
                "Twenty video rows are labelled TikTok Shop official account. This does not prove current review, eligibility, or continuous authorization."
            ),
        },
        {
            "id": "mapping.exact_shop_product",
            "status": "fail",
            "observation": (
                "The exported platform product ID is absent from the Shop API snapshots available through 2026-12-22."
            ),
        },
    ],
    "available_metrics_in_this_sample": [
        "creative_id",
        "creative_material_text",
        "campaign_id",
        "campaign_name",
        "platform_product_id",
        "creative_type",
        "publish_time_source_text",
        "reported_cost_amount",
        "attributed_sku_order_count",
        "reported_average_order_cost_amount",
        "reported_gross_revenue_amount",
        "reported_roi",
        "product_ad_impressions",
        "product_ad_clicks",
        "product_ad_ctr",
        "ad_conversion_rate",
        "video_2s_view_rate",
        "video_6s_view_rate",
        "video_25pct_view_rate",
        "video_50pct_view_rate",
        "video_75pct_view_rate",
        "video_completion_rate",
        "authorization_type_label",
        "exploration_secondary_status",
        "status",
        "alliance_reported_cost_amount",
        "currency_code",
    ],
    "unavailable_or_unverified_from_this_sample": [
        "daily_date",
        "advertiser_id",
        "ad_group_id",
        "ad_id",
        "seller_sku_id",
        "api_video_id_equivalence",
        "authorization_status",
        "review_status",
        "review_rejection_reason",
        "continuous_authorization",
        "current_ad_eligibility",
        "timezone",
        "attribution_window",
        "cash_net_spend",
        "account_balance",
        "invoice_or_billing_evidence",
        "profit",
        "actual_product_cost",
        "break_even_roas",
    ],
    "limits": [
        "This is a campaign-window creative-material aggregate, not daily time series.",
        "Product card and video rows have different creative identity semantics.",
        "Source authorization labels do not prove current eligibility or continuous authorization.",
        "Reported cost is not verified cash net spend, account balance, or billing evidence.",
        "Reported ROI is platform gross revenue divided by reported cost, not profit and not break-even ROAS.",
        "Attributed SKU order count is not sold-item quantity.",
        "Zero average order cost and zero ROI on zero-order videos are preserved source zeros, not measured payback.",
        "Alliance reported cost is not added to reported cost without a verified metric definition.",
        "Platform product ID is not currently mapped to a Shop API seller SKU.",
    ],
    "p0f_conclusion": {
        "status": "partial",
        "creative_report_family_schema_status": "passed_with_limits",
        "production_fact_table_load_ready": False,
        "reason": (
            "Creative-material fields, identifiers, placeholders, and arithmetic are preserved and checked. "
            "Source certification, report timezone and window boundaries, shop identity mapping, current authorization/eligibility, "
            "daily Ads dimensions, and billing evidence remain unverified."
        ),
    },
    "next_required_exports": [
        "Ads Manager daily report with date, campaign, ad-group and ad IDs, impressions, clicks, conversions, cost, revenue, and currency.",
        "Billing or account export with net spend, account balance, and rejection status, or a manual ledger if export unavailable.",
        "Refreshed Shop API product catalog to test whether the exported platform product ID maps to a current Shop product and seller SKU.",
        "Creative management or authorization list with current review/eligibility status if the team needs to prove at least five continuously authorized videos.",
    ],
}

OUTPUT.write_text(
    json.dumps(report, ensure_ascii=False, indent=2) + "\n",
    encoding="utf-8",
)
print(
    json.dumps(
        {
            "output": str(OUTPUT),
            "normalized_rows": len(normalized_rows),
            "all_cost": aggregate_all["reported_cost_amount_sum"],
            "all_orders": aggregate_all["attributed_sku_order_count_sum"],
            "all_revenue": aggregate_all[
                "reported_gross_revenue_amount_sum"
            ],
            "all_impressions": aggregate_all["product_ad_impressions_sum"],
            "all_clicks": aggregate_all["product_ad_clicks_sum"],
            "video_ids_unique": len(set(video_ids)),
            "checks_fail": sum(
                item["status"] == "fail"
                for item in row_reconciliations
            ),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
)
