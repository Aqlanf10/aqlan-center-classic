-- Studio could durably reserve file numbers outside PostgreSQL, even when the patient
-- transaction rolled back. SQL (including its sequence) cannot prove that watermark.
-- A self provenance marks ONLY the original writer awaiting its Studio handoff.
-- Real restore targets have a different instance_id from their archive's writer.
UPDATE patient_number_writer AS writer
   SET state = 'restored', archive_writer = writer.instance_id
 WHERE writer.singleton AND writer.state = 'active'
   AND writer.archive_writer IS NULL AND writer.successor IS NULL
   AND EXISTS (
     SELECT 1 FROM schema_migrations
      WHERE version = '0095' AND name = 'ortho_privacy_permissions' AND NOT adopted
        AND checksum IN (
          '20c54b375f7e41aaf2f22a2c4038de01c70da9b597b767bfe09e2cf7c7c18667',
          'eca0ea806e0d69ae68b6796afa0f93e597e5cc936b6bb32d0aa58a54eaa7e86e'
        )
   );
