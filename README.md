# SWIFT-POS prototype

Prototype of the innovative system proposed for Posable's SellAble cloud POS (BITP3463 Group Project 2), plus a working deployment pipeline.

Needs only **Node.js 20+**. No packages to install.

## What is inside

| Part | Where | Report section |
|---|---|---|
| POS checkout with flexible promotion engine | `public/pos.js`, `src/core.js` | 2.3 |
| Offline selling with cached rules and automatic sync | `public/pos.js` | 2.4 |
| Omnichannel stock by movements, transfers, alerts | `src/server.js`, `src/core.js` | 2.3, 2.4 |
| 3-step guided return and exchange wizard | `public/pos.js` | 2.3 |
| Promotion rule builder for head office | `public/pos.js` | 2.3 |
| Environment config kept outside the code | `config/*.json` | 3.3 |
| Unit and integration tests | `test/` | 3.5 |
| Pipeline: commit, build, test, staging, approval, production | `deploy/pipeline.js` | 3.4, 3.10 |
| Health check, smoke test, automatic and manual rollback | `deploy/pipeline.js` | 3.9, 4.2 |
| GitHub Actions CI and Dockerfile (optional) | `.github/workflows/ci.yml`, `Dockerfile` | 1.3, 3.2 |

## Commands

```
npm test                                   # run all tests
node deploy/pipeline.js release            # full release (asks for approval)
node deploy/pipeline.js status             # what runs where
node deploy/pipeline.js rollback production
node deploy/pipeline.js history
node deploy/pipeline.js stop | start
```

Production: http://localhost:4000 · Staging: http://localhost:4001

See `DEMO.md` for the video demonstration script.
