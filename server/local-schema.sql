CREATE TABLE IF NOT EXISTS "legacy_automotive__app_guard_log" (
  "id" INTEGER,
  "user_id" INTEGER NOT NULL,
  "kind" varchar DEFAULT 'screenshot',
  "page" varchar DEFAULT '',
  "created_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "legacy_automotive__app_guard_log__idx_guard_user" ON "legacy_automotive__app_guard_log" ("user_id", "created_at");

CREATE TABLE IF NOT EXISTS "legacy_automotive__app_login_log" (
  "id" INTEGER,
  "user_id" INTEGER NOT NULL,
  "device_label" varchar DEFAULT '',
  "ip" varchar DEFAULT '',
  "success" INTEGER DEFAULT '0',
  "created_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "legacy_automotive__app_login_log__idx_log_user" ON "legacy_automotive__app_login_log" ("user_id", "created_at");

CREATE TABLE IF NOT EXISTS "legacy_automotive__app_users" (
  "id" INTEGER,
  "email" varchar NOT NULL,
  "name" varchar DEFAULT '',
  "role" varchar NOT NULL DEFAULT 'client',
  "is_active" INTEGER DEFAULT '1',
  "created_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id"),
  UNIQUE ("email")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__app_otps" (
  "id" INTEGER,
  "user_id" INTEGER NOT NULL,
  "otp_hash" varchar NOT NULL,
  "expires_at" datetime NOT NULL,
  "attempts" INTEGER DEFAULT '0',
  "used" INTEGER DEFAULT '0',
  "created_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id"),
  CONSTRAINT "fk_otp_user" FOREIGN KEY ("user_id") REFERENCES "legacy_automotive__app_users" ("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "legacy_automotive__app_otps__idx_otp_user" ON "legacy_automotive__app_otps" ("user_id", "used");

CREATE TABLE IF NOT EXISTS "legacy_automotive__app_sessions" (
  "token_hash" char NOT NULL,
  "user_id" INTEGER NOT NULL,
  "device_label" varchar DEFAULT '',
  "device_fp" varchar DEFAULT '',
  "ip" varchar DEFAULT '',
  "created_at" datetime NOT NULL,
  "expires_at" datetime NOT NULL,
  "last_seen_at" datetime DEFAULT NULL,
  PRIMARY KEY ("token_hash"),
  CONSTRAINT "fk_sess_user" FOREIGN KEY ("user_id") REFERENCES "legacy_automotive__app_users" ("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "legacy_automotive__app_sessions__idx_sess_user" ON "legacy_automotive__app_sessions" ("user_id");

CREATE TABLE IF NOT EXISTS "legacy_automotive__budget_master" (
  "id" INTEGER,
  "financial_year" varchar NOT NULL,
  "group_name" varchar NOT NULL,
  "ledger_name" varchar NOT NULL,
  "annual_budget" NUMERIC DEFAULT '0.00',
  "growth_percentage" NUMERIC DEFAULT '0.00',
  "distribution_mode" varchar DEFAULT 'equal',
  "created_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP ,
  PRIMARY KEY ("id"),
  UNIQUE ("financial_year","ledger_name")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__budget_monthly" (
  "id" INTEGER,
  "budget_id" INTEGER NOT NULL,
  "month" INTEGER NOT NULL,
  "budget_amount" NUMERIC DEFAULT '0.00',
  PRIMARY KEY ("id"),
  UNIQUE ("budget_id","month"),
  CONSTRAINT "budget_monthly_ibfk_1" FOREIGN KEY ("budget_id") REFERENCES "legacy_automotive__budget_master" ("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__config" (
  "name" varchar NOT NULL,
  "value" varchar DEFAULT NULL,
  PRIMARY KEY ("name")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mindmap_nodes" (
  "id" INTEGER,
  "parent_key" varchar NOT NULL DEFAULT '',
  "node_key" varchar NOT NULL,
  "label" varchar NOT NULL,
  "node_type" varchar NOT NULL DEFAULT 'user',
  "note" TEXT,
  "position" INTEGER DEFAULT '0',
  "created_by" varchar DEFAULT '',
  "created_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP ,
  "metric" varchar NOT NULL DEFAULT 'auto',
  PRIMARY KEY ("id"),
  UNIQUE ("node_key")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_attendance_type" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "uom" varchar DEFAULT NULL,
  "attendance_type" varchar DEFAULT NULL,
  "attendance_period" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_cost_category" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "allocate_revenue" INTEGER DEFAULT NULL,
  "allocate_non_revenue" INTEGER DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_cost_centre" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "category" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_employee" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "id_number" varchar DEFAULT NULL,
  "date_of_joining" date DEFAULT NULL,
  "date_of_release" date DEFAULT NULL,
  "designation" varchar DEFAULT NULL,
  "function_role" varchar DEFAULT NULL,
  "location" varchar DEFAULT NULL,
  "gender" varchar DEFAULT NULL,
  "date_of_birth" date DEFAULT NULL,
  "blood_group" varchar DEFAULT NULL,
  "father_mother_name" varchar DEFAULT NULL,
  "spouse_name" varchar DEFAULT NULL,
  "address" varchar DEFAULT NULL,
  "mobile" varchar DEFAULT NULL,
  "email" varchar DEFAULT NULL,
  "pan" varchar DEFAULT NULL,
  "aadhar" varchar DEFAULT NULL,
  "uan" varchar DEFAULT NULL,
  "pf_number" varchar DEFAULT NULL,
  "pf_joining_date" date DEFAULT NULL,
  "pf_relieving_date" date DEFAULT NULL,
  "pr_account_number" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_godown" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "address" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_group" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "primary_group" varchar DEFAULT NULL,
  "is_revenue" INTEGER DEFAULT NULL,
  "is_deemedpositive" INTEGER DEFAULT NULL,
  "is_reserved" INTEGER DEFAULT NULL,
  "affects_gross_profit" INTEGER DEFAULT NULL,
  "sort_position" INTEGER DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_gst_effective_rate" (
  "item" varchar DEFAULT NULL,
  "applicable_from" date DEFAULT NULL,
  "hsn_description" varchar DEFAULT NULL,
  "hsn_code" varchar DEFAULT NULL,
  "duty_head" varchar DEFAULT NULL,
  "rate" NUMERIC DEFAULT NULL,
  "rate_per_unit" NUMERIC DEFAULT NULL,
  "valuation_type" varchar DEFAULT NULL,
  "is_rcm_applicable" INTEGER DEFAULT NULL,
  "nature_of_transaction" varchar DEFAULT NULL,
  "nature_of_goods" varchar DEFAULT NULL,
  "supply_type" varchar DEFAULT NULL,
  "taxability" varchar DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_ledger" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "alias" varchar DEFAULT NULL,
  "description" varchar DEFAULT NULL,
  "notes" varchar DEFAULT NULL,
  "is_revenue" INTEGER DEFAULT NULL,
  "is_deemedpositive" INTEGER DEFAULT NULL,
  "opening_balance" NUMERIC DEFAULT NULL,
  "closing_balance" NUMERIC DEFAULT NULL,
  "mailing_name" varchar DEFAULT NULL,
  "mailing_address" varchar DEFAULT NULL,
  "mailing_state" varchar DEFAULT NULL,
  "mailing_country" varchar DEFAULT NULL,
  "mailing_pincode" varchar DEFAULT NULL,
  "email" varchar DEFAULT NULL,
  "mobile" varchar DEFAULT NULL,
  "it_pan" varchar DEFAULT NULL,
  "gstn" varchar DEFAULT NULL,
  "gst_registration_type" varchar DEFAULT NULL,
  "gst_supply_type" varchar DEFAULT NULL,
  "gst_duty_head" varchar DEFAULT NULL,
  "bank_account_holder" varchar DEFAULT NULL,
  "bank_account_number" varchar DEFAULT NULL,
  "bank_ifsc" varchar DEFAULT NULL,
  "bank_swift" varchar DEFAULT NULL,
  "bank_name" varchar DEFAULT NULL,
  "bank_branch" varchar DEFAULT NULL,
  "bill_credit_period" INTEGER DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_opening_batch_allocation" (
  "name" varchar DEFAULT NULL,
  "item" varchar DEFAULT NULL,
  "opening_balance" NUMERIC DEFAULT NULL,
  "opening_rate" NUMERIC DEFAULT NULL,
  "opening_value" NUMERIC DEFAULT NULL,
  "godown" varchar DEFAULT NULL,
  "manufactured_on" date DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_opening_bill_allocation" (
  "ledger" varchar DEFAULT NULL,
  "opening_balance" NUMERIC DEFAULT NULL,
  "bill_date" date DEFAULT NULL,
  "name" varchar DEFAULT NULL,
  "bill_credit_period" INTEGER DEFAULT NULL,
  "is_advance" INTEGER DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_payhead" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "payslip_name" varchar DEFAULT NULL,
  "pay_type" varchar DEFAULT NULL,
  "income_type" varchar DEFAULT NULL,
  "calculation_type" varchar DEFAULT NULL,
  "leave_type" varchar DEFAULT NULL,
  "calculation_period" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_stock_category" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_stock_group" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_stock_item" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "category" varchar DEFAULT NULL,
  "alias" varchar DEFAULT NULL,
  "description" varchar DEFAULT NULL,
  "notes" varchar DEFAULT NULL,
  "part_number" varchar DEFAULT NULL,
  "uom" varchar DEFAULT NULL,
  "alternate_uom" varchar DEFAULT NULL,
  "conversion" NUMERIC DEFAULT NULL,
  "opening_balance" NUMERIC DEFAULT NULL,
  "opening_rate" NUMERIC DEFAULT NULL,
  "opening_value" NUMERIC DEFAULT NULL,
  "closing_balance" NUMERIC DEFAULT NULL,
  "closing_rate" NUMERIC DEFAULT NULL,
  "closing_value" NUMERIC DEFAULT NULL,
  "costing_method" varchar DEFAULT NULL,
  "gst_type_of_supply" varchar DEFAULT NULL,
  "gst_hsn_code" varchar DEFAULT NULL,
  "gst_hsn_description" varchar DEFAULT NULL,
  "gst_rate" NUMERIC DEFAULT NULL,
  "gst_taxability" varchar DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_stockitem_standard_cost" (
  "item" varchar DEFAULT NULL,
  "date" date DEFAULT NULL,
  "rate" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_stockitem_standard_price" (
  "item" varchar DEFAULT NULL,
  "date" date DEFAULT NULL,
  "rate" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_uom" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "formalname" varchar DEFAULT NULL,
  "is_simple_unit" INTEGER DEFAULT NULL,
  "base_units" varchar DEFAULT NULL,
  "additional_units" varchar DEFAULT NULL,
  "conversion" NUMERIC DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__mst_vouchertype" (
  "guid" varchar NOT NULL,
  "name" varchar DEFAULT NULL,
  "parent" varchar DEFAULT NULL,
  "numbering_method" varchar DEFAULT NULL,
  "is_deemedpositive" INTEGER DEFAULT NULL,
  "affects_stock" INTEGER DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_accounting" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "amount_forex" NUMERIC DEFAULT NULL,
  "currency" varchar DEFAULT NULL,
  "cgst_amount" NUMERIC DEFAULT '0.00',
  "sgst_amount" NUMERIC DEFAULT '0.00',
  "igst_amount" NUMERIC DEFAULT '0.00',
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_attendance" (
  "guid" varchar DEFAULT NULL,
  "employee_name" varchar DEFAULT NULL,
  "attendancetype_name" varchar DEFAULT NULL,
  "time_value" NUMERIC DEFAULT NULL,
  "type_value" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_bank" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "transaction_type" varchar DEFAULT NULL,
  "instrument_date" date DEFAULT NULL,
  "instrument_number" varchar DEFAULT NULL,
  "bank_name" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "bankers_date" date DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_batch" (
  "guid" varchar DEFAULT NULL,
  "item" varchar DEFAULT NULL,
  "name" varchar DEFAULT NULL,
  "quantity" NUMERIC DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "godown" varchar DEFAULT NULL,
  "destination_godown" varchar DEFAULT NULL,
  "tracking_number" varchar DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_bill" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "name" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "billtype" varchar DEFAULT NULL,
  "bill_credit_period" INTEGER DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_closingstock_ledger" (
  "ledger" varchar DEFAULT NULL,
  "stock_date" date DEFAULT NULL,
  "stock_value" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_cost_category_centre" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "costcategory" varchar DEFAULT NULL,
  "costcentre" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_cost_centre" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "costcentre" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_cost_inventory_category_centre" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "item" varchar DEFAULT NULL,
  "costcategory" varchar DEFAULT NULL,
  "costcentre" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_employee" (
  "guid" varchar DEFAULT NULL,
  "category" varchar DEFAULT NULL,
  "employee_name" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "employee_sort_order" INTEGER DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_inventory" (
  "guid" varchar DEFAULT NULL,
  "item" varchar DEFAULT NULL,
  "quantity" NUMERIC DEFAULT NULL,
  "rate" NUMERIC DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "additional_amount" NUMERIC DEFAULT NULL,
  "discount_amount" NUMERIC DEFAULT NULL,
  "godown" varchar DEFAULT NULL,
  "tracking_number" varchar DEFAULT NULL,
  "order_number" varchar DEFAULT NULL,
  "order_duedate" date DEFAULT NULL,
  "cgst_amount" NUMERIC DEFAULT '0.00',
  "sgst_amount" NUMERIC DEFAULT '0.00',
  "igst_amount" NUMERIC DEFAULT '0.00',
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_inventory_additional_cost" (
  "guid" varchar DEFAULT NULL,
  "ledger" varchar DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "additional_allocation_type" varchar DEFAULT NULL,
  "rate_of_invoice_tax" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_payhead" (
  "guid" varchar DEFAULT NULL,
  "category" varchar DEFAULT NULL,
  "employee_name" varchar DEFAULT NULL,
  "employee_sort_order" INTEGER DEFAULT NULL,
  "payhead_name" varchar DEFAULT NULL,
  "payhead_sort_order" INTEGER DEFAULT NULL,
  "amount" NUMERIC DEFAULT NULL,
  "id" INTEGER,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__trn_voucher" (
  "guid" varchar NOT NULL,
  "date" date DEFAULT NULL,
  "voucher_type" varchar DEFAULT NULL,
  "voucher_number" varchar DEFAULT NULL,
  "reference_number" varchar DEFAULT NULL,
  "reference_date" date DEFAULT NULL,
  "narration" varchar DEFAULT NULL,
  "party_name" varchar DEFAULT NULL,
  "place_of_supply" varchar DEFAULT NULL,
  "is_invoice" INTEGER DEFAULT NULL,
  "is_accounting_voucher" INTEGER DEFAULT NULL,
  "is_inventory_voucher" INTEGER DEFAULT NULL,
  "is_order_voucher" INTEGER DEFAULT NULL,
  PRIMARY KEY ("guid")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__uploaded_bookings" (
  "id" INTEGER,
  "row_index" INTEGER NOT NULL,
  "headers_json" TEXT DEFAULT NULL,
  "row_data" TEXT DEFAULT NULL,
  "filename" varchar DEFAULT NULL,
  "uploaded_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id"),
  UNIQUE ("row_index")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__uploaded_stock" (
  "id" INTEGER,
  "month_date" date NOT NULL,
  "opening_value" NUMERIC DEFAULT NULL,
  "closing_value" NUMERIC DEFAULT NULL,
  "uploaded_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id"),
  UNIQUE ("month_date")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__workshop_data" (
  "id" INTEGER,
  "dealer" varchar DEFAULT NULL,
  "invoice_date" date DEFAULT NULL,
  "invoice_number" varchar DEFAULT NULL,
  "order_number" varchar DEFAULT NULL,
  "channel" varchar DEFAULT NULL,
  "cust_vend_account" varchar DEFAULT NULL,
  "customer_name" varchar DEFAULT NULL,
  "customer_gstin" varchar DEFAULT NULL,
  "my_gstin" varchar DEFAULT NULL,
  "customer_pan" varchar DEFAULT NULL,
  "dealer_pan" varchar DEFAULT NULL,
  "discount_pct" NUMERIC DEFAULT NULL,
  "state" varchar DEFAULT NULL,
  "place_of_supply" varchar DEFAULT NULL,
  "item_type" varchar DEFAULT NULL,
  "item_group" varchar DEFAULT NULL,
  "part_category" varchar DEFAULT NULL,
  "material_code" varchar DEFAULT NULL,
  "item_name" varchar DEFAULT NULL,
  "hsn_code" varchar DEFAULT NULL,
  "service_code" varchar DEFAULT NULL,
  "quantity" NUMERIC DEFAULT NULL,
  "uom" varchar DEFAULT NULL,
  "item_rate" NUMERIC DEFAULT NULL,
  "discount_amount" NUMERIC DEFAULT NULL,
  "total_invoice_value" NUMERIC DEFAULT NULL,
  "taxable_value" NUMERIC DEFAULT NULL,
  "tax_rate" NUMERIC DEFAULT NULL,
  "address" TEXT,
  "state_addr" varchar DEFAULT NULL,
  "district" varchar DEFAULT NULL,
  "job_date" date DEFAULT NULL,
  "job_id" varchar DEFAULT NULL,
  "cgst_amount" NUMERIC DEFAULT NULL,
  "tax_rate_cgst" NUMERIC DEFAULT NULL,
  "sgst_amount" NUMERIC DEFAULT NULL,
  "tax_rate_sgst" NUMERIC DEFAULT NULL,
  "tax_rate_cess" NUMERIC DEFAULT NULL,
  "igst_amount" NUMERIC DEFAULT NULL,
  "tax_rate_igst" NUMERIC DEFAULT NULL,
  "cess_amount" NUMERIC DEFAULT NULL,
  "is_bill_of_supply" varchar DEFAULT NULL,
  "reverse_charge" varchar DEFAULT NULL,
  "tax_direction" varchar DEFAULT NULL,
  "chassis_number" varchar DEFAULT NULL,
  "engine_number" varchar DEFAULT NULL,
  "state_cess_tax_rate" NUMERIC DEFAULT NULL,
  "state_cess_amount" NUMERIC DEFAULT NULL,
  "bill_type" varchar DEFAULT NULL,
  "bill_to_name" varchar DEFAULT NULL,
  "bill_to_address" TEXT,
  "subscription_model" varchar DEFAULT NULL,
  "subscription_partner_gstin" varchar DEFAULT NULL,
  "b2b_category_type" varchar DEFAULT NULL,
  "tour_rental_flag" varchar DEFAULT NULL,
  "sales_person" varchar DEFAULT NULL,
  "location" varchar DEFAULT NULL,
  "insurance_company" varchar DEFAULT NULL,
  "insurance_invoice_no" varchar DEFAULT NULL,
  "reg_no" varchar DEFAULT NULL,
  "uploaded_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__workshop_stock" (
  "id" INTEGER,
  "month_date" date NOT NULL,
  "opening_value" NUMERIC DEFAULT NULL,
  "closing_value" NUMERIC DEFAULT NULL,
  "uploaded_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id"),
  UNIQUE ("month_date")
);

CREATE TABLE IF NOT EXISTS "legacy_automotive__workshop_commission_income" (
  "id" INTEGER,
  "claim_date" date NOT NULL,
  "line_amount" NUMERIC NOT NULL,
  "claim_number" varchar DEFAULT NULL,
  "provisional_claim_number" varchar DEFAULT NULL,
  "workflow_status" varchar DEFAULT NULL,
  "material_code" varchar DEFAULT NULL,
  "item_description" varchar DEFAULT NULL,
  "raw_row" TEXT DEFAULT NULL,
  "uploaded_at" timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "local_workshop_commission_claim_date"
  ON "legacy_automotive__workshop_commission_income" ("claim_date");
