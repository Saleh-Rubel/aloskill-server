# Deploying with GitHub Actions + Coolify

The VPS no longer builds anything. GitHub Actions builds a Docker image on each
push to `main` or `sumaiya`, pushes it to GitHub Container Registry (GHCR), and
calls Coolify's deploy webhook. Coolify only pulls the image and restarts the
container.

| App | Image | Container port |
| --- | --- | --- |
| Frontend (Next.js) | `ghcr.io/<owner>/<repo>:<branch>` | 3000 |
| Server (API + email worker + video worker) | `ghcr.io/<owner>/<repo>:<branch>` | 5000 |

`<owner>/<repo>` is the lowercase GitHub repository the workflow runs in, for
example `ghcr.io/the-ghost-organization/aloskill-server:sumaiya`. Each push also
gets a `sha-<short>` tag, which you can use to roll back.

## 1. GitHub secrets

Repository → Settings → Secrets and variables → Actions → New repository secret.
To use different values per branch, create an Environment named after the
branch (`main`, `sumaiya`) and put the secrets there instead.

Frontend repository:

| Secret | Example | Required |
| --- | --- | --- |
| `NEXT_PUBLIC_BACKEND_API_URL` | `https://api.example.com/api/v1` | yes |
| `NEXT_PUBLIC_BACKEND_BASE_URL` | `https://api.example.com` | yes |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID` | Google OAuth client id | yes |
| `NEXTAUTH_URL` | `https://www.example.com` | yes |
| `NEXT_PUBLIC_WHATSAPP_NUMBER` | `8801XXXXXXXXX` | no |
| `NEXT_PUBLIC_WHATSAPP_MESSAGE` | default chat text | no |
| `COOLIFY_WEBHOOK` | see step 4 | for auto deploy |
| `COOLIFY_TOKEN` | see step 4 | for auto deploy |

`NEXT_PUBLIC_*` values are baked into the browser bundle, so changing one needs
a new build (re-run the workflow). `NEXTAUTH_SECRET` is **not** a build secret:
it is set only in Coolify (runtime).

Server repository: only `COOLIFY_WEBHOOK` and `COOLIFY_TOKEN`. All other server
settings stay in Coolify's environment variables.

## 2. Let the VPS pull from GHCR

GHCR packages are private by default. Either make each package public
(GitHub → your org/profile → Packages → package → Package settings → Change
visibility), or log the VPS in once:

1. GitHub → Settings → Developer settings → Personal access tokens →
   Tokens (classic) → scope `read:packages` only.
2. SSH to the VPS as the user Coolify connects with (usually `root`) and run:

   ```bash
   echo "<token>" | docker login ghcr.io --username <github-username> --password-stdin
   ```

## 3. Switch each Coolify app to a Docker Image

For each app (or create a new one: + New → Docker Image):

1. Build Pack / source: **Docker Image**.
2. Image: `ghcr.io/<owner>/<repo>`, tag: the branch name (e.g. `sumaiya`).
3. Ports Exposes: `3000` (frontend) or `5000` (server).
4. Environment variables: keep the existing runtime values. Untick
   "Available at Buildtime" (nothing is built on the VPS any more).
   - Frontend runtime needs at least `NEXTAUTH_SECRET` (32+ chars) and
     `NEXTAUTH_URL`.
   - Server keeps `DATABASE_URL`, JWT/cookie secrets, Redis, EPS, Resend, etc.
     `PORT` defaults to 5000.
5. Server only, optional:
   - Migrations run automatically on start (`prisma migrate deploy`). Set
     `RUN_MIGRATIONS=false` to turn that off.
   - Add a persistent volume mounted at `/app/private-video-uploads` so
     resumable video uploads survive a restart.
   - Container logs are in Coolify; file logs go to `/app/src/logs` (add a
     volume there if you want to keep them).
6. Deploy once by hand to check it starts.

## 4. Deploy webhook

1. Coolify → Settings → Advanced → enable **API access**.
2. Keys & Tokens → API Tokens → create a token with only the **Deploy**
   permission (untick Read). Copy it into the GitHub secret `COOLIFY_TOKEN`.
3. Open the app → Webhooks → copy **Deploy Webhook** (looks like
   `https://<coolify>/api/v1/deploy?uuid=<app-uuid>&force=false`) into
   `COOLIFY_WEBHOOK`.
4. Turn off Coolify's own Git auto-deploy for this app, so a push doesn't
   trigger two deployments.

If the two Coolify secrets are missing, the workflow still pushes the image and
skips the deploy step.

## Rolling back

Set the image tag in Coolify to an older `sha-<short>` tag and redeploy.

## Building locally

```bash
docker build -t aloskill-server .
docker build -t aloskill-web \
  --build-arg NEXT_PUBLIC_BACKEND_API_URL=... \
  --build-arg NEXT_PUBLIC_BACKEND_BASE_URL=... \
  --build-arg NEXT_PUBLIC_GOOGLE_CLIENT_ID=... \
  --build-arg NEXTAUTH_URL=... .
```
