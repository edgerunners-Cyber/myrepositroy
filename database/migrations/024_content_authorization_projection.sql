BEGIN;

-- Read-only projection over the latest official identity_video_get version
-- for each advertiser and official record key. The immutable official payload
-- remains the source of truth. Media URLs, poster URLs, signatures, raw text,
-- and raw API responses are intentionally excluded.
CREATE OR REPLACE VIEW ads.content_authorization_projection_v1 AS
WITH associated AS (
    SELECT
        v.tool_name,
        v.record_key,
        v.record_hash,
        v.run_id,
        v.source_object_sha256,
        v.fetched_at AS observed_at,
        response.query_params ->> 'advertiser_id' AS advertiser_id,
        response.query_params ->> 'identity_id' AS identity_id,
        response.query_params ->> 'identity_type' AS identity_type,
        response.query_params ->> 'identity_authorized_bc_id'
            AS identity_authorized_bc_id,
        v.payload ->> 'item_id' AS item_id,
        v.payload ->> 'item_type' AS item_type,
        v.payload ->> 'status' AS video_status,
        v.payload -> 'auth_info' ->> 'ad_auth_status' AS ad_auth_status,
        v.payload -> 'auth_info' ->> 'auth_start_time' AS auth_start_time,
        v.payload -> 'auth_info' ->> 'auth_end_time' AS auth_end_time,
        v.payload -> 'auth_info' ->> 'invite_start_time'
            AS invite_start_time,
        (
            v.payload -> 'auth_info' IS NOT NULL
            AND v.payload -> 'auth_info' <> 'null'::jsonb
        ) AS auth_info_present
    FROM ads.official_record_version AS v
    LEFT JOIN LATERAL (
        SELECT a.query_params
          FROM meta.api_response AS a
         WHERE a.run_id = v.run_id
           AND a.object_sha256 = v.source_object_sha256
         ORDER BY a.fetched_at DESC, a.event_id DESC
         LIMIT 1
    ) AS response ON true
    WHERE v.tool_name = 'identity_video_get'
),
latest AS (
    SELECT DISTINCT ON (advertiser_id, record_key)
        tool_name,
        record_key,
        record_hash,
        run_id,
        source_object_sha256,
        observed_at,
        advertiser_id,
        identity_id,
        identity_type,
        identity_authorized_bc_id,
        item_id,
        item_type,
        video_status,
        ad_auth_status,
        auth_start_time,
        auth_end_time,
        invite_start_time,
        auth_info_present
    FROM associated
    ORDER BY
        advertiser_id,
        record_key,
        observed_at DESC,
        record_hash DESC
)
SELECT
    tool_name,
    record_key,
    record_hash,
    run_id,
    source_object_sha256,
    observed_at,
    advertiser_id,
    identity_id,
    identity_type,
    identity_authorized_bc_id,
    item_id,
    item_type,
    video_status,
    ad_auth_status,
    auth_start_time,
    auth_end_time,
    invite_start_time,
    auth_info_present
FROM latest;

COMMENT ON VIEW ads.content_authorization_projection_v1 IS
    'Latest official identity-video authorization facts only; authorization status is not advertising eligibility and a missing status is unknown, not unauthorized.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '024_content_authorization_projection',
    'Latest official identity-video authorization projection without media URLs or raw payloads'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
