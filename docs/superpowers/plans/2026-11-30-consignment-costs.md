# Consignment Costs Implementation Plan

**Goal:** Maintain per-variant consignment costs and complete missing costs on Sweet House Shopee reports.

**Architecture:** The authenticated app manages catalog costs and per-report snapshots. It reads the existing Google Sheets summary, resolves costs in the database and writes only the cost column. Reopening an incomplete report shows missing variants and lets the user save and retry.

**Tech Stack:** Node.js, SQLite, Supabase, Google Sheets API, Playwright.

1. Cover catalog import, report synchronization, missing inputs, retry, and frozen costs with an isolated browser test.
2. Add local and Supabase persistence for variant costs and report snapshots.
3. Add authenticated routes and the consignment costs page.
4. Connect the saved Shopee workflow to report synchronization. Verify browser flows and regression tests.
