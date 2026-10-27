# 🚀 Internal Staff Deployment Guide: Render, Fly.io & Vercel

This loyalty dashboard is built **strictly for internal staff**. No customers or public visitors will have access.

Because the dashboard uses a local **SQLite database (`customer_loyalty.db`)** that you can open and query in **DB Browser for SQLite**, choosing the right hosting platform is essential.

---

## 📊 Platform Comparison: Render vs. Fly.io vs. Vercel

| Platform | Local SQLite Database Support | Setup Difficulty | Best For | Persistent Disk Cost |
|:---|:---:|:---:|:---|:---:|
| **Render.com** ⭐ *(Recommended)* | ✅ **Native (Persistent Disks)** | Very Easy (Web UI or `render.yaml`) | Teams wanting a clean web dashboard with zero maintenance | ~$7/month (Starter + Disk) |
| **Fly.io** ⭐ *(Recommended)* | ✅ **Native (NVMe Volumes)** | Easy (CLI: `fly launch` / `fly deploy`) | High performance, lightweight Docker containers with SQLite | Free tier / ~$3-$5/mo |
| **Vercel** | ⚠️ **Ephemeral / Read-Only** | Very Easy (Git push) | Serverless frontend; **not recommended for local SQLite files** without external DB | Free / $20/mo |

> [!IMPORTANT]
> **Why Render & Fly.io are Recommended over Vercel for SQLite:**
> - **Render & Fly.io** run persistent long-running containers with mounted physical disks (`/data/customer_loyalty.db`). All orders, cycles, and reward claims remain permanently saved, even when the server restarts or deploys new code.
> - **Vercel** uses stateless serverless functions with a read-only filesystem. Any writes to a local SQLite file in `/tmp` are wiped as soon as the function spins down. (If you must use Vercel, you would connect to a remote cloud DB like Turso/PostgreSQL).

---

## 🔒 1. Protecting the Dashboard for Internal Staff Only

The server includes built-in staff authentication. If you set the `STAFF_PASSWORD` environment variable on your host, anyone who visits the dashboard is immediately prompted for credentials by their browser:

- **Username:** `staff` or `admin` (any username)
- **Password:** The secret password you set in `STAFF_PASSWORD`

If `STAFF_PASSWORD` is not set (e.g., during local development), the dashboard remains open for convenience.

---

## 🛠️ Option 1: Deploy to Render.com (Recommended)

Render provides an automated Blueprint file (`render.yaml`) already included in this repository.

### Step 1: Push Code to GitHub
Ensure this repository is pushed to your GitHub or GitLab account:
```bash
git add .
git commit -m "Add deployment configs"
git push origin main
```

### Step 2: Create Service on Render
1. Go to [dashboard.render.com](https://dashboard.render.com/) and click **New +** → **Blueprint**.
2. Select your repository.
3. Render will automatically detect [`render.yaml`](file:///c:/Users/Venkat%20Pullela/Documents/Kalyan%20Folder/customer-dashboard/render.yaml) and configure:
   - Node.js runtime (`server.js`)
   - Persistent Disk (`1 GB` mounted at `/data`)
   - Environment variable `DB_PATH=/data/customer_loyalty.db`

### Step 3: Set Environment Variables in Render Dashboard
Under the **Environment** tab of your service, add:
- `STAFF_PASSWORD` = `YourStrongSecretPassword!`
- `SHOPIFY_STORE_URL` = `your-store.myshopify.com`
- `SHOPIFY_ACCESS_TOKEN` = `shpat_xxxxxxxxxxxxxxxxxxxx`

Click **Deploy**. Your dashboard will be live at `https://your-service.onrender.com`!

---

## 🛠️ Option 2: Deploy to Fly.io (High Performance)

Fly.io runs the included [`Dockerfile`](file:///c:/Users/Venkat%20Pullela/Documents/Kalyan%20Folder/customer-dashboard/Dockerfile) and attaches a fast persistent NVMe disk using [`fly.toml`](file:///c:/Users/Venkat%20Pullela/Documents/Kalyan%20Folder/customer-dashboard/fly.toml).

### Step 1: Install Flyctl
On Windows PowerShell:
```powershell
iwr https://fly.io/install.ps1 -useb | iex
```

### Step 2: Log in and Launch
In your project directory:
```bash
fly auth login
fly launch --no-deploy
```

### Step 3: Create Persistent Disk Volume
Create a 1 GB storage volume for your SQLite database:
```bash
fly volumes create loyalty_data --size 1 --region iad
```

### Step 4: Set Staff Password and Shopify Secrets
```bash
fly secrets set STAFF_PASSWORD="YourStrongSecretPassword!"
fly secrets set SHOPIFY_STORE_URL="your-store.myshopify.com"
fly secrets set SHOPIFY_ACCESS_TOKEN="shpat_xxxxxxxxxxxxxxxxxxxx"
```

### Step 5: Deploy
```bash
fly deploy
```
Your dashboard will be live at `https://shopify-customer-loyalty.fly.dev`!

---

## 🛠️ Option 3: Deploy to Vercel

If your company strictly mandates Vercel:

### Step 1: Install Vercel CLI & Deploy
```bash
npm install -g vercel
vercel
```
Or import your GitHub repo directly inside the [Vercel Dashboard](https://vercel.com/dashboard). Vercel will detect [`vercel.json`](file:///c:/Users/Venkat%20Pullela/Documents/Kalyan%20Folder/customer-dashboard/vercel.json) and [`api/index.js`](file:///c:/Users/Venkat%20Pullela/Documents/Kalyan%20Folder/customer-dashboard/api/index.js).

### Step 2: Set Environment Variables in Vercel
In Vercel Project Settings → **Environment Variables**:
- `STAFF_PASSWORD` = `YourStrongSecretPassword!`
- `SHOPIFY_STORE_URL` = `your-store.myshopify.com`
- `SHOPIFY_ACCESS_TOKEN` = `shpat_xxxxxxxxxxxxxxxxxxxx`

> [!WARNING]
> Because Vercel serverless functions restart frequently, local SQLite writes will reset unless you pair Vercel with a cloud database or use Render/Fly.io.

---

## 🛍️ How Staff Access the Dashboard from Shopify

Since this is for internal staff only, you have two simple ways for staff to open it:

### Method A: Direct Staff Bookmarks / Private Subdomain (Easiest)
Give staff the direct URL (or set up a custom domain like `staff-loyalty.yourbrand.com` pointing to Render/Fly.io). When staff visit, their browser prompts for the `STAFF_PASSWORD`, and they have full access.

### Method B: Embed Directly Inside Shopify Admin (Native Experience)
Store staff can access the dashboard without ever leaving the Shopify Admin panel:
1. In your **Shopify Admin**, go to **Settings** → **Apps and sales channels** → **Develop apps**.
2. Click **Create an app** (name it "Staff Loyalty Tracker").
3. Under **Configuration**, set:
   - **App URL:** `https://your-service.onrender.com` (or your Fly.io URL)
4. Under **Admin API Integration**, grant:
   - `read_customers`
   - `read_orders`
5. Click **Install app**.
6. Now, in the left navigation sidebar of your **Shopify Admin**, under **Apps**, staff can click **Staff Loyalty Tracker** to open the dashboard directly within Shopify!
