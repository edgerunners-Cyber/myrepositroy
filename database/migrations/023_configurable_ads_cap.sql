BEGIN;

ALTER TABLE ad_workflow.plan
    DROP CONSTRAINT IF EXISTS plan_cash_cap_minor_check,
    ADD CONSTRAINT plan_cash_cap_minor_check
        CHECK (cash_cap_minor > 0);

ALTER TABLE ad_workflow.approval
    DROP CONSTRAINT IF EXISTS approval_approved_cap_minor_check,
    ADD CONSTRAINT approval_approved_cap_minor_check
        CHECK (approved_cap_minor > 0);

ALTER TABLE ad_workflow.weekly_report
    DROP CONSTRAINT IF EXISTS weekly_report_cash_cap_minor_check,
    ADD CONSTRAINT weekly_report_cash_cap_minor_check
        CHECK (cash_cap_minor > 0);

ALTER TABLE ad_workflow.control_request
    DROP CONSTRAINT IF EXISTS control_request_cash_cap_minor_check,
    ADD CONSTRAINT control_request_cash_cap_minor_check
        CHECK (cash_cap_minor > 0);

COMMIT;
