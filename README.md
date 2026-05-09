# HVAC Report Worker

A lightweight Node.js service that renders HVAC PDF/DOCX reports in the background.
It polls the `report_jobs` table in Supabase, renders the document, uploads it to
Supabase Storage, and sends a notification back to the requesting user.

## How it works

```
Next.js UI  →  POST /api/reports/enqueue  →  inserts report_jobs row
Worker      →  polls claim_next_report_job RPC  →  renders PDF/DOCX
Worker      →  uploads to Storage bucket "reports"
Worker      →  updates reports.status = 'ready'
Worker      →  inserts notifications row
UI          →  Supabase Realtime receives notification  →  bell badge + toast
User        →  clicks notification → /reports/<id>  →  Download button
```

---

## Deploy to Render

### Prerequisites

1. Push the monorepo to GitHub (the `worker/` folder lives inside the same repo as the Next.js app).
2. Sign up at [render.com](https://render.com) — the $7/mo Starter plan keeps the service alive 24/7 (free plan sleeps after 15 min idle, causing ~30 s cold starts on the first report after idle).
3. Unpause your Supabase project and apply the database migration:
   - Open your Supabase project dashboard → SQL Editor
   - Paste and run the contents of `supabase/migrations/20260508000000_reports_async_pipeline.sql`
4. Create the **"reports" storage bucket** in Supabase:
   - Go to Storage → New Bucket → Name: `reports` → **Private** (not public)
   - Add storage policies (paste into SQL Editor):
     ```sql
     -- Only the file owner can read their reports
     create policy "reports_owner_select"
       on storage.objects for select
       using (bucket_id = 'reports' and owner = auth.uid()::text);

     -- Service role can write (worker uploads)
     create policy "reports_service_role_insert"
       on storage.objects for insert
       with check (bucket_id = 'reports');

     create policy "reports_service_role_update"
       on storage.objects for update
       using (bucket_id = 'reports');
     ```

### Render setup

1. In the Render dashboard, click **New → Web Service**.
2. Connect your GitHub repo.
3. Configure:
   | Field | Value |
   |---|---|
   | **Name** | `hvac-report-worker` |
   | **Root Directory** | `worker` |
   | **Runtime** | `Node` |
   | **Node version** | `20` |
   | **Build Command** | `npm install && npm run build` |
   | **Start Command** | `npm start` |
   | **Plan** | Starter ($7/mo) or Free |

4. Add the following **Environment Variables**:

   | Key | Value |
   |---|---|
   | `SUPABASE_URL` | `https://xhltotufcmzktpievkzf.supabase.co` |
   | `SUPABASE_SERVICE_ROLE_KEY` | *(from Supabase dashboard → Settings → API → service_role key)* |
   | `WORKER_ID` | `render-worker-1` |
   | `NEXT_PUBLIC_APP_URL` | `https://your-nextjs-app.vercel.app` |

5. Click **Deploy**.
6. Copy the deployed service URL (e.g. `https://hvac-report-worker.onrender.com`) and add it to your **Next.js** environment:
   ```
   REPORT_WORKER_URL=https://hvac-report-worker.onrender.com
   ```
   then redeploy (or set in Vercel dashboard).

### Health check

After deployment, verify the worker is running:
```
GET https://hvac-report-worker.onrender.com/healthz
```
Expected response:
```json
{ "status": "ok", "workerId": "render-worker-1", "uptime": 42.5 }
```

---

## Local development

```bash
cd worker
npm install
# Copy env vars:
cp ../.env .env.local
# Edit .env.local and add WORKER_ID and NEXT_PUBLIC_APP_URL
npm run dev
```

The worker will start on port 3001 by default.

---

## Monitoring

- Render's dashboard shows real-time logs from the worker.
- Look for `[worker]` and `[render/perf]` prefixed lines.
- A healthy worker loop logs: `[worker] Poll loop started` at boot and
  `[worker] Processing job <id>` for each job it claims.
