# Accord Medical maintenance dashboard

The dashboard tracks the first preventive service after an equipment sale. It combines local sales and duration workbooks, presents a prioritized service queue, and provides client, exclusion, and data review views.

## Run locally

Use Node.js 22 or later with npm. From the project root, run:

```sh
npm install
npm run dev
```

Open [the local dashboard](http://127.0.0.1:3000). The server defaults to the local machine. For a compiled run, use `npm run build` followed by `npm start`. Run `npm run check` for type checking and `npm test` for the scheduling and import regression tests.

## Import and refresh

- Put sales workbooks in `sales data/` and the reference workbook in `machine duration data/`. Both folders accept `.xlsx`, `.xls`, and `.csv`.
- Sales sheets need client, equipment name, and sale date headers. The supplied `Customer Name`, `Item Name`, and `Invoice Date` headers are supported. Include quantity, invoice, customer ID, SKU, model, serial number, and region when available.
- Catalog sheets need a machine name, model, or SKU and a duration column. The supplied `Machine Name`, `Servicing Duration`, and `Interval (Months)` headers work as provided. Supported rules include `6 months`, `1 year`, and explicit exclusions such as `None`, `N/A`, and `0`. If both duration columns are present, their nonempty values must agree.
- Use ISO dates such as `2026-12-02`, the source workbook's `2026/12/02` format, day-first dates such as `02/12/2026`, or native Excel dates. Sale dates come from invoice rows because filenames may describe a different month.
- In **Data sources**, **Reload folders** reads fresh files from disk. An upload replaces the selected feed for the open tab and recalculates against the other active feed. Upload all files needed for that feed in a single batch. To make the replacement available on future visits, place the workbook files in the appropriate local folder.
- If both folders contain no supported files, the app runs with labeled sample data. Import issues include workbook, sheet, and row references where available.

## Matching and scheduling

Names, model codes, and SKUs are normalized for case, punctuation, and spacing. Equipment matching also handles established spelling, word-order, and capacity variants, such as `Autoclave 24L` and `24 Litres Autoclave`. Possible typos are suggested in Data review. Conflicts, incomplete rules, and unmatched items require a verified catalog entry before scheduling. Explicit exclusions appear only in Non-serviceable. Accord service rules take precedence over workbook entries. The 18L and 24L autoclaves require no scheduled servicing. X-Ray Machine, including Digital X-Ray Machine, uses a 12-month interval. These rules are visible in **Data sources**.

The service date is the invoice date plus six or twelve calendar months. If the destination month is shorter, the result is its final day. The dashboard compares date-only values against today's date in `Africa/Nairobi` and updates an open page after midnight. The due-soon window is inclusive and includes today. Service KPIs use reported quantities and count one unit when quantity is unavailable. Review, exclusion, and table counts use sales rows.

Use the status, client, and available region filters to build a field list. CSV and print use the full filtered result across all pages.

## Architecture

| File | Responsibility |
| --- | --- |
| `src/ingest.ts` | SheetJS workbook parsing, typed records, import diagnostics, and sample data |
| `src/domain.ts` | Matching, queue eligibility, and date calculations |
| `src/server.ts` | Local Node.js server, folder reads, and multipart upload endpoints |
| `src/app.ts` | Dashboard views, filters, details, and exports |
| `public/index.html`, `public/styles.css` | Responsive dashboard and print layout |
| `test/schedule.test.mjs` | Schedule boundaries, import formats, and exclusion regressions |

## Connect Supabase

1. Copy `.env.example` to `.env`. Set the project HTTPS URL and a server-side secret key (`SUPABASE_SECRET_KEY`) or legacy `SUPABASE_SERVICE_ROLE_KEY`.
2. In the project's **SQL Editor**, run [supabase/schema.sql](supabase/schema.sql). It creates the two workbook feeds in a single table, enables row-level security, grants backend access, and registers the table with Supabase Realtime. Keep the Supabase Data API enabled.
3. Restart the app and open **Data sources**. Choose **Import local folders** to load the existing workbooks into an empty database or fill a missing feed. This import preserves feeds already stored in Supabase. Upload a workbook from the same page to replace its feed.
4. Open the dashboard in two tabs and upload an updated workbook in one tab to verify the other reflects the change.

With Supabase configured, the database is the source of truth. The server reads and writes the sales and catalog feeds through the Supabase Data API, keeping the key server-side. Database change notifications are relayed to the dashboard via same-origin server-sent events. A 15-second revision check recovers missed notifications and only fetches the full dataset when it changes. The date rules continue to run against today's date in Nairobi. With no Supabase settings, the app continues to run in local workbook mode.

The dashboard listens on loopback in Supabase mode. The Supabase key authenticates the backend to the database. A shared network deployment would also need dashboard user authentication.

## Deploy to Vercel

Deploy the repository root using Vercel's **Other** framework preset. The checked-in `vercel.json` sets the build command, static output, and API rewrites. The hosted function uses the same scheduling and Supabase code as local mode. It handles requests without starting the local Node listener.

Add these variables in the Vercel project settings for the deployment environment, then redeploy.

| Name | Value |
| --- | --- |
| `SUPABASE_URL` | HTTPS URL of the Supabase project |
| `SUPABASE_SECRET_KEY` | Supabase server-only key. Alternatively use `SUPABASE_SERVICE_ROLE_KEY`. |
| `ACCORD_DASHBOARD_USERNAME` | Username for the browser login prompt |
| `ACCORD_DASHBOARD_PASSWORD` | Strong, unique password for the browser login prompt |

Vercel reads the feeds already stored in Supabase. Hosted uploads replace the selected feed and accept batches up to 4 MB. Import local folders from the local app, or use the hosted upload controls. Hosted dashboards check the Supabase revision every 15 seconds and refresh immediately after their own uploads. Local dashboards also use their persistent Realtime event stream.

To verify a deployment, open its URL, enter the dashboard credentials, and check the Supabase indicator. If the function still fails, open the deployment's Runtime Logs and match the request ID from the Vercel error page. A missing environment variable returns a configuration message with HTTP 503.
