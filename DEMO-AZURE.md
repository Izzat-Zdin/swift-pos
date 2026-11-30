# Skrip rakaman: Azure DevOps (buat sendiri)

Org: **https://dev.azure.com/swiftpos-utem** · Folder code: `C:\Users\Izzat\swift-pos`

**Sebelum rakam (jangan rakam bahagian ni):** agent dah didaftar dan `run.cmd` sedang jalan
(Agent pools → Default → Agents: SWIFTPOS-STORE-SERVER **Online**).

---

## RAKAMAN A: Setup (lebih kurang 5 minit)

### A1. Buat project
1. Buka https://dev.azure.com/swiftpos-utem
2. Project name: `SWIFT-POS` · Visibility: **Private** · tekan **Create project**
   (Kalau nama ditolak sebab project lama masih dalam recycle bin, guna `SWIFT-POS-Demo` dan bagitahu Claude.)

### A2. Masukkan code ke Azure Repos
1. Klik **Repos**. Tunjuk "SWIFT-POS is empty".
2. Buka PowerShell, taip satu demi satu:
   ```
   cd C:\Users\Izzat\swift-pos
   git remote add origin https://swiftpos-utem@dev.azure.com/swiftpos-utem/SWIFT-POS/_git/SWIFT-POS
   git push -u origin --all
   ```
3. Refresh halaman Repos. Semua fail muncul.

### A3. Environments
**Pipelines → Environments → Create environment** (Resource: **None**):

| Name | Description |
|---|---|
| `SWIFT-POS-Staging` | Test copy for UAT (port 4001). Sample data first, then masked migrated data. No approval needed. |
| `SWIFT-POS-Pilot` | Pilot store: Mid Valley Megamall (port 4002). Live data. Needs UAT sign-off by Operations, Finance and Legal. |
| `SWIFT-POS-Production` | All stores (port 4000). Live data. Release lead approves the phased rollout after the pilot store review, and approves any rollback. |

Untuk **Pilot** dan **Production**: buka environment → **Approvals and checks** → **Approvals**
- Approvers: cari `b032510627@student.utem.edu.my`
- Advanced: pastikan **Allow approvers to approve their own runs** bertanda
- Instructions:
  - Pilot: `UAT sign-off before the PILOT STORE release: Operations, Finance and Legal confirm that staging passed test cases T01-T03 and that the data migration totals were verified (report Sections 3.4 and 3.6).`
  - Production: `Release lead approval: roll out to ALL STORES only after the pilot store review passed (Section 3.7). The same approval is needed to roll production back (Sections 3.9 and 4.2).`

### A4. Pipelines
1. **Pipelines → New pipeline → Azure Repos Git → SWIFT-POS**. Dia baca `azure-pipelines.yml` sendiri.
   Scroll sikit tunjuk YAML (stage ikut Figure 3.1) → anak panah sebelah **Run** → **Save**.
   **⋮ → Rename/move** → `SWIFT-POS Release`
2. **New pipeline → Azure Repos Git → SWIFT-POS → Existing Azure Pipelines YAML file**
   → Path: `/azure-pipelines-rollback.yml` → Continue → **Save** → rename `SWIFT-POS Rollback`

Stop rakaman A.

---

## (Claude buat raptai sekali tanpa rakam, lepas tu reset)

---

## RAKAMAN B: Demo deployment (lebih kurang 8 minit)

Sediakan 2 tab: Azure DevOps dan POS `http://localhost:4000` (lepas production naik).

| # | Buat | Cakap (contoh) |
|---|---|---|
| B1 | **SWIFT-POS Release → Run pipeline → Run**. Kali pertama mungkin keluar "needs permission", tekan **View → Permit**. | "We release version 1.0.0 through the pipeline from Figure 3.1." |
| B2 | Buka stage **1. Build & CI checks**, lepas tu tab **Tests** | "23 automated tests and 7 OWASP and PDPA security checks pass. No test, no release." |
| B3 | Stage **2. Staging** | "Deployed to staging; UAT cases T01 to T03 and the performance test pass." |
| B4 | Stage **3. Migrate** → tab **Extensions**/summary (Data migration report) | "22 data problems fixed, 8 of 8 totals match the legacy system." |
| B5 | **Review → Approve** (Pilot) | "As release lead I sign off UAT, so the pilot store goes first." |
| B6 | **Review → Approve** (Production) | "Pilot is healthy, so we roll out to all stores in quiet hours." |
| B7 | Buka POS `localhost:4000`. Tunjuk badge **PRODUCTION v1.0.0**, buat satu jualan | "Stores are live on the new version." |
| B8 | Stage **5. Monitor** → summary "STABLE RELEASE" | "Health and KPIs pass: uptime, time per sale, sync delay." |
| B9 | **SWIFT-POS Rollback → Run** (reason: store reported wrong discount) → **Approve** | "A store reports a problem; the release lead approves the rollback; stores keep selling offline." |
| B10 | Tunjuk run summary: incident record | "Root cause logged; fix, re-test in staging, release again." |

Stop rakaman B.
