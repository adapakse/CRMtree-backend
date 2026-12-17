-- audit_action value for a salesperson (owner) change on a lead: a "History" entry
-- with the previous and the new salesperson's name. Separate file: a new enum value
-- cannot be used in the same transaction that adds it.

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'crm_lead_owner_changed';
