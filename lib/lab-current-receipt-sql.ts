// Only fixed aliases and receipt stage constants are accepted from query code.
export function labCurrentReceiptSql(alias: "l" | "o", stage: "try_in_receive" | "final_receive") {
  return `CASE
    WHEN ${alias}.status IN ('cancelled', 'delivered') OR ${alias}.doctor_closed_at IS NOT NULL THEN FALSE
    WHEN ${alias}.requires_try_in IS NULL AND ${alias}.piece_location IS NULL THEN ${alias}.status = 'received'
    WHEN ${alias}.piece_location = 'clinic_drawer'
      AND NULLIF(BTRIM(${alias}.storage_drawer), '') IS NOT NULL
      AND NULLIF(BTRIM(${alias}.storage_slot), '') IS NOT NULL
      THEN EXISTS (SELECT 1 FROM lab_custody_handoffs receipt
                    WHERE receipt.lab_order_id = ${alias}.id AND receipt.cycle_no = ${alias}.current_cycle_no
                      AND receipt.stage_code = '${stage}' AND receipt.applicability = 'recorded'
                      AND receipt.location_after = 'clinic_drawer')
    ELSE FALSE
  END`;
}
