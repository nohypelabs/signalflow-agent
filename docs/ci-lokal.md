# CI Lokal

Gerbang validasi sebelum push/deploy, jalan di mesin sendiri — tanpa runner, tanpa menit CI, tanpa
akun tambahan. Isinya sama dengan gate minimum repo ini: **lint** + **build produksi**.

## Pakai

```bash
pnpm ci                 # install deps -> lint -> build
pnpm ci --quiet         # ringkas; output lengkap disimpan ke .ci/logs/
SKIP_INSTALL=1 pnpm ci  # lewati install dependency (node_modules sudah ada)
```

Exit code `!= 0` kalau ada tahap gagal. Ringkasan per tahap (OK/FAIL + durasi) selalu dicetak di
akhir, jadi kelihatan mana yang merah.

## Hook otomatis (opsional)

Supaya CI jalan sendiri tiap `git push`:

```bash
pnpm ci:hooks            # aktifkan pre-push hook (core.hooksPath=.githooks)
pnpm ci:hooks --remove   # matikan lagi
```

Lewati sekali (mis. push commit WIP):

```bash
SKIP_CI=1 git push
# atau
git push --no-verify
```

Hook menjalankan `scripts/ci.sh --quiet`; kalau gagal, push dibatalkan.

## Isi pipeline

| Tahap   | Perintah                             | Kenapa                            |
| ------- | ------------------------------------ | --------------------------------- |
| install | `pnpm install --frozen-lockfile`     | pastikan lockfile konsisten       |
| lint    | `pnpm lint`                          | ESLint (Next.js + TypeScript)     |
| build   | `pnpm build` (termasuk `tsc` + Prisma generate) | buktikan build produksi lolos |

## Catatan

- Log ada di `.ci/logs/` (di-gitignore).
- Deploy Vercel **tidak** termasuk — itu tetap lewat integrasi Vercel yang sekarang (auto-deploy
  dari `main`). CI lokal cuma memastikan kode layak di-deploy.
- Butuh Node.js + pnpm sesuai environment dev; kalau `pnpm` belum ada, install dulu.
