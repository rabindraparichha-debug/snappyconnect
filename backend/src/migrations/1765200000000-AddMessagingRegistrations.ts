import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where a customer's US text-message registration (10DLC) is collected.
 *
 * Carriers require every business sending texts to register a brand and a
 * campaign. The customer supplies the facts only they hold — legal name, tax
 * id, how consent was obtained — and the operator files it for them.
 *
 * One row per tenant, created empty the first time the form is opened.
 */
export class AddMessagingRegistrations1765200000000 implements MigrationInterface {
  name = 'AddMessagingRegistrations1765200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "messaging_registrations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL,
        "legalName" character varying NOT NULL DEFAULT '',
        "displayName" character varying NOT NULL DEFAULT '',
        "taxId" character varying NOT NULL DEFAULT '',
        "entityType" character varying NOT NULL DEFAULT '',
        "country" character varying NOT NULL DEFAULT '',
        "addressLine" character varying NOT NULL DEFAULT '',
        "city" character varying NOT NULL DEFAULT '',
        "state" character varying NOT NULL DEFAULT '',
        "postalCode" character varying NOT NULL DEFAULT '',
        "website" character varying NOT NULL DEFAULT '',
        "vertical" character varying NOT NULL DEFAULT '',
        "contactName" character varying NOT NULL DEFAULT '',
        "contactEmail" character varying NOT NULL DEFAULT '',
        "contactPhone" character varying NOT NULL DEFAULT '',
        "useCase" text NOT NULL DEFAULT '',
        "sampleMessage1" text NOT NULL DEFAULT '',
        "sampleMessage2" text NOT NULL DEFAULT '',
        "optInDescription" text NOT NULL DEFAULT '',
        "optInUrl" character varying NOT NULL DEFAULT '',
        "estimatedDailyMessages" integer NOT NULL DEFAULT 0,
        "status" character varying NOT NULL DEFAULT 'draft',
        "reviewNote" text,
        "brandId" character varying,
        "campaignId" character varying,
        "submittedAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_messaging_registrations" PRIMARY KEY ("id"),
        CONSTRAINT "FK_messaging_registrations_tenant"
          FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE
      )
    `);
    // One per tenant: a second form would be a second answer to the same
    // question, and only one can be filed.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_messaging_registrations_tenantId" ON "messaging_registrations" ("tenantId")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_messaging_registrations_status" ON "messaging_registrations" ("status")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "messaging_registrations"`);
  }
}
