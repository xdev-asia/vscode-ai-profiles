# xDev AI (vscode-ai-sdlc)

Work in this repository follows [docs/sdlc-standard.md](docs/sdlc-standard.md): every task goes through Lead, new behaviour gets a spec before code, and the reviewer approves the spec, the plan, and every merge, push, and deploy.

- Build and test: `npm test`. Tests in `test/*.test.cjs` run against `dist/`.
- Add a line under **Unreleased** in `CHANGELOG.md` for every user-facing change.
- Branch from `main`; do not commit to it.
