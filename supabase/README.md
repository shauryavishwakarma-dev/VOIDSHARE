# VOIDSHARE Backend (Supabase + Cloudflare R2)

Zero-knowledge hybrid P2P + Cloud Fallback backend. Postgres stores **only** transfer metadata; encrypted payloads are stored ephemerally in Cloudflare R2 via S3 Multipart Uploads and permanently deleted on download or after 24 hours.

---

## 1. Cloudflare R2 CORS Policy

In **Cloudflare Dashboard -> R2 -> `<your-bucket>` -> Settings -> CORS Policy**, add the following JSON policy.  
`ExposeHeaders: ["ETag"]` is required so the browser can read each uploaded part's `ETag` for `r2-multipart-complete`.

```json
[
  {
    "AllowedOrigins": [
      "http://localhost:5173",
      "https://your-production-domain.com"
    ],
    "AllowedMethods": [
      "GET",
      "PUT",
      "HEAD"
    ],
    "AllowedHeaders": [
      "Content-Type",
      "Content-Length"
    ],
    "ExposeHeaders": [
      "ETag"
    ],
    "MaxAgeSeconds": 3600
  }
]
```

---

## 2. Cloudflare R2 24-Hour Auto-Delete Lifecycle Rule

In **Cloudflare Dashboard -> R2 -> `<your-bucket>` -> Settings -> Object Lifecycle Rules**, create a rule (or apply via R2 API / `wrangler`) to expire orphaned objects and abort incomplete multipart uploads after **1 day (24 hours)**:

```json
{
  "rules": [
    {
      "id": "voidshare-24h-ttl-cleanup",
      "enabled": true,
      "conditions": {
        "prefix": "transfers/"
      },
      "deleteObjectsTransition": {
        "condition": {
          "type": "Age",
          "maxAge": 86400
        }
      },
      "abortMultipartUploadsTransition": {
        "condition": {
          "type": "Age",
          "maxAge": 86400
        }
      }
    }
  ]
}
```

---

## 3. Deploy Database & Edge Functions

```bash
# 1. Push database schema & RLS policies
supabase db push

# 2. Set Edge Function secrets (from supabase/.env)
supabase secrets set --env-file supabase/.env

# 3. Deploy all 6 Edge Functions
supabase functions deploy create-transfer
supabase functions deploy r2-multipart-init
supabase functions deploy r2-multipart-sign-part
supabase functions deploy r2-multipart-complete
supabase functions deploy r2-download-url
supabase functions deploy complete-transfer
```
