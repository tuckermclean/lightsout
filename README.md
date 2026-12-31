# Lights out

A nightly house check that takes turns. One person is the checker each night: they look at every spot, hand out the messy ones, and do the final check. Each spot is a lit window whose blind comes down when it's done.

It runs on Cloudflare: a Worker serves the app, one Durable Object keeps the household's list and updates every phone live, and Cloudflare Access handles the Google login.

**No family details belong in this repo.** Names, emails and the list live only in your Cloudflare account.

## Set it up

The app refuses everyone until step 4 is finished, so it is safe to deploy first.

### 1. Let GitHub deploy to Cloudflare

1. In Cloudflare, open **Workers & Pages** once. If it asks you to pick a `workers.dev` name, do that now. Your **Account ID** is shown there too.
2. Create an API token from the **Edit Cloudflare Workers** template, limited to your account.
3. In this repo, go to **Settings > Secrets and variables > Actions** and add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
4. Go to **Actions**, open the latest run and choose **Re-run all jobs**. Every push to `main` deploys by itself from now on.

Open `https://lightsout.<your-name>.workers.dev`. It should say **Almost there**.

### 2. Make a Google login

You need your Cloudflare team name first: **Zero Trust > Settings > Team name and domain**. If you've never opened Zero Trust, it walks you through picking a name and a plan. Choose Free.

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project, then go to **APIs & Services > Credentials > Configure consent screen**.
2. Fill in the app name and emails. Set the audience to **External**.
3. Create an OAuth client of type **Web application**:
   - Authorized JavaScript origin: `https://<team-name>.cloudflareaccess.com`
   - Authorized redirect URI: `https://<team-name>.cloudflareaccess.com/cdn-cgi/access/callback`
4. While the Google app is in **Testing**, only people listed as test users can sign in. Add everyone in the family under **Audience > Test users**.
5. In Cloudflare, go to **Zero Trust > Integrations > Identity providers > Add new identity provider > Google**. Paste the client ID and secret. Under **Optional configurations**, add `picture` to **OIDC Claims** so the app can show everyone's Google photo. Save, then press **Test**: `picture` should show up in the result.

### 3. Put the login in front of the app

**Don't use the Worker's own Access tab ("Protect this Worker behind Access").** That kind [doesn't support WebSockets](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), which this app needs for live updates: it would load and then never connect. Protect the address instead:

1. Go to **Zero Trust > Access controls > Applications > Create new application > Self-hosted and private**.
2. Choose **Add public hostname** and enter the app's full address, `lightsout.<your-name>.workers.dev`. If the domain isn't in the dropdown, choose **Switch to custom input**. Leave the path empty.
3. Add a policy with the action **Allow** that includes **Emails**, and list only your family's addresses.
4. Set:
   - **Login methods:** Google. Add **One-time PIN** if a kid's Google account can't sign in, and they'll get a code by email instead.
   - **Session duration:** one month, so nobody has to sign in every night.
5. Save, then edit the application and copy the **Application Audience (AUD) Tag** from **Additional settings** for step 4.

### 4. Tell the app about the login

In the Worker's **Settings > Variables and Secrets**, add these as plain text and deploy:

| Name | Value |
| --- | --- |
| `TEAM_DOMAIN` | `https://<team-name>.cloudflareaccess.com` |
| `POLICY_AUD` | the AUD tag from step 3 |

Reload the app, sign in and set up your house. Later deploys keep these values.

### 5. On each phone

1. Open the address, sign in, and tap which one you are.
2. Add it to the home screen. **iPhone:** in Safari, Share > Add to Home Screen. **Android:** in Chrome, menu > Add to Home screen.
3. Open it from the new icon, scroll to **This phone**, and turn on reminders. iPhones only allow notifications from the home screen version.

On a shared tablet, sign in once and tap a name at the top to switch who's using it.

## What gets sent as a notification

- **Nightly, at the time you set:** the checker. If the checker has no phone signed up, everyone hears whose night it is.
- **When the look-round is finished:** each person with jobs, in one message.
- **When a job comes back**, and to the checker **when everything is ready for the final check**.

## Who can change what

- **Everyone:** do jobs, be the checker, turn out the lights, change their own name.
- **Grown-ups only:** edit people and spots, change tonight's checker or who's home, call a night off, and disconnect a login.
- It goes by the Google login, and the server enforces it. While a grown-up's phone is lent to a kid (their name is picked at the top), those buttons go away.
- The first time someone signs in they pick who they are. A name that's taken can't be picked, and a kid can't switch by themselves. If someone picked wrong, a grown-up can disconnect that login under **Edit people and spots**.

**Photos** are copied from Google when someone signs in, and kept in your Cloudflare account. If they don't appear after you add the `picture` claim, open `/cdn-cgi/access/logout` on the app's address and sign in again.

## The scoreboard

- **Points:** 2 for a finished job, 1 more if it passes first try, 3 for the checker when the lights go out.
- **The couch** goes to whoever left the biggest share of their jobs and checker nights undone. Someone needs three chances before it can pick them, and nobody gets it if nothing was left undone.
- **What doesn't count:** the night you set up, nights nobody did anything, and nights marked off. You can mark tonight off on the main screen, or a past night in the receipts.
- **The receipts** are the log that every number comes from: who, what, when, and whose phone it was tapped on. It's kept in your Cloudflare account for about 13 months, and the page shows the last 90 nights.

## If something's off

| You see | Try |
| --- | --- |
| **Almost there** | `TEAM_DOMAIN` or `POLICY_AUD` is missing (step 4). |
| It loads, then says **No connection** | The Worker's own Access tab is on. Turn it off and use step 3. |
| **Not signed in** | Access isn't on for this address (step 3), or one of the two values doesn't match. |
| Google says the app is blocked or in testing | Add that person as a test user (step 2). |
| A supervised kid's account is refused | Allow third-party apps in Family Link, or use the one-time PIN. |
| The deploy job fails at the first step | The two GitHub secrets are missing (step 1). |

## Working on it

Needs Node 22 or newer.

```sh
npm ci
npm test       # runs the real Worker in Cloudflare's local runtime, takes up to 90 seconds
npm run dev    # http://dad.localhost:8787, http://mom.localhost:8787: pretend logins, this computer only
```

- `public/house.js`: the rules (whose turn, what's left), shared by the page and the Worker
- `public/report.js`: the points, the couch and the teasing
- `public/app.js`: the page
- `src/access.js`: the login check
- `src/house-object.js`: storage, live updates, reminders
