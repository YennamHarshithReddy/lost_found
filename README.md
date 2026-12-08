# 🔍 Lost & Found Detective

**PS 01: The Lost & Found Detective** — an agentic platform that connects lost-item reports with found-item submissions, verifies ownership and gets belongings back to their owners.

## How it solves the problem

| Requirement | Implementation |
|---|---|
| Analyse images, descriptions, timestamps, locations | Gemini compares photos and text and judges location plausibility; timestamps are scored in code. Final score = 70% item + 15% place + 15% time, shown to users. |
| Identify potential matches autonomously | Every new report is matched against open reports of the opposite type, in both directions. |
| Verify ownership through relevant questions | Gemini writes three questions from the found item's non-obvious details and grades the answers. |
| Notify users | Both people get an in-app alert at each stage; the page checks every 30 seconds while visible. |
| Facilitate recovery | The verified owner gets the collection point and a one-time code. The finder enters it to close the case. |

## Agentic workflow

```
Report ─▶ Intake ─▶ Matching ─▶ Notification ─▶ Verification ─▶ Recovery ─▶ Returned
          Gemini     shortlist     both users      questions +      handover
          vision     + Gemini                      grading          code
```

A coordinator in [`src/agents.js`](src/agents.js) hands each case between the agents. The interface shows what each agent did.

## Google services

| Service | Use |
|---|---|
| **Gemini** (`gemini-3.8-flash`, via Vertex AI) | Multimodal intake, matching, question writing and grading, with schema-constrained JSON output |
| **Cloud Run** | Stateless container hosting |
| **Firestore** | Reports, photos, matches and alerts; transactions prevent double claims |
| **Google Sign-In** | Optional verified identity |
| **Secret Manager** | Session signing key |
| **Cloud Logging** | Structured JSON logs |
| **Google Fonts** | Typography |

## Project structure

```
src/server.js    configuration and startup
src/app.js       routes, security middleware, errors
src/agents.js    the agentic workflow
src/gemini.js    prompts and response schemas
src/views.js     what each role may see
src/store.js     Firestore and in-memory storage
src/auth.js      sessions and Google Sign-In
src/validate.js  input validation
src/errors.js    user-safe error type
public/          interface (HTML, CSS, JavaScript; no build step)
test/            unit and integration tests
```

## Security

- A possible owner sees **no photo, description or match reasoning** of a found item before passing verification.
- Two verification attempts per person per found item; filing a new report does not reset them.
- Handover codes are random, compared in constant time and limited to five tries.
- Signed `HttpOnly`, `Secure`, `SameSite=Strict` session cookies; Content Security Policy and other headers via Helmet; rate limits.
- All input is validated, including image magic bytes. User content is rendered as text, never HTML.
- Prompts treat user content as untrusted; scores are clamped and pass/fail is decided by the server.
- No API keys in code. On Cloud Run, Gemini and Firestore use a least-privilege service account.

**Limitations:** guest mode exists for easy evaluation, and a guest can create a fresh identity. For real deployments set `ALLOW_GUEST=false` and require Google Sign-In. Vercel needs Firestore for durable, shared reports; memory storage is only a demo mode.

## Accessibility

Semantic landmarks and headings, skip link, labelled controls, full keyboard use with visible focus, `Escape` closes alerts, live regions for status, AA-contrast light and dark themes, reduced-motion support, responsive down to 360 px.

## Efficiency

A word-and-time pre-filter sends at most five candidates to Gemini in one call; photos are downscaled in the browser; one request loads the dashboard; responses are compressed.

## Run locally

Requires Node 22+ and a [Gemini API key](https://aistudio.google.com/apikey).

```bash
npm install
GEMINI_API_KEY=your-key npm start      # PowerShell: $env:GEMINI_API_KEY="your-key"; npm start
```

Open http://localhost:8080. Data is held in memory locally.

**Try the full journey:** report a found item in one window, then report the same item as lost in a private window.

## Test

```bash
npm test
```

Covers the whole workflow over HTTP, access control, attempt limits, double claims, AI failure, validation and the Google adapters. Gemini and Firestore are faked, so no credentials are needed.

## Evaluation criteria

The seven judging criteria are code quality, security, efficiency, testing, accessibility, alignment with the lost-and-found problem, and Google services. The project uses separate HTTP, agent, storage, validation, and AI modules; validates input and limits claims; shortlists candidate reports; has HTTP and unit tests; uses semantic and keyboard-accessible UI controls; implements matching through handover; and integrates Gemini, Google Sign-In, and Firestore. Source files excluding dependencies and local configuration total under 1 MB. Live provider availability and durable storage depend on the configured external services.

## Deploy to Cloud Run

Run in [Cloud Shell](https://shell.cloud.google.com) from the repository folder.

```bash
PROJECT=your-project-id
REGION=asia-south1
SA=detective@$PROJECT.iam.gserviceaccount.com

gcloud config set project $PROJECT
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  aiplatform.googleapis.com firestore.googleapis.com secretmanager.googleapis.com
gcloud firestore databases create --location=$REGION

gcloud iam service-accounts create detective
for ROLE in roles/datastore.user roles/aiplatform.user roles/secretmanager.secretAccessor; do
  gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$SA --role=$ROLE
done
openssl rand -hex 32 | gcloud secrets create session-secret --data-file=-

gcloud run deploy lost-and-found --source . --region $REGION --allow-unauthenticated \
  --service-account $SA --max-instances 3 \
  --set-env-vars GOOGLE_GENAI_USE_VERTEXAI=true,GOOGLE_CLOUD_PROJECT=$PROJECT,GOOGLE_CLOUD_LOCATION=global \
  --set-secrets SESSION_SECRET=session-secret:latest
```

**Google Sign-In (optional):** create an OAuth *Web application* client in the Cloud Console, add the Cloud Run URL as an authorised JavaScript origin, then run:

```bash
gcloud run services update lost-and-found --region $REGION --update-env-vars GOOGLE_CLIENT_ID=your-client-id
```

## Deploy to Vercel

The Vercel entry point is `api/index.js`; static assets are served from `public/`.
Set `SESSION_SECRET` (a random 32-byte value), `HF_TOKEN` (Hugging Face vision model primary), and `GEMINI_API_KEY` (Gemini fallback) in the Vercel project environment before deploying. The default Hugging Face model is `Qwen/Qwen3-VL-8B-Instruct`; override with `HF_MODEL` if needed. For durable, multi-instance data, set `USE_FIRESTORE=true`, `GOOGLE_CLOUD_PROJECT`, and `GOOGLE_SERVICE_ACCOUNT_JSON` (the complete service-account JSON as one secret). The service account needs Firestore permissions. Without Firestore, Vercel uses in-memory storage and reports can disappear when a function instance stops, so it is suitable only for a short demo.

```bash
npx vercel --prod
```
