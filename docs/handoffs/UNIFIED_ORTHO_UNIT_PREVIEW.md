# Unified orthodontic unit (Aqlan Center experimental preview)

Add `orthoPreview=1` to an existing patient link, for example
`/patients/<patient-id>?tab=treatment&sub=ortho&orthoPreview=1`.
The normal links can be made to open this presentation by building the **isolated experimental** app with
`NEXT_PUBLIC_AQLAN_UNIFIED_ORTHO_UI=1`. Do not enable it on the clinic or on the live trial until reviewed.
This UI flag changes presentation only; it does not grant access. Removing the preview parameter
(or rebuilding with the flag disabled) restores the previous presentation.

The unit opens on the existing advanced adjustments form; explicit ceph links open Measurements and Analyses.
No data migration, change of numbering, or change to case IDs, adjustment and approval APIs, storage or rights.
Previously recorded Ceph studies are available separately as read-only history within the unit (where the existing grants allow it).
Historical studies are **not** converted into editable new-tool drafts or reinterpreted. Existing archived records
and direct links are retained. Validate availability of historical case workflows before enabling the UI globally.
