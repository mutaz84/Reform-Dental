# ReformDental Control Center

Your private site for setting up and managing the dental offices that use ReformDental.
Each office gets its own website and its own database; this site keeps the list of offices,
their plans and (in later updates) runs their setup and billing.

**Step 1 (this version):** sign-in for you only, the list of offices, the New office form,
office details with history, and plans.
**Step 2:** create each office's database, website and owner invite from here.
**Step 3:** card payments with Stripe, automatic suspend and reactivate.

## What's in this folder

| Path | What it is |
|---|---|
| `index.html`, `login.html`, `no-access.html` | The screens |
| `staticwebapp.config.json` | Who can get in: only accounts with the `controladmin` role |
| `api/` | The server (Azure Functions): `/api/offices`, `/api/plans`, `/api/me` |
| `database/control-center-schema.sql` | Creates the Control Center's tables (run once) |
| `dev/server.js` | Local test server (not used in Azure) |
| `tests/` | Automated tests |

The main ReformDental sites (gray-forest, black-sky) don't serve this folder; the root
`staticwebapp.config.json` returns "not found" for `/control-center/*`.

## One-time setup in Azure (about 15 minutes)

### 1. Create the Control Center's database
1. In the Azure portal, open your existing **SQL server** (the one gray-forest uses).
2. Choose **+ Create database**. Name: `rd-control`. For size, the smallest option is plenty
   (it holds a few rows per office).
3. When it's ready, open the database, choose **Query editor**, sign in, paste the contents of
   `database/control-center-schema.sql` and choose **Run**. The last result shows three tables
   with 0 rows.

### 2. Create the Control Center's website
1. In the Azure portal, search **Static Web Apps** and choose **+ Create**.
2. Name: `rd-control-center`. Plan: **Free** is fine for this site.
3. Source: **GitHub**, repository `mutaz84/Reform-Dental`, branch `main`.
4. Build presets: **Custom**.
   - App location: `control-center`
   - Api location: `control-center/api`
   - Output location: leave empty
5. Choose **Review + create**, then **Create**. Azure adds a workflow file to your repo and
   deploys the site. That takes a few minutes; you'll see it under the repo's **Actions** tab.

### 3. Connect the website to its database
1. In the Azure portal, open the `rd-control` database and choose **Connection strings**.
   Copy the **ADO.NET** one and put in the SQL password where it says `{your_password}`.
2. Open the `rd-control-center` Static Web App, choose **Settings > Environment variables**,
   and add one:
   - Name: `CONTROL_DB_CONNECTION`
   - Value: the connection string from the previous step
3. Choose **Apply**.

### 4. Give yourself access
1. In the `rd-control-center` Static Web App, choose **Role management > Invite**.
2. Authentication provider: **Microsoft** (or GitHub if you prefer to sign in with GitHub).
3. Invitee details: your email (or GitHub username).
4. Role: `controladmin` (exactly like that).
5. Choose **Generate**, copy the invitation link, and open it in your browser while signed in
   to that Microsoft or GitHub account.

Anyone without that role sees "This account doesn't have access", and the server refuses
their requests as well.

### 5. Start using it
Open the site's address (shown on the Static Web App's **Overview** page), sign in, then:
1. **Plans > New plan**: your plan name, monthly price and free-trial days.
2. **Offices > New office**: office name, short name, owner name and email, plan.

The short name becomes the office's website and database name (`rd-<short name>`), so it can
only use lowercase letters, numbers and dashes, and can't change once setup starts.

## Trying it on your computer

```
node control-center/dev/server.js
```
Open http://localhost:4280. You're signed in as a test admin and data is kept in memory
(it's gone when you stop the server). Add `DEV_ROLES=none` to see the sign-in page, or
`DEV_ROLES=authenticated` to see the "no access" page.

## Tests

```
node control-center/tests/api.test.js     # server: sign-in checks, validation, offices, plans
python3 control-center/tests/ui_test.py   # screens (needs Python Playwright and Chrome)
```
