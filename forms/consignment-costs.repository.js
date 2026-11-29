const { openInventoryDatabase } = require("./inventory-db.logic.js");
const { supabaseRequest } = require("./supabase.logic.js");

const schema = `
  CREATE TABLE IF NOT EXISTS consignment_costs (
    variant_key TEXT PRIMARY KEY, product_name TEXT NOT NULL, parent_sku TEXT NOT NULL,
    sku TEXT NOT NULL, option_name TEXT NOT NULL, unit_cost_satang INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS consignment_shopee_reports (
    spreadsheet_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL
  );
`;

function createLocalRepository(rootDir) {
  function run(operation) {
    const db = openInventoryDatabase(rootDir);
    try {
      db.exec(schema);
      return operation(db);
    } finally {
      db.close();
    }
  }
  return {
    listCosts: () => run(db => db.prepare("SELECT * FROM consignment_costs ORDER BY variant_key").all()),
    saveCosts: (records, replace) => run(db => {
      const conflict = replace ? `DO UPDATE SET product_name=excluded.product_name, parent_sku=excluded.parent_sku,
        sku=excluded.sku, option_name=excluded.option_name, unit_cost_satang=excluded.unit_cost_satang,
        updated_at=excluded.updated_at` : "DO NOTHING";
      const statement = db.prepare(`INSERT INTO consignment_costs VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(variant_key) ${conflict}`);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const r of records) statement.run(r.variant_key, r.product_name, r.parent_sku, r.sku, r.option_name, r.unit_cost_satang, r.updated_at);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }),
    getReport: id => run(db => {
      const row = db.prepare("SELECT revision, payload FROM consignment_shopee_reports WHERE spreadsheet_id = ?").get(id);
      return row ? { revision: row.revision, payload: JSON.parse(row.payload) } : null;
    }),
    compareAndSetReport: (id, revision, payload) => run(db => {
      const value = JSON.stringify(payload);
      const result = revision === null
        ? db.prepare("INSERT OR IGNORE INTO consignment_shopee_reports VALUES (?, 0, ?)").run(id, value)
        : db.prepare("UPDATE consignment_shopee_reports SET revision = revision + 1, payload = ? WHERE spreadsheet_id = ? AND revision = ?").run(value, id, revision);
      return result.changes === 1;
    }),
  };
}

function createCloudRepository(client) {
  const request = (table, query, options) => supabaseRequest(client, `/rest/v1/${table}?${query}`, options);
  const costsTable = "consignment_costs";
  const reportsTable = "consignment_shopee_reports";
  return {
    async listCosts() {
      const records = [];
      const size = 500;
      for (let offset = 0; ; offset += size) {
        const page = await request(costsTable, `select=*&order=variant_key&limit=${size}&offset=${offset}`);
        records.push(...page);
        if (page.length < size) return records;
      }
    },
    async saveCosts(records, replace) {
      await request(costsTable, "on_conflict=variant_key", {
        method: "POST",
        headers: { Prefer: `resolution=${replace ? "merge" : "ignore"}-duplicates,return=minimal` },
        body: records,
      });
    },
    async getReport(id) {
      const rows = await request(reportsTable, `spreadsheet_id=eq.${encodeURIComponent(id)}&select=revision,payload`);
      return rows[0] || null;
    },
    async compareAndSetReport(id, revision, payload) {
      const rows = revision === null
        ? await request(reportsTable, "on_conflict=spreadsheet_id", {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
          body: { spreadsheet_id: id, revision: 0, payload },
        })
        : await request(reportsTable, `spreadsheet_id=eq.${encodeURIComponent(id)}&revision=eq.${revision}`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: { revision: revision + 1, payload },
        });
      return rows.length === 1;
    },
  };
}

function createConsignmentCostRepository({ rootDir, client }) {
  return client ? createCloudRepository(client) : createLocalRepository(rootDir);
}

module.exports = { createConsignmentCostRepository };
