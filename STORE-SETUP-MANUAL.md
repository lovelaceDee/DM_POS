# Store Setup Manual

How to set up a new business on your POS, give them their logins, and look after them afterwards.
Written for you, the person who sells and installs the system. Every command was tested.

**On a store machine** (the Docker install in `DEPLOY-GUIDE.md`), put `docker compose exec app` in front of every `npm run ...` command in this manual, for example `docker compose exec app npm run list-stores`.

All commands are typed in Terminal, inside the `pos-core` folder:

```
cd ~/Documents/pos-core
```

Postgres must be running (the same way you start it before `npm test` or `npm start`).

---

## 1. What you need from the customer first

Ask for these before you start. Write them down.

| Item | Why | If they don't have it |
|---|---|---|
| Registered business name | Shown on receipts. Must be unique on your system. | Use the name they trade under. |
| Address | Printed on receipts. | Required. |
| TIN (e.g. `123-456-789-000`) | Required for BIR mode. | Fine for Basic mode (leave it out). |
| VAT-registered? yes/no | Decides if VAT is computed. | Treat as **no**. |
| BIR-registered and ready to issue official invoices? | Decides the mode (see section 2). | Treat as **Basic**. |
| Owner's name | The first login. | Required. |
| A PIN the owner chooses (4 to 8 digits) | Their password. | Required. |

If they are BIR-registered, also ask for the terminal's **machine ID, serial number and permit number** (from their BIR permit to use). You can type these into the Settings screen later.

---

## 2. Choose the mode: Basic or BIR

| | **Basic** | **BIR** |
|---|---|---|
| For | Stores not yet registered with the BIR | Stores that must issue BIR-compliant invoices |
| VAT | Never computed | Computed if the store is VAT-registered |
| TIN needed | No | **Yes** |
| Paper says | "SALES SLIP" and "THIS IS NOT AN OFFICIAL INVOICE" | "SALES INVOICE" |

Rules to remember:
- The owner can switch modes later from **Settings**. Going to BIR needs a valid TIN.
- **Do not let a store give out Basic slips and BIR invoices from the same terminal.** Invoice numbers must run in one unbroken series. If a Basic store later registers with the BIR, treat it as a new setup (talk to their accountant about the series first).
- Everything the system prints is still marked **DRAFT** until an accountant or the BIR has confirmed the invoice wording, numbering and permit details. **Do not sell it as BIR-compliant until that is done.**

---

## 3. Create the store (one command)

### Basic-mode store

```
npm run new-store -- --name "Aling Nena Store" --address "Poblacion, Davao City" --mode basic --owner "Nena" --pin 4821
```

### BIR-mode store, VAT-registered

```
npm run new-store -- --name "Mercado Grocery Inc." --tin 123-456-789-000 --vat --address "J.P. Laurel Ave, Davao City" --mode bir --owner "Maria" --pin 7391
```

### All the options

| Option | Meaning |
|---|---|
| `--name` | Registered business name (required, must be unique) |
| `--address` | Address (required) |
| `--mode` | `basic` or `bir` (required) |
| `--owner` | Owner's name (required) |
| `--pin` | Owner's starting PIN, 4 to 8 digits (required). Not `1111`, `1234`, `4321` or similar. |
| `--tin` | TIN. Required for `bir`. |
| `--vat` | Add this if the store is VAT-registered (only has an effect in BIR mode) |
| `--trade` | Trade name, if different from the registered name |
| `--branch` | Branch name (default `Main`) |
| `--terminal` | Terminal name (default `Counter 1`) |
| `--machine-id`, `--serial`, `--permit` | BIR permit details for the terminal |
| `--dry-run` | Check the details without creating anything |

**Tip:** run it with `--dry-run` first if you are unsure. Put names with spaces in quotes.

### What you get back

```
Store created: Aling Nena Store

  Store ID : 62faabd1-d149-45dc-8d1d-1e67a8abed93
  Login    : http://localhost:3000/login?tenantId=62faabd1-...
  Owner    : Nena
```

The **Login link** is what you give the customer. It already contains their store ID, so they never type it.

If something is wrong, it says `Not created:` and tells you why. Nothing is half-made. Fix the problem and run it again.

### See all your stores any time

```
npm run list-stores
```

Shows each store's name, mode, ID, login link, owner, staff count, product count and sales count.

---

## 4. Hand over to the owner: "First day for the owner"

Give the owner their login link and tell them their starting PIN. Then walk through this with them (about 30 minutes). Each step is a screen in the POS.

1. **Log in.** Open the link, tap their name, enter the PIN.
2. **Change the PIN.** Go to **Staff**, find your own row, tap **Reset PIN**. Pick something only they know.
3. **Check Settings.** Go to **Settings**. Confirm the business name, address, TIN, VAT, and mode. For BIR stores, enter the machine ID, serial number and permit number.
4. **Add staff.** Go to **Staff** and add each manager and cashier with their own PIN. Everyone gets their own login so the records show who sold what.
   - Managers can add and manage cashiers. Only owners manage managers and other owners.
   - Someone who leaves: tap **Deactivate**. They are logged out immediately.
5. **Load products.** Go to **Products** → **Import**. They fill in a spreadsheet (use the template link on that page), save it as **CSV UTF-8**, and upload it. The system checks everything first and only saves if there are no errors.
   - Columns: `name`, `price` (required); `barcode`, `sku`, `unit`, `vat`, `stock`, `weighed`, `reorder` (optional).
   - Items sold by weight (meat, rice by the kilo): `weighed` = `yes`, `unit` = `kg`.
   - `reorder` is the stock level at which they want a warning.
   - Barcodes: format that column as **Text** in Excel or long numbers get ruined.
6. **Make a test sale.** On the cashier screen, scan or tap an item, take cash, finish. Check the receipt looks right.
7. **Test a refund.** Go to **Refunds**, find that sale, refund it. Check stock went back.
8. **Test closing the day.** Go to **Close day**, count the (pretend) cash, close. Check the printout.
9. **Warn them about test sales.** Sales and refunds can never be edited or deleted (that is by design, for honest records). Test sales will appear in their reports and invoice numbers will already have been used. Keep testing to a few sales. If a store tests heavily before opening, create a fresh store for the real start.

---

## 5. Everyday use (give the owner this page)

**Cashier**
- Log in with your own PIN. Scan or tap items. Weighed items ask for the weight.
- Take payment. Cash needs the amount given; the system shows the change.
- Senior/PWD discounts: choose the discount and enter the customer's name and ID number.
- Cashiers cannot give refunds or see reports.

**Manager / owner**
- **Mistaken sale or returned goods**: use **Refunds**. Find the sale by its invoice number, tick the items and quantities, and choose whether they go back on the shelf. A refund never changes the original sale; it adds a record.
- **Low stock**: a banner on the cashier screen shows what to re-order.
- **Receive stock**: Products → Receive.
- **Reports**: pick Today, This week, or any dates. Download as CSV for the accountant.
- **Close day**: at closing time, count the drawer, enter the cash and what stays in the drawer for tomorrow. If it's over or short, write a note.

---

## 6. When things go wrong

| Problem | Fix |
|---|---|
| **"Owner forgot their PIN"** | `npm run set-owner-pin -- "Aling Nena Store" "Nena" 5927` (store name or ID, person's name, new PIN). Tell them to change it in Staff. |
| **A cashier forgot their PIN** | The owner or a manager: Staff → Reset PIN. |
| **Someone is locked out** (5 wrong PINs) | Wait 5 minutes, or reset their PIN in Staff (that clears the lock at once). |
| **Don't remember a store's ID or link** | `npm run list-stores` |
| **Wrong mode** | Owner: Settings → mode. Or `npx tsx scripts/set-mode.ts "<store name>" basic` (or `bir`). Read section 2 first. |
| **Store isn't VAT-registered after all** | Owner: Settings → untick VAT. Past sales are not rewritten. |
| **"Store ID not recognised"** on the login page | The link is wrong or the store doesn't exist here. Use the link from `list-stores`. |
| **Wrong price on a product** | Products → Edit. Old sales keep the old price (by design). |
| **Mistaken sale** | Refund it from the Refunds screen. |
| **A store was created with a typo** | Settings fixes name, address, TIN. For anything else, tell me. |

---

## 7. Command cheat sheet

```
npm run new-store -- --name "..." --address "..." --mode basic|bir --owner "..." --pin 0000   # create a store
npm run new-store -- ... --dry-run                                                           # check only
npm run list-stores                                                                          # all stores, IDs, links
npm run set-owner-pin -- "<store name or ID>" "<person>" <new PIN>                           # reset one PIN
npx tsx scripts/set-mode.ts "<store name>" basic|bir                                         # switch mode
npm start                                                                                    # run the POS
npm run migrate                                                                             # bring the database up to date (runs by itself on a store machine)
npm test                                                                                     # run the checks (expect all to pass)
```

---

## 8. What is NOT ready yet (be honest with customers)

- **One terminal per store.** The system always uses a store's first terminal. Multi-terminal stores (several tills) are not supported yet.
- **No automatic sign-up or billing.** You create stores by hand with the command above and track payments yourself.
- **Machine and backups are your job.** Real customers need the system on a proper store machine with nightly backups and an offsite copy. Follow `DEPLOY-GUIDE.md`. Do **not** run a customer's real business from a laptop with no backup. (The install steps in that guide are written but not yet tried on a real machine.)
- **No receipt printer support yet.** The receipt page prints through the browser. Thermal 58/80 mm layout and cash-drawer support are still to do.
- **Not BIR-certified.** BIR invoice fields, refund/credit-memo wording, X/Z readings, POS accreditation and e-invoicing rules all need your accountant or the BIR to confirm. Everything is marked DRAFT until then.
- **No screen for voiding a sale yet.** Use Refunds for mistakes and returns.
- **No offline mode.** If the internet or server is down, the store cannot sell.
- **Staff PINs only.** There is no password reset by email. Resets go through the Staff screen or `set-owner-pin`.

---

## 9. Checklist for each new store

- [ ] Business name, address, TIN, VAT, mode confirmed with the customer
- [ ] `new-store` run, Store ID and login link saved
- [ ] Owner logged in and changed their PIN
- [ ] Settings checked (BIR permit numbers entered if BIR)
- [ ] All staff added with their own PINs
- [ ] Products imported and spot-checked against the shelf
- [ ] Low-stock levels set for fast-moving items
- [ ] Test sale, refund and day close done (and understood by the owner)
- [ ] Owner knows who to call, and how to close the day
- [ ] (BIR stores) accountant has seen a sample invoice
