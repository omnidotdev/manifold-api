---
"@omnidotdev/manifold-api": minor
---

The registry token broker can now give a platform image to the namespaces that run it without making the image public. A `REGISTRY_TOKEN_BROKERS` entry takes `sharedRepositories`, a list of `<namespace>/<repository>` paths outside its prefix (for example `omni/heartbeat-api`), and `POST /api/broker/tokens` with `scope: "read"` and one of those as `namespace` and `repository` mints a read token for exactly that repository. Such a token never writes, never reads another repository (its siblings in the same namespace included), and is never minted for a repository that does not exist yet or for a namespace another organization owns; nothing is provisioned for it. It expires and is audited like every other brokered token. A malformed path in the list is ignored with a warning (and a value that is not a list shares nothing), so a typo never widens what is shared or stops the broker's other tokens.
