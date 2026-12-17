# Gils Customs website

Self-hosted replacement for the Wix site at [gilscustoms.com](https://www.gilscustoms.com).

- **Pages:** Home, Services (`/service`), FAQ (`/faq`), Contact (`/contact-us`). The URLs match the old Wix site so existing links keep working.
- **Contact forms** on the home page and contact page. Each submission is **emailed to you** (with any photos attached and Reply-To set to the customer) and also **saved to `data/submissions.jsonl`**, so nothing is lost if email ever fails.
- Spam protection: hidden honeypot field, minimum fill time and a per-IP rate limit. No CAPTCHA.
- Plain HTML/CSS/JS in `public/`. No build step. A tiny Node server (`server.js`) serves the pages and handles the form.

## Project layout

```
public/            The website itself
  index.html       Home page
  service.html     Services
  faq.html         FAQ (categories + search)
  contact-us.html  Contact form (step 1: continues to pricing)
  pricing.html     Services & pricing, and the form that sends a request
  thanks.html      Shown after a form is sent without JavaScript
  404.html
  css/             style.css (colors are variables at the top), pricing.css, shop.css
  js/              main.js (menu, form sending, FAQ), pricing.js, shop.js
  img/             Logo, banner, photos
admin/             The shop editor (only served after logging in)
lib/shop.js        Shop pages, Request to buy, and the editor's API
lib/reviews.js     Reviews page, review submissions, and the editor's reviews API
lib/photos.js      Photo resizing shared by the shop and reviews
lib/admin-auth.js  Editor login and sessions
scripts/           set-admin-password.js
server.js          Serves the site and handles the contact form
data/              (created at runtime) form submissions, shop products, reviews and photos
test/              Automated tests (npm test)
Dockerfile, docker-compose.yml, Caddyfile   Self-hosting setup
```

## Run it locally

Needs Node.js 20 or newer.

```bash
npm install
cp .env.example .env    # optional for local testing
npm run dev             # http://localhost:3000
npm test
```

Without SMTP settings, form messages are saved to `data/submissions.jsonl` and printed in the console instead of emailed.

## Editing content

- **Text:** edit the HTML files in `public/` directly. The header and footer are repeated in each page, so a nav or footer change needs to be made in all seven HTML files.
- **Services and prices:** the pricing page is `public/pricing.html` (not in the menu; the contact forms lead to it). A price or service name appears in three places, so change all three together:
  1. the card in `public/pricing.html` (its `<div class="price">`),
  2. `TIERS` at the top of `public/js/pricing.js` (the hint under the dropdown, the "your request" banner and the checkbox),
  3. `SERVICES` near the top of `server.js` (what your emails say).

  Dropdown option names are in `public/index.html`, `public/contact-us.html` and `public/pricing.html`.
- **FAQ:** each question is a `<details class="faq-item">` block inside its category in `public/faq.html`. Copy one to add a question. The search picks it up automatically.
- **Photos:** drop new images in `public/img/` and update the `src` in the HTML. Use WebP and size them to about twice how wide they're shown, for example:

  ```bash
  ffmpeg -i photo.jpg -vf "scale=1200:-2" -c:v libwebp -quality 78 public/img/photo.webp
  ```
- **Colors:** change the variables at the top of `public/css/style.css` (`--accent` is the cyan glow color).
- **Stats on the home page** (5+ years, 25+ clients, 100+ lights): search for `class="stats"` in `public/index.html`.

## Setting up email (SMTP)

Your domain's email (`david@gilscustoms.com`) is on **Google Workspace**, so the easiest option is sending through Gmail with an app password:

1. Turn on 2-Step Verification for the Google account.
2. Go to <https://myaccount.google.com/apppasswords> and create an app password (name it "Website").
3. In `.env`:

   ```
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=david@gilscustoms.com
   SMTP_PASS=the-16-character-app-password
   MAIL_FROM=david@gilscustoms.com
   MAIL_TO=david@gilscustoms.com
   ```

Any other SMTP provider works too (Zoho, Brevo's free tier, Fastmail, etc.): just put their host/port/user/password in `.env`.

Set `AUTO_REPLY=true` to send customers a short "thanks, I got your message" email.

## Hosting

Pick one. All of them are far cheaper than Wix.

### Option A: Small VPS with Docker (about $4-6/month, recommended)

Any small Linux server works (Hetzner, DigitalOcean, Linode, Vultr, etc.). 1 vCPU / 1 GB RAM is plenty.

```bash
# On the server (Ubuntu/Debian):
curl -fsSL https://get.docker.com | sh
git clone https://github.com/gillygils/GilsCustoms.git
cd GilsCustoms
cp .env.example .env && nano .env      # fill in SITE_DOMAIN and SMTP settings
docker compose up -d --build
```

Caddy automatically gets a free HTTPS certificate once your domain points at the server (see "Moving the domain off Wix" below) and redirects `www.` to the bare domain.

To update after changing the site:

```bash
git pull && docker compose up -d --build
```

### Option B: A computer at home + Cloudflare Tunnel (free)

Works on a Raspberry Pi, old laptop or home server, with no port forwarding.

1. Move your domain's DNS to Cloudflare (free plan).
2. Run the site: either `npm ci --omit=dev && npm start` (use `pm2` or a systemd service to keep it running) or with Docker by uncommenting the `ports` section for `web` in `docker-compose.yml` and running only `docker compose up -d --build web`.
3. In Cloudflare Zero Trust, create a Tunnel and point `gilscustoms.com` at `http://localhost:3000`. Cloudflare handles HTTPS.

### Option B2: Proxmox LXC (no Docker)

Run Node directly in a Debian/Ubuntu container as a system service, then publish it with a Cloudflare Tunnel (Option B) or a port forward + reverse proxy.

```bash
apt update && apt install -y curl git ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs

useradd --system --home /opt/gilscustoms --shell /usr/sbin/nologin gilscustoms
git clone <repo-url> /opt/gilscustoms
cd /opt/gilscustoms
npm ci --omit=dev
cp .env.example .env && nano .env          # SMTP settings
mkdir -p data && chown -R gilscustoms:gilscustoms data
chown root:gilscustoms .env && chmod 640 .env

cp deploy/gilscustoms.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now gilscustoms
curl http://localhost:3000/healthz         # prints "ok"
```

Logs: `journalctl -u gilscustoms -f`. Update: `cd /opt/gilscustoms && git pull && npm ci --omit=dev && systemctl restart gilscustoms`, then purge the Cloudflare cache (see below).

Then set the shop editor password once with `npm run set-admin-password` (see "Shop and shop editor" below).

### Option C: Without Docker on any server

```bash
npm ci --omit=dev
PORT=3000 node server.js
```

Put it behind any reverse proxy (Caddy, nginx) for HTTPS. Form data and uploaded photos are stored in `./data` (or `DATA_DIR`).

## Moving the domain off Wix

Right now Wix runs your DNS (`ns14/ns15.wixdns.net`) and your email MX records point to Google Workspace. **Don't lose those MX records or your email will stop working.**

1. **Before cancelling Wix**, open Wix → Domains → your domain → Manage DNS records and screenshot/copy *everything*, especially the `MX` records and any `TXT` records (SPF `v=spf1 ...`, `google-site-verification`, DKIM `google._domainkey`).
2. If the domain was **bought through Wix**, transfer it to another registrar (Cloudflare Registrar, Porkbun, Namecheap). If it's registered elsewhere, just change its nameservers.
3. At the new DNS provider, re-create the MX and TXT records exactly as they were, then add:
   - `A` record `@` → your server's IP (Option A), or the Cloudflare Tunnel route (Option B)
   - `CNAME` record `www` → `gilscustoms.com`
4. If Google Workspace is billed **through Wix**, check that it stays active (or move billing to Google directly) before cancelling the Wix plan.
5. Once the new site loads at your domain, cancel the Wix premium plan.

## Offline page (when the server is down)

If the server loses power or internet, or the site crashes, a Cloudflare Worker shows a themed "Be right back" page with your email, Instagram and YouTube instead of Cloudflare's error page. The page lives at Cloudflare, so it works even when the server is completely off. It reloads itself once the site answers again. The free Workers plan (100,000 requests a day) is plenty.

Setup (once):

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Create Worker**. Name it `gilscustoms-offline` and click **Deploy**.
2. Click **Edit code**, delete what's there, paste the whole contents of `deploy/offline/worker.js`, and click **Deploy**.
3. In the Worker: **Settings → Domains & Routes → Add → Route**. Zone `gilscustoms.com`, route `gilscustoms.com/*`. Under **Failure mode** pick **Fail open** (if the daily limit were ever hit, visitors just go straight to the site). Add a second route `www.gilscustoms.com/*`.
4. Test it: on the server run `systemctl stop gilscustoms`, open the site (you should see the Be right back page), then `systemctl start gilscustoms`.

To change the page, edit `deploy/offline/offline.html`, run `node scripts/build-offline-worker.js`, and paste the new `deploy/offline/worker.js` into the Worker again. The site marks its own responses with an `X-GC-Origin` header, so its normal error messages (like "couldn't get shipping rates") still show; only "server unreachable" errors get the offline page.

## Backups

Everything worth backing up is in `data/` (form submissions, uploaded photos, products, reviews, orders, customer accounts and `settings.json`, which holds your PayPal and Shippo keys, so keep backups private). The site itself lives in git.

## Shop and shop editor

The public shop is at `/shop`, with a page per product at `/shop/<name>`. Once PayPal and Shippo are set up (below), items with a weight and box size get a **Buy now** checkout; everything else, and anyone who'd rather ask first, uses **Request to buy**, which emails you the item, quantity and the buyer's details (and saves a copy to `data/shop/requests.jsonl`).

Products are managed in the **shop editor at `/admin`**: add, edit, reorder and delete products; set the name, price, category, description, stock and status (Available, Sold out or Hidden); and upload photos (resized to WebP automatically, with location data stripped; the first photo is the cover). Products and photos are stored in `data/shop/`, so back that folder up with the rest of `data/`. Shop pages update on the live site within about a minute of saving.

### Product options

A product can have **options** (for example Board only / Board + controller / Fully built light / Fully built + controller). Add them under **Options** in the product editor: each has its own name, price and stock, and optionally its own weight and box size (leave those empty to use the product's shipping size). Customers pick an option on the item page; the shop grid shows "From $lowest". The cart, checkout, order emails, receipts and Request to buy all show which option was chosen, and stock goes down per option. An option at 0 stock shows as sold out while the others stay buyable.

### Online checkout (PayPal, Venmo, Shippo, sales tax)

How it works for the buyer: they enter their shipping address, the site gets live rates from Shippo and adds your sales tax for their state, they pick a shipping option and pay with PayPal, Venmo, Pay Later or a card in PayPal's window. When the payment goes through:

- the order shows in the editor's **Orders** tab (`/admin#orders`) and stock goes down,
- if **Buy the label automatically** is on, the label is bought from Shippo right away,
- you get an email with the order, ship-to address and the label PDF attached; the buyer gets a receipt with tracking.

Set it up in the editor's **Settings** tab (`/admin#settings`). Keys are pasted there, saved only on the server in `data/settings.json` (readable only by the site), and never shown again except the last 4 characters.

1. **PayPal:** you need a PayPal Business account. Go to developer.paypal.com, log in, **Apps & Credentials**, keep it on **Sandbox**, and create an app. Paste its Client ID and Secret, leave Mode on **Sandbox**, save, and click **Test PayPal**. **Test mode:** while Mode is Sandbox, Add to cart and checkout only show for you while you're logged in to the editor (with a "Test mode" note); customers keep seeing Request to buy. Do a test order on your own site and pay with the sandbox *personal* account (developer.paypal.com → Testing tools → Sandbox accounts). When it works, switch the toggle on developer.paypal.com to **Live**, create a live app, paste the live keys and set Mode to **Live**.
   Venmo shows automatically to US buyers on phones when your PayPal business account is eligible; nothing else to set up.
2. **Shippo:** sign up at goshippo.com (free plan, you pay per label at discounted USPS/UPS rates). **Settings → API** has a test key (`shippo_test_...`, fake labels) and a live key (`shippo_live_...`). Add a payment method in Shippo before using the live key. Fill in your ship-from address and click **Test Shippo**.
3. **Sales tax:** add each state you collect in and its rate, and whether shipping is taxed there. Orders to other states get no tax. Which states you must collect in (usually just your home state unless you sell a lot elsewhere) and the right rate are questions for your state's revenue department or an accountant. Note: one rate per state; it doesn't do city/county rates by address.
4. **Each product:** enter its packed weight (ounces) and box size (inches) in the product editor. Items without these keep "Request to buy" only. For more than one, the weight and height are multiplied by the quantity.

Refunds are done in PayPal (then set the order to Refunded). If a label purchase fails, the order says why and has a **Buy label** button to try again.

### Cart and customer accounts

Items with Buy now get **Add to cart** and **Buy now** buttons. The cart (`/cart`, the cart icon in the header) is kept in the buyer's browser until they check out; everything in it ships in one box (the largest box footprint with the heights stacked, weights added), with one Shippo quote, one payment and one label.

Customers can sign in at `/account` (the person icon) with just their email: the site emails a 6-digit code (valid 15 minutes, 5 tries; at most 3 codes per email per 15 minutes). There are no passwords to store or reset. Signed-in customers see every order placed with that email (guest orders included) with order number, items, totals, status and tracking, and their latest name, phone and address are filled in at checkout. Sessions last 30 days. Accounts are stored in `data/customers.json`. Sign-in needs email (SMTP) set up; without it the code is only printed in the server log.

### Reviews

The Reviews page (`/reviews`) shows published reviews with an average star rating. Customers can leave a review there (stars, vehicle, what you built, the review, up to 3 photos, and consent to show it). New reviews wait as **Waiting for approval**: you get an email, and nothing shows on the site until you publish it in the editor's **Reviews** tab (`/admin#reviews`), where you can also edit, hide or delete reviews and add ones customers sent you by text or DM. Tick **Show on the home page** on up to three to show them in a "What customers say" section on the home page (it only appears once at least one is ticked). The reviewer's email is kept for you and never shown. Reviews and their photos are stored in `data/reviews/`.


Shop items have their own reviews too: each item page has a **Reviews** section with the average rating and a **Write a review** form. They go through the same approval in the Reviews tab (the list shows which item each is for, and you can set or change the item). If the reviewer's email has a paid order for that item, the review gets a **Verified purchase** badge. Item reviews show only on their item page (not the main Reviews page), add star ratings to the shop cards, and give Google the item's rating.

Spell check: the review forms (and the contact forms) use the browser's own spell check, so typos get the usual red underline with suggested fixes. In the editor, **Check spelling & grammar** under a review's text lists possible typos and commonly mixed-up words (which/witch, there/their, your/you're, its/it's, then/than, "could of", "break lights", doubled words, a lowercase "i") with one-click fixes and a short reason; **Ignore** dismisses a grammar note if it's right as written; **Add to dictionary** teaches it words like part names or brands (saved in `data/dictionary.txt`). Common lighting and car words are already known.
### Quotes

The editor's **Quotes** tab (`/admin#quotes`) builds quotes in the same format as the PDF quotes you send customers. Each quote has the customer (or leave the name empty to write it in), project title and description, lead time, date and valid-until, and line items in sections (Design & Build, Parts, Plating, Shipping, ...). Each section is either **paid at signing** or **paid before parts are ordered**; the payment schedule, totals and grand total work themselves out, and outbound shipping can show as TBD.

- **Discounts**: "+ Add discount" in any section adds a discount line with your own label and note, as a **$ amount off**, a **% of that section** (100% of Design & Build waives the build fee), or a **% of the whole quote**. They show in green as negative lines, the totals and payment schedule follow, and the PDF's Grand Total box says how much the customer saves.
- **From the contact form**: every contact form request starts a quote automatically, as a **New request** (counted on the Quotes tab). It's filled in with the customer's name, email and phone, "year vehicle: service" as the title, their message as the description, the service's build fee in Design & Build, and the rest of the request (how they heard about you, date, photo count) in Private notes. Their photos show at the top of the quote. The inquiry email links to it. Set it to Draft once you start working on it.
- **PDF** makes the 2-page quote: items, payment schedule and grand total on page 1, terms and signature lines on page 2.
- **Email to customer** sends the PDF with a short note (you get a copy) and marks it Sent. Set Accepted or Declined yourself.
- **Duplicate** makes a revision with the next letter (GC-2026-1204-**B**).
- **Terms** start from the default terms (`lib/quote-terms.js`), and each quote keeps its own copy, so editing one never changes a quote you already sent. Amounts like the parts total and the PayPal fee example are filled in automatically.

Quotes are saved in `data/quotes.json`.

### Build gallery

The editor's **Builds** tab is for write-ups of finished builds: title, vehicle, what you built, date, a short summary, the story, an optional YouTube link and up to 24 photos. **Drafts** are only visible to you (while logged in, the "Preview draft" link shows the page); **Published** builds appear at `/builds` and get their own page at `/builds/<name>`, which is added to the sitemap. A published build keeps its address even if you rename it. Each photo has an optional **Credit** box (for photos customers send in): it shows as "Photo: …" under that photo on the build page, and an @handle like `@jordan_gti` links to their Instagram. Put it in the site menu from the **Pages** tab when you're ready. Builds are stored in `data/builds/`.

### Pages: menu, hidden and password pages

The editor's **Pages** tab lists every page (Home, Services, Pricing, FAQ, Shop, Reviews, Builds, Contact, Privacy). For each one:

- **In menu**: whether it's in the header menu (and the footer's page list). Contact and Privacy are always in the footer unless hidden.
- **Who can open it**: **Everyone**; **Hidden** (visitors get "page not found", it leaves the menu and the sitemap); or **Password** (visitors see a password screen; the right password lets that browser in for 30 days, and setting a new password ends every earlier pass). Shop also covers every item page, and Builds every build page. The home page is always open.

You always see every page while logged in to the editor. Hidden and password pages are never cached by Cloudflare. Pricing is where the contact forms send people to pick a service, so keep it open.

Cloudflare keeps copies of public pages for up to an hour, so a change shows for everyone after that, or right away if you purge the cache. To have saving do that for you, add a Cloudflare API token (permission Zone → Cache Purge → Purge, for gilscustoms.com) and your Zone ID in the same tab. Settings are stored in `data/pages.json`.

### Setting up the editor login

The editor stays locked until you set a password. On the server:

```bash
cd /opt/gilscustoms
npm run set-admin-password      # asks for the password twice, hidden
systemctl restart gilscustoms
```

Only a scrypt hash of the password is saved (as `ADMIN_PASSWORD_HASH` in `.env`). Run the command again any time to change it; that also logs out every session. Logins are limited to 5 wrong attempts per 15 minutes, sessions last 12 hours, and the editor's pages and API are never cached or indexed.

### Recommended: Cloudflare Access in front of the editor

This adds a second lock: Cloudflare emails you a one-time code before anyone can even see the login page. It's free.

1. Cloudflare **Zero Trust → Access → Applications → Add an application → Self-hosted**.
2. **Name:** Gils Customs shop editor. **Session duration:** 24 hours.
3. Add two destinations on `gilscustoms.com`: path `admin` and path `api/admin`.
4. Add a policy: **Action** Allow, **Include → Emails** `david@gilscustoms.com`.
5. Leave the login method as **One-time PIN** and save.

Visit `https://gilscustoms.com/admin`: Cloudflare asks for your email and sends a code, then the site's own password login appears.

## Search engines (Google Search Console)

- `https://gilscustoms.com/sitemap.xml` lists every public page and each visible shop item with when it last changed. New or edited products show up in it automatically.
- `https://gilscustoms.com/robots.txt` points search engines to the sitemap and keeps the editor, API, cart and account pages out.
- Each public page has a canonical link (its one official address), so `www.`, tracking codes and the like don't count as duplicates. Set `SITE_URL` in `.env` only if the site moves to a different domain.

- The home page tells Google who you are (name, logo, email, Instagram and YouTube), every public page has link-preview tags (the picture and title shown when a link is shared; item and build pages use their own first photo), and shop item and build pages have breadcrumbs (Home › Shop › Item).

In Google Search Console: add `gilscustoms.com` as a **Domain** property (verify it with the DNS record Google gives you; Cloudflare can add it for you), then **Sitemaps → Add a new sitemap → `sitemap.xml` → Submit**. To speed up a page, paste its address into **URL inspection** and click **Request indexing**.

## Spam protection (Cloudflare Turnstile)

The contact forms use a hidden honeypot field, a minimum fill time, a per-visitor rate limit and Cloudflare Turnstile.

The Turnstile widget (site key `0x4AAAAAAFtIJ4PiRVSJ107w`, hostnames `gilscustoms.com` and `www.gilscustoms.com`) is built into the code. To switch the check on, add the widget's **secret key** to `.env`:

1. Cloudflare dashboard → **Turnstile** → the Gils Customs widget → **Settings** → copy the **Secret Key**.
2. `nano /opt/gilscustoms/.env` and add `TURNSTILE_SECRET_KEY=` followed by the key (no spaces, no quotes). Never commit or share it.
3. `systemctl restart gilscustoms`, then **Purge Everything** in Cloudflare so cached pages pick up the check box.

Most visitors never see a puzzle; Turnstile shows a small "Verifying… ✓ Success!" box above the Send button. Every submission is checked with Cloudflare on the server, which must confirm the pass is valid, unused, issued for the `contact` action and earned on one of the allowed hostnames. Anything else (including bots posting straight to `/api/contact`, or Cloudflare being unreachable) is rejected with a 403 and never emailed or saved. Rejections show up in `journalctl -u gilscustoms` as "failed the spam check" with the reason. The Turnstile script only loads when a visitor scrolls near a form, so it doesn't slow down the page.

## Speed and caching

The server already sends the right caching headers:

- **CSS and JS** links get an automatic version tag (`?v=...`) when the server starts, so browsers and Cloudflare keep them for a year and still pick up changes after every deploy.
- **Fonts** are self-hosted in `public/fonts/` and cached for a year; **images** for 30 days.
- **Pages** tell Cloudflare it may keep them for an hour (`s-maxage=3600`); browsers re-check them every visit.

When the site runs behind Cloudflare, add one **Cache Rule** so Cloudflare serves pages from its edge instead of going through the tunnel to your server on every visit (this fixes "Reduce initial server response time" and "Document request latency" in Cloudflare's speed test):

1. Cloudflare dashboard → your domain → **Caching → Cache Rules → Create rule**.
2. **Custom filter expression:** Hostname *equals* `gilscustoms.com` **and** URI Path *does not start with* `/api/`.
3. **Cache eligibility:** Eligible for cache. **Edge TTL:** Use cache-control header if present.
4. Deploy.

Because pages are cached at Cloudflare for up to an hour, after updating the site go to **Caching → Configuration → Purge Everything** so visitors see the change right away.

Leave **Rocket Loader** off: it rewrites how scripts load and can break the intro animation and contact forms.

## Credits

- Logo, banner and workshop photos: Gils Customs (frames from the [@GilsCustoms](https://www.youtube.com/@GilsCustoms) YouTube channel).
- Car photos (`hero-car.webp`, `headlights-glow.webp`, `headlight-closeup.webp`, `truck-taillight.webp`): the free stock images already used on the previous Wix site. Replace them with photos of your own builds whenever you have them.
- Reference photos on the pricing page (via Flickr): [MK4 GTI](https://www.flickr.com/photos/76929828@N00/6870475248) by The Pug Father, [projector headlight](https://www.flickr.com/photos/22473198@N00/6615640465) by HighTechDad, [halo headlights](https://www.flickr.com/photos/10426830@N08/52483021233) by Tydence and [LED tail light](https://www.flickr.com/photos/9743187@N05/5607730445) by raniel diaz (all CC BY 2.0); [fog lights](https://www.flickr.com/photos/24802751@N06/8850114634) by jtjdt (CC BY-SA 2.0). The MK4 "after" photo, tail light board and PCB photos are Gils Customs'.
- Fonts: [Inter](https://fonts.google.com/specimen/Inter) and [Sora](https://fonts.google.com/specimen/Sora), both under the SIL Open Font License.
